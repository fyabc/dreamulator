/**
 * Ground-level sky: a gradient dome plus one tiled cloud plane, blended in as
 * the camera descends (the competitor demo's blue-sky/cloud horizon gap). High
 * orbit keeps the tool's space black + stars; near the ground the dome fades to
 * a daylight gradient and the cloud layer fades in, with fog matching the
 * horizon so terrain meets sky cleanly. One extra draw call per layer.
 */

import { useMemo, useRef } from 'react'
import * as THREE from 'three'
import { useFrame, useThree } from '@react-three/fiber'
import { Stars } from '@react-three/drei'
import { fbmValueNoise2D } from '../../voxel-core/voxelNoise.ts'

const SPACE = new THREE.Color('#030308')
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
uniform float uMix;
uniform vec3 uSpace;
uniform vec3 uHorizon;
uniform vec3 uZenith;
varying vec3 vDir;
void main() {
  float h = clamp(vDir.y, 0.0, 1.0);
  vec3 sky = mix(uHorizon, uZenith, pow(h, 0.6));
  gl_FragColor = vec4(mix(uSpace, sky, uMix), 1.0);
}
`

export default function GroundSky({ spanM }: { spanM: number }) {
  const { camera, scene } = useThree()
  const starsRef = useRef<THREE.Group>(null)
  const cloudRef = useRef<THREE.Mesh>(null)
  const skyMaterial = useMemo(() => new THREE.ShaderMaterial({
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    uniforms: {
      uMix: { value: 0 },
      uSpace: { value: SPACE },
      uHorizon: { value: HORIZON },
      uZenith: { value: ZENITH },
    },
    side: THREE.BackSide,
    depthWrite: false,
  }), [])
  const clouds = useMemo(() => {
    const texture = cloudTexture()
    const material = new THREE.MeshBasicMaterial({
      map: texture, transparent: true, opacity: 0, depthWrite: false, fog: false,
    })
    return { texture, material }
  }, [])
  const fogColor = useMemo(() => new THREE.Color(), [])

  useFrame(() => {
    // Descend below ~35% of the window span and the daylight sky takes over.
    const mix = Math.max(0, Math.min(1, 1 - camera.position.y / (spanM * 0.35)))
    skyMaterial.uniforms.uMix.value = mix
    clouds.material.opacity = 0.55 * mix
    if (cloudRef.current) cloudRef.current.visible = mix > 0.05
    if (starsRef.current) starsRef.current.visible = mix < 0.4
    fogColor.copy(SPACE).lerp(HORIZON, mix * 0.85)
    if (scene.fog instanceof THREE.Fog) scene.fog.color.copy(fogColor)
  })

  const cloudY = Math.max(900, spanM * 0.012)
  return (
    <>
      <mesh material={skyMaterial} renderOrder={-10}>
        <sphereGeometry args={[spanM * 4, 24, 16]} />
      </mesh>
      <group ref={starsRef}>
        <Stars radius={spanM * 2} depth={spanM * 0.5} count={4000} factor={4} saturation={0} fade speed={0.4} />
      </group>
      <mesh ref={cloudRef} material={clouds.material} rotation={[-Math.PI / 2, 0, 0]} position={[0, cloudY, 0]} renderOrder={5}>
        <planeGeometry args={[spanM * 4, spanM * 4]} />
      </mesh>
    </>
  )
}
