import { useMemo } from 'react'
import { useFrame } from '@react-three/fiber'
import { stellarConvection, Surface } from './surface'
import * as THREE from 'three'
import { BICUBIC_TEXTURE_FUNCTIONS } from '../bicubicTexture'
import cloudShader from './clouds.glsl?raw'
import { shellHeights, type CloudTexture } from './clouds'
import shader from './surface.glsl?raw'

const vertexShader = `
  #include <common>
  #include <logdepthbuf_pars_vertex>
  varying vec2 mapCoord;
  uniform vec3 toStar;
  #ifdef CLOUD_MAP
    varying vec3 localEye, localSun;
  #endif
  varying vec3 localNormal, viewNormal, toEye, starView;
  void main() {
    vec4 eye = modelViewMatrix * vec4(position, 1.);
    mapCoord = uv;
    toEye = -eye.xyz;
    localNormal = normal;
    viewNormal = normalMatrix * normal;
    starView = mat3(viewMatrix) * toStar;
    #ifdef CLOUD_MAP
      localEye = toEye * mat3(modelViewMatrix);
      localSun = starView * mat3(modelViewMatrix);
    #endif
    gl_Position = projectionMatrix * eye;
    #include <logdepthbuf_vertex>
  }
`
export const fragmentShader = `
  #include <logdepthbuf_pars_fragment>
  #ifdef CLOUD_MAP
    varying vec3 localEye, localSun;
  #endif
  varying vec3 localNormal, viewNormal, toEye, starView;
  uniform float kind, atmosphere;
  #ifdef BODY_MAP
    varying vec2 mapCoord;
    uniform sampler2D terrain;
    ${BICUBIC_TEXTURE_FUNCTIONS}
  #endif
  uniform vec3 tint, convection;
  ${shader}
  #ifdef CLOUD_MAP
    uniform float bodyRadius;
    ${cloudShader}
  #endif
  void main() {
    #include <logdepthbuf_fragment>
    vec3 n = normalize(viewNormal);
    float mu = dot(n, normalize(toEye));
    float sun = dot(n, starView);
    #ifdef BODY_MAP
      // Three decodes the sRGB map on sample. Our lighting uses display RGB.
      vec3 albedo = linearToOutputTexel(bicubicMapSample(terrain, mapCoord)).rgb;
      vec3 rgb = bodyLighting(albedo, mu, sun, kind, atmosphere);
    #else
      vec3 rgb = bodySurface(normalize(localNormal), mu, sun, kind, tint, atmosphere, convection);
    #endif
    #ifdef CLOUD_MAP
      vec3 eye = localEye / bodyRadius;
      rgb = cloudView(rgb, normalize(localNormal) + eye, -normalize(eye), length(eye), normalize(localSun), 1.);
    #endif
    gl_FragColor = vec4(rgb, 1.);
  }
`

type Position = [number, number, number]
interface Props {
  terrain?: THREE.Texture | null
  clouds?: CloudTexture
  radiusKm?: number
  radiusAU?: number
  atmosphere?: number
  kind: number
  tint: THREE.Color
  position?: Position
  starPosition?: Position
}

/** Adapt world-space illumination to the shared display RGB shader. */
export default function BodyMaterial({ kind, tint, position, starPosition, terrain, clouds, radiusKm = 6371, radiusAU, atmosphere = 0 }: Props) {
  const uniforms = useMemo(() => ({
    kind: { value: kind },
    convection: { value: new THREE.Vector3() },
    terrain: { value: terrain },
    cloudAtlas: { value: clouds?.texture },
    bodyRadius: { value: radiusAU },
    shellHeights: { value: clouds && shellHeights(clouds.heights, radiusKm) },
    atmosphere: { value: atmosphere },
    tint: { value: tint.clone().convertLinearToSRGB() },
    toStar: { value: new THREE.Vector3(...(starPosition ?? [0, 0, 0]))
      .sub(new THREE.Vector3(...(position ?? [0, 0, 0]))).normalize() },
  }), [kind, tint, position, starPosition, terrain, atmosphere, clouds, radiusKm, radiusAU])
  useFrame(({ clock }) => {
    if (kind === Surface.star) uniforms.convection.value.set(...stellarConvection(clock.elapsedTime))
  })
  return (
    <shaderMaterial
      key={clouds ? 'cloudy' : terrain ? 'mapped' : 'procedural'}
      defines={clouds ? { BODY_MAP: 1, CLOUD_MAP: 1 } : terrain ? { BODY_MAP: 1 } : {}}
      uniforms={uniforms} vertexShader={vertexShader} fragmentShader={fragmentShader}
    />
  )
}
