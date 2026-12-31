/** Three.js building viewer for one city-plan-v1 city. */

import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { CityPlan } from '../../api/city'
import type { RegionGround } from '../packs/regionGround'
import { cityTerrain } from './cityTerrain'
import {
  DEFAULT_CITY_LAYERS,
  cityPlanBounds,
  cityWindowBounds,
  cityGroundLayers,
  drawCityPlan,
  squareBounds,
} from './cityMapRenderer'
import { createGroundDetail } from './cityGroundDetail'
import { streetTreeSites } from './streetTrees'
import { BUILDING_SHELLS, buildingBatches, describeBuildings, type CityBuildingPose } from './cityBuildings'
import { CANOPY_GLSL, nearbyCanopies, packCanopies, type Canopy } from './cityCanopies'
import { CITY_SURFACE_GLSL, createCityAtlas } from './cityFacades'

// The colour and shadow passes use exactly the same footprint. The
// ridge lies halfway along each end wall, just as on the globe.
function fitFootprint(vertex: string) {
  return `
    attribute vec4 aLower;
    attribute vec4 aUpper;
  ` + vertex.replace('#include <begin_vertex>', `
    vec2 lower = mix(aLower.xy, aLower.zw, position.x + .5);
    vec2 upper = mix(aUpper.xy, aUpper.zw, position.x + .5);
    vec3 transformed = vec3(mix(lower, upper, position.y + .5), position.z);
  `)
}

