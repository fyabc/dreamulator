import * as THREE from 'three'
import type { GalaxyNeighborhood } from '../../api/client'
import { buildGalaxy, KPC_TO_UNITS } from '../cosmicGeometry'
import diskShader from './disk.frag.glsl?raw'
import pointShader from './points.vert.glsl?raw'
import noise from './noise.glsl?raw'

const budgets = {
  interactive: { count: 28000, resolution: 256, octaves: 4 },
  film: { count: 280000, resolution: 1024, octaves: 7 },
}

type Quality = keyof typeof budgets

// Spread clusters coherently along an arm, keeping its branches in the density
// map and the point cloud coincident. All distances here are in disk radii.
function scatter(x: number, z: number, index: number) {
  const r = Math.hypot(x, z)
  const az = Math.atan2(z, x)
  const outer = THREE.MathUtils.smoothstep(r, .22, .86)
  const wave = Math.sin(3 * az + 5 * r) + .41 * Math.sin(7 * az - 6 * r) + .24 * Math.sin(13 * az + 3 * r)
  const split = Math.sin(9 * az - 10 * r) + .42 * Math.cos(3 * az + 30 * r)
  const age = (index % 23) / 23
  const shear = (.028 + .112 * outer) * wave + .15 * outer * Math.sin(az - 2) + .025 * Math.sin(2 * az + 12 * r)
  const arm = (.05 + .06 * outer) * Math.cos(2 * az + 5 * r) + age * age * (.08 + .21 * outer) * split
  const radial = 1 + arm + outer * .076 * Math.sin(3 * az + .3)
  const co = Math.cos(shear) * radial
  const si = Math.sin(shear) * radial
  return [x * co - z * si, z * co + x * si]
}

// A transposed sliding box filter. Alternating axes gives a separable blur.
function blur(input: Float32Array, output: Float32Array, size: number, radius: number) {
  const width = 2 * radius + 1
  for (let i = 0; i < size; i++) {
    let sum = 0
    for (let j = 0; j < size + radius; j++) {
      if (j < size) sum += input[i * size + j]
      if (j >= width) sum -= input[i * size + j - width]
      if (j >= radius) output[(j - radius) * size + i] = sum / width
    }
  }
}

const diskSpan = 2.34 // Includes room for clusters outside the nominal radius.

function armDensity(position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  center: THREE.Vector3, radius: number, size: number) {
  const pixels = new Float32Array(size * size)
  for (let i = 0; i < position.count; i++) {
    const [x, z] = scatter((position.getX(i) - center.x) / radius, (position.getZ(i) - center.z) / radius, i)
    position.setX(i, center.x + radius * x)
    position.setZ(i, center.z + radius * z)
    const ix = Math.floor(size * (.5 + x / diskSpan))
    const iz = Math.floor(size * (.5 + z / diskSpan))
    if (ix >= 0 && ix < size && iz >= 0 && iz < size) {
      pixels[iz * size + ix] += Math.min(1, Math.hypot(x, z) * 2.7)
    }
  }
  const scratch = new Float32Array(size * size)
  const width = Math.round(size * .006)
  for (let pass = 0; pass < 2; pass++) {
    blur(pixels, scratch, size, width)
    blur(scratch, pixels, size, width)
  }
  // Normalise stars per texel so lowering the sample count retains exposure.
  const gain = 41.66 * size * size / position.count
  const texture = new THREE.DataTexture(Uint8Array.from(pixels, v => Math.min(255, v * gain)), size, size, THREE.RedFormat)
  texture.minFilter = THREE.LinearMipmapLinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.generateMipmaps = true
  texture.needsUpdate = true
  return texture
}

const modes = { mist: 0, stars: 1, neighbors: 2, field: 3, host: 4 }

