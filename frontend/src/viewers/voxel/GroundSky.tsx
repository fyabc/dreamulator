/**
 * Ground-level sky for the local 3D view: a daylight gradient dome plus one
 * tiled cloud plane, always on at every camera height. The local viewer is a
 * ground-level experience, so the sky and the horizon-coloured fog are present
 * from the overview down to walking; terrain reads as continuous ground to the
 * horizon rather than a slab floating in space. Horizon/zenith colours come
 * from the planet's atmosphere (atmosphereSky). One extra draw call per layer.
 */

import { useMemo, useRef } from 'react'
import * as THREE from 'three'
import { useFrame, useThree } from '@react-three/fiber'
import { fbmValueNoise2D } from '../../voxel-core/voxelNoise.ts'

const HORIZON = new THREE.Color('#b8d4e8')
const ZENITH = new THREE.Color('#2f6fd0')

function cloudTexture(): THREE.CanvasTexture {
  const size = 256
  const noise = fbmValueNoise2D(size, size, 913, 0, 0)
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')!
  const image = ctx.createImageData(size, size)
  for (let i = 0; i < size * size; i++) {
    const n = noise[i]
    const a = Math.max(0, Math.min(1, (n - 0.12) / 0.45))
    image.data[i * 4] = 255
    image.data[i * 4 + 1] = 255
    image.data[i * 4 + 2] = 255
    image.data[i * 4 + 3] = Math.round(a * a * 235)
  }
  ctx.putImageData(image, 0, 0)
  const texture = new THREE.CanvasTexture(canvas)
  texture.wrapS = THREE.RepeatWrapping
  texture.wrapT = THREE.RepeatWrapping
  texture.repeat.set(3, 3)
  return texture
}

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`
const SKY_FRAG = /* glsl */ `
uniform vec3 uHorizon;
uniform vec3 uZenith;
varying vec3 vDir;
void main() {
  float h = clamp(vDir.y, 0.0, 1.0);
  gl_FragColor = vec4(mix(uHorizon, uZenith, pow(h, 0.6)), 1.0);
}
`

export default function GroundSky({ span, unitM = 1, horizon = HORIZON, zenith = ZENITH }: {
  /** Window span in scene units (voxel metres, preview kilometres). */
  span: number
  /** Metres per scene unit, so the cloud deck height stays physical. */
  unitM?: number
  horizon?: THREE.Color
  zenith?: THREE.Color
}) {
  const { camera, scene } = useThree()
  const cloudRef = useRef<THREE.Mesh>(null)
  const skyMaterial = useMemo(() => new THREE.ShaderMaterial({
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    uniforms: {
      uHorizon: { value: horizon },
      uZenith: { value: zenith },
    },
    side: THREE.BackSide,
    depthWrite: false,
  }), [horizon, zenith])
  const clouds = useMemo(() => {
    const texture = cloudTexture()
    const material = new THREE.MeshBasicMaterial({
      map: texture, transparent: true, opacity: 0.55, depthWrite: false, fog: false,
    })
    return { texture, material }
  }, [])

  const cloudY = Math.max(900 / unitM, span * 0.012)
  useFrame(() => {
    if (scene.fog instanceof THREE.Fog) scene.fog.color.copy(horizon)
    // Clouds belong above a ground-level camera; from above (overview) the deck
    // would veil the ground, so fade it out once the camera climbs past it.
    const below = Math.max(0, Math.min(1, (cloudY - camera.position.y) / (cloudY * 0.5)))
    clouds.material.opacity = 0.55 * below
    if (cloudRef.current) cloudRef.current.visible = below > 0.02
  })
  return (
    <>
      <mesh material={skyMaterial} renderOrder={-10}>
        <sphereGeometry args={[span * 8, 24, 16]} />
      </mesh>
      <mesh ref={cloudRef} material={clouds.material} rotation={[-Math.PI / 2, 0, 0]} position={[0, cloudY, 0]} renderOrder={5}>
        <planeGeometry args={[span * 8, span * 8]} />
      </mesh>
    </>
  )
}