function buildingMaterial(atlas: THREE.CanvasTexture) {
  const material = new THREE.MeshLambertMaterial({ flatShading: true })
  material.onBeforeCompile = shader => {
    shader.uniforms.cityAtlas = { value: atlas }
    shader.vertexShader = `
      attribute vec3 aCityFace;
      attribute vec3 aWall;
      attribute vec3 aRoof;
      attribute vec4 aCityDims;
      varying vec3 vCityFace;
      varying vec3 vCityTint;
      varying vec4 vCityDims;
    ` + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vCityFace = aCityFace;
      vCityTint = aCityFace.z > 3.5 ? aRoof : aWall;
      vCityDims = aCityDims;
    `)
    shader.vertexShader = fitFootprint(shader.vertexShader)
    shader.fragmentShader = `
      uniform sampler2D cityAtlas;
      varying vec3 vCityFace;
      varying vec3 vCityTint;
      varying vec4 vCityDims;
      ${CITY_SURFACE_GLSL}
    ` + shader.fragmentShader.replace('#include <color_fragment>', `
      vec3 facade = citySurface(cityAtlas, vCityFace, vCityDims, vCityTint, 0., 0., -vViewPosition, 10.1 / 24.);
      diffuseColor.rgb = mix(pow((facade + .055) / 1.055, vec3(2.4)), facade / 12.92,
        lessThanEqual(facade, vec3(.04045)));
    `)
  }
  return material
}

function instances(poses: CityBuildingPose[], material: THREE.Material, centerX: number, centerY: number) {
  const shell = BUILDING_SHELLS[poses[0].roof]
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(shell.positions.flat(), 3))
  geometry.setAttribute('aCityFace', new THREE.Float32BufferAttribute(shell.faces.flat(), 3))
  geometry.setIndex(shell.indices)
  geometry.computeVertexNormals()
  const lower = new Float32Array(poses.length * 4)
  const upper = new Float32Array(poses.length * 4)
  geometry.setAttribute('aLower', new THREE.InstancedBufferAttribute(lower, 4))
  geometry.setAttribute('aUpper', new THREE.InstancedBufferAttribute(upper, 4))
  const wall = new Uint8Array(poses.length * 3)
  const roof = new Uint8Array(poses.length * 3)
  const dims = new Float32Array(poses.length * 4)
  geometry.setAttribute('aWall', new THREE.InstancedBufferAttribute(wall, 3, true))
  geometry.setAttribute('aRoof', new THREE.InstancedBufferAttribute(roof, 3, true))
  geometry.setAttribute('aCityDims', new THREE.InstancedBufferAttribute(dims, 4))
  const mesh = new THREE.InstancedMesh(geometry, material, poses.length)
  mesh.castShadow = mesh.receiveShadow = true
  // Plan east/north/up to Three.js east/up/south.
  mesh.rotation.x = -Math.PI / 2
  const dummy = new THREE.Object3D()
  poses.forEach((pose, i) => {
    dummy.position.set(pose.cx - centerX, pose.cy - centerY, pose.above?.offset ?? 0)
    // Normalize to the instance box so Three's frustum bounds stay valid.
    const [a, b, c, d] = pose.corners
    const size = 2 * Math.max(...pose.corners.map(([x, y]) => Math.max(Math.abs(x - pose.cx), Math.abs(y - pose.cy))))
    const x = (p: typeof a) => (p[0] - pose.cx) / size
    const y = (p: typeof a) => (p[1] - pose.cy) / size
    lower.set([x(a), y(a), x(b), y(b)], 4 * i)
    upper.set([x(d), y(d), x(c), y(c)], 4 * i)
    dummy.scale.set(size, size, pose.height)
    dummy.updateMatrix()
    mesh.setMatrixAt(i, dummy.matrix)
    wall.set(pose.wallColor, i * 3)
    roof.set(pose.roofColor, i * 3)
    dims.set(pose.layout, i * 4)
  })
  return mesh
}

function canopyGeometry(batch: Canopy[], poses: CityBuildingPose[], centerX: number, centerY: number) {
  const { positions, offsets, colors, indices } = packCanopies(batch, ({ index }) => {
    const { cx, cy } = poses[index]
    return (e, n, z) => [cx - centerX + e, z, centerY - cy - n]
  })
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('offset', new THREE.BufferAttribute(offsets, 3))
  const tint = new THREE.Color()
  const linear = new Float32Array(colors.length)
  for (let i = 0; i < colors.length; i += 24) {
    tint.setRGB(colors[i] / 255, colors[i + 1] / 255, colors[i + 2] / 255, THREE.SRGBColorSpace)
    for (let j = i; j < i + 24; j += 3) tint.toArray(linear, j)
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(linear, 3))
  geometry.setIndex(new THREE.BufferAttribute(indices, 1))
  return geometry
}

export default function CityPlan3D({ plan, terrain, className, resetToken = 0 }: {
  plan: CityPlan
  terrain?: RegionGround
  className?: string
  resetToken?: number
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const sceneRef = useRef<THREE.Scene | null>(null)
  const orbitRef = useRef<OrbitControls | null>(null)

  useEffect(() => {
    const controls = orbitRef.current
    if (!controls) return
    // Discard residual pan/rotation before restoring the saved camera and target.
    controls.enableDamping = false
    controls.update()
    controls.reset()
    controls.enableDamping = true
  }, [resetToken])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const scene = new THREE.Scene()
    sceneRef.current = scene
    scene.background = new THREE.Color('#dfe8ef')
    const bounds = squareBounds(cityPlanBounds(plan))
    const span = Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY, 100)
    const centerX = (bounds.minX + bounds.maxX) / 2
    const centerY = (bounds.minY + bounds.maxY) / 2

    const renderer = new THREE.WebGLRenderer({ antialias: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.shadowMap.enabled = true
    // Light and buildings stay fixed while orbiting.
    renderer.shadowMap.autoUpdate = false
    renderer.shadowMap.needsUpdate = true
    renderer.shadowMap.type = THREE.PCFSoftShadowMap
    container.appendChild(renderer.domElement)
    renderer.domElement.style.display = 'block'
    renderer.domElement.style.width = '100%'
    renderer.domElement.style.height = '100%'

    const camera = new THREE.PerspectiveCamera(45, 1, Math.max(span / 5000, 1), span * 8)
    camera.position.set(span * 0.48, span * 0.42, span * 0.52)

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.target.set(0, 0, 0)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.maxPolarAngle = Math.PI * 0.48
    controls.minDistance = Math.max(15, Math.min(span * 0.04, 50))
    controls.maxDistance = span * 3.5
    controls.update()
    controls.saveState()
    orbitRef.current = controls

    const hemi = new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.1)
    scene.add(hemi)
    const sun = new THREE.DirectionalLight(0xfff5df, 1.9)
    sun.position.set(span * 0.55, span * 0.9, span * 0.35)
    sun.castShadow = true
    sun.shadow.mapSize.set(2048, 2048)
    sun.shadow.camera.left = -span * 0.65
    sun.shadow.camera.right = span * 0.65
    sun.shadow.camera.top = span * 0.65
    sun.shadow.camera.bottom = -span * 0.65
    sun.shadow.camera.near = 1
    sun.shadow.camera.far = span * 3
    sun.shadow.normalBias = 0.25
    scene.add(sun)

    // Frame the camera around buildings, but draw the whole registered square.
    const footprint = cityWindowBounds(plan)
    const terrain = footprint ?? bounds
    const groundSpan = footprint ? terrain.maxX - terrain.minX : span
    const groundX = (terrain.minX + terrain.maxX) / 2
    const groundY = (terrain.minY + terrain.maxY) / 2
    const { base, detail } = cityGroundLayers(plan)
    // Match the explorer's planted positions with two instanced meshes.
    const trees = streetTreeSites(plan, [...base, ...detail])
    const treeMaterials: THREE.Material[] = []
    if (trees.length) {
      const trunk = new THREE.MeshLambertMaterial({ color: 0x745744 })
      const crown = new THREE.MeshLambertMaterial({ color: 0x759548, flatShading: true })
      treeMaterials.push(trunk, crown)
      const trunks = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.12, 0.21, 2.6, 6), trunk, trees.length)
      const crowns = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1.7, 1), crown, trees.length)
      const matrix = new THREE.Matrix4()
      trees.forEach(([x, y], i) => {
        trunks.setMatrixAt(i, matrix.makeTranslation(x - centerX, 1.3, centerY - y))
        matrix.makeRotationY(i * 2.4).scale(new THREE.Vector3(1, 1 + i % 3 * 0.12, 1))
        crowns.setMatrixAt(i, matrix.setPosition(x - centerX, 3.6, centerY - y))
      })
      trunks.castShadow = crowns.castShadow = true
      scene.add(trunks, crowns)
    }
    const mapCanvas = document.createElement('canvas')
    mapCanvas.width = mapCanvas.height = 2048
    drawCityPlan(mapCanvas.getContext('2d')!, plan, {
      centerX: groundX, centerY: groundY, scale: mapCanvas.width / groundSpan,
    },
      mapCanvas.width, mapCanvas.height, DEFAULT_CITY_LAYERS, base)
    const mapTexture = new THREE.CanvasTexture(mapCanvas)
    mapTexture.colorSpace = THREE.SRGBColorSpace
    mapTexture.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy(), 8)
    const groundGeometry = new THREE.PlaneGeometry(groundSpan, groundSpan)
    const groundMaterial = new THREE.MeshLambertMaterial({ map: mapTexture })
    const ground = new THREE.Mesh(groundGeometry, groundMaterial)
    ground.rotation.x = -Math.PI / 2
    ground.position.set(0, 0, 0)
    ground.receiveShadow = true
    const gl = renderer.getContext()
    const surface = createGroundDetail(detail, groundX, groundY, groundSpan, gl.getParameter(gl.SAMPLES) > 1)
    surface.group.position.set(groundX - centerX, 0, centerY - groundY)
    surface.group.add(ground)
    scene.add(surface.group)
    const legacy = footprint ? null : new THREE.Mesh(
      new THREE.PlaneGeometry(span * 8, span * 8), new THREE.MeshLambertMaterial({ color: 0xceddb8 }),
    )
    if (legacy) {
      legacy.rotation.x = -Math.PI / 2
      legacy.position.y = -Math.max(span * 0.012, 2)
      legacy.receiveShadow = true
      scene.add(legacy)
    }

    const buildings = describeBuildings(plan, 'plan')
    const atlas = new THREE.CanvasTexture(createCityAtlas())
    atlas.generateMipmaps = false
    atlas.minFilter = THREE.LinearFilter
    const material = buildingMaterial(atlas)
    const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking })
    depth.onBeforeCompile = shader => { shader.vertexShader = fitFootprint(shader.vertexShader) }
    for (const batch of buildingBatches(buildings, 1024)) {
      const groups = new Map<CityBuildingPose['roof'], CityBuildingPose[]>()
      for (const index of batch) {
        const pose = buildings[index]
        const group = groups.get(pose.roof)
        if (group) group.push(pose)
        else groups.set(pose.roof, [pose])
      }
      for (const group of groups.values()) {
        const mesh = instances(group, material, centerX, centerY)
        mesh.customDepthMaterial = depth
        scene.add(mesh)
      }
    }

    const query = nearbyCanopies(buildings)
    const awning = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true })
    awning.onBeforeCompile = shader => {
      shader.vertexShader = `attribute vec3 offset; ${CANOPY_GLSL}
` + shader.vertexShader.replace(
        '#include <begin_vertex>', `
          vec3 anchor = (modelViewMatrix * vec4(position - offset, 1.)).xyz;
          vec3 transformed = position - offset * canopyRetraction(anchor);
        `)
    }
    const canopies = new THREE.Mesh(new THREE.BufferGeometry(), awning)
    canopies.receiveShadow = true
    scene.add(canopies)

    const resize = () => {
      const width = Math.max(container.clientWidth, 1)
      const height = Math.max(container.clientHeight, 1)
      renderer.setSize(width, height, false)
      camera.aspect = width / height
      camera.updateProjectionMatrix()
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(container)

    let frame = 0
    const animate = () => {
      controls.update()
      const { x, y, z } = camera.position
      const batch = query(centerX + x, centerY - z, y)
      if (batch) {
        canopies.visible = batch.length > 0
        if (canopies.visible) {
          canopies.geometry.dispose()
          canopies.geometry = canopyGeometry(batch, buildings, centerX, centerY)
        }
      }
      renderer.render(scene, camera)
      frame = requestAnimationFrame(animate)
    }
    animate()

    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      orbitRef.current = null
      controls.dispose()
      depth.dispose()
      awning.dispose()
      atlas.dispose()
      material.dispose()
      surface.dispose()
      mapTexture.dispose()
      groundMaterial.dispose()
      for (const mat of treeMaterials) mat.dispose()
      sceneRef.current = null
      legacy?.material.dispose()
      const geometries = new Set<THREE.BufferGeometry>()
      scene.traverse(object => {
        if (object instanceof THREE.InstancedMesh) object.dispose()
        if (object instanceof THREE.Mesh) geometries.add(object.geometry)
      })
      for (const geometry of geometries) geometry.dispose()
      renderer.dispose()
      if (renderer.domElement.parentElement === container) {
        container.removeChild(renderer.domElement)
      }
    }
  }, [plan])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene || !terrain) return
    const b = cityPlanBounds(plan)
    const backdrop = cityTerrain(plan, terrain, {
      x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2,
    })
    if (!backdrop) return
    scene.add(backdrop.mesh)
    return () => {
      scene.remove(backdrop.mesh)
      backdrop.dispose()
    }
  }, [plan, terrain])

  return <div ref={containerRef} className={className ?? 'h-full w-full'} data-testid="city-plan-3d" />
}