export function createStarPoints(geometry: THREE.BufferGeometry, layer: keyof typeof modes, size: number,
  center = new THREE.Vector3(), radius = 1, elliptical = false) {
  const material = new THREE.ShaderMaterial({
    vertexColors: geometry.hasAttribute('color'),
    vertexShader: noise + pointShader,
    fragmentShader: `
      varying vec3 tint;
      varying float star;
      void main() {
        vec2 p = gl_PointCoord - .5;
        float x = dot(p, p) * 4.;
        if (x > 1.) discard;
        float halo = exp(-4. * x) * (1. - smoothstep(.52, 1., x));
        float kernel = mix(halo, exp(-x * 36.) + .15 * halo, star);
        vec3 light = tint * kernel;
        gl_FragColor = vec4(light, max(max(light.r, light.g), light.b));
      }`,
    uniforms: {
      size: { value: size }, fade: { value: 1 }, mode: { value: modes[layer] },
      center: { value: center }, radius: { value: radius }, elliptical: { value: elliptical },
      pixelScale: { value: 1 },
    },
    transparent: true, depthTest: false, depthWrite: false,
    blending: THREE.CustomBlending, blendSrc: THREE.OneMinusDstColorFactor, blendDst: THREE.OneFactor,
  })
  const points = new THREE.Points(geometry, material)
  points.frustumCulled = false
  const viewport = new THREE.Vector2()
  points.onBeforeRender = renderer => {
    material.uniforms.pixelScale.value = renderer.getDrawingBufferSize(viewport).y / 720
  }
  return points
}

export function createGalaxy(data: GalaxyNeighborhood, quality: Quality) {
  const { count, resolution, octaves } = budgets[quality]
  const { galGeo, galCenterOffset } = buildGalaxy(data, count)
  const center = new THREE.Vector3(...galCenterOffset)
  const radius = data.galaxy.disk_radius_kpc * KPC_TO_UNITS
  const elliptical = data.galaxy.morphology === 'elliptical'
  const group = new THREE.Group()
  const density = elliptical ? null : armDensity(galGeo.getAttribute('position'), center, radius, resolution)
  const disk = density && new THREE.Mesh(
    new THREE.PlaneGeometry(radius * diskSpan, radius * diskSpan),
    new THREE.ShaderMaterial({
      defines: { OCTAVES: octaves },
      uniforms: {
        density: { value: density }, opacity: { value: 1 }, span: { value: diskSpan },
        bar: { value: data.galaxy.morphology === 'barred_spiral' ? 1.96 : 1 },
      },
      transparent: true, side: THREE.DoubleSide, depthTest: false, depthWrite: false,
      vertexShader: `
        uniform float span;
        varying vec2 plane;
        void main() {
          plane = vec2(uv.x - .5, .5 - uv.y) * span;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
        }`,
      fragmentShader: noise + diskShader,
    }),
  )
  if (disk) {
    disk.rotation.x = -Math.PI / 2
    disk.position.copy(center)
    disk.renderOrder = -10
    disk.material.forceSinglePass = true
    group.add(disk)
  }
  const spread = Math.sqrt(budgets.film.count / count)
  const mist = createStarPoints(galGeo, 'mist', 61 * spread, center, radius, elliptical)
  const stars = createStarPoints(galGeo, 'stars', 13 * spread, center, radius, elliptical)
  group.add(mist, stars)

  function setOpacity(diskAlpha: number, mistAlpha: number, starAlpha: number) {
    if (disk) {
      disk.visible = diskAlpha > .001
      disk.material.uniforms.opacity.value = diskAlpha
    }
    mist.visible = mistAlpha > .001
    stars.visible = starAlpha > .001
    mist.material.uniforms.fade.value = mistAlpha
    stars.material.uniforms.fade.value = starAlpha
  }

  function dispose() {
    galGeo.dispose()
    density?.dispose()
    disk?.geometry.dispose()
    disk?.material.dispose()
    mist.material.dispose()
    stars.material.dispose()
  }

  return { group, center, radius, setOpacity, dispose }
}
