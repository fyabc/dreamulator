import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import * as THREE from 'three'
import type { NightSource } from './nightPattern'
import type { NetworkLayer, Roads, SettlementDocument } from '../../api/settlements'
import type { PlanetViewState } from './usePlanetViewState'
import { useGeometry, type useSettlements } from './useSettlements'
import { sunDirection, TWILIGHT_LO } from '../utils/solar'

export type LightSites = Float32Array

// React Query shares the immutable source documents across projections.
// A new road revision or radius invalidates the pattern; evicting the
// settlement document also releases the CPU buffer.
const patterns = new WeakMap<SettlementDocument, {
  roads: Roads | null
  radiusKm: number
  points: LightSites
}>()

export function useNightLighting(world: string | undefined, view: PlanetViewState, query: ReturnType<typeof useSettlements>) {
  const doc = query.data?.planet.id === view.selectedPlanet ? query.data : null
  const unavailable = query.isError || view.meta?.static_layers?.settlements === false ||
    (!query.isPending && !doc?.settlements.length)
  const active = view.dayNightEnabled && view.nightLights === true && !unavailable
  const routes = useGeometry(world, view.selectedBranch, 'roads', doc?.grid?.network_key,
    active && view.meta?.static_layers?.network !== false ? 1 : 0)
  const radiusKm = view.meta?.radius_km ?? 6371
  const layer: NetworkLayer | undefined = routes.data
  const roads = layer?.schema === 'roads-v1' && layer.planet === doc?.planet.id ? layer : null
  const source = useMemo(() => {
    if (!active || !doc || routes.isFetching) return null
    const cached = patterns.get(doc)
    const points = cached?.roads === roads && cached.radiusKm === radiusKm ? cached.points : undefined
    return { doc, roads, radiusKm, points }
  }, [active, doc, radiusKm, roads, routes.isFetching])
  const [result, setResult] = useState<{ source: typeof source; points?: LightSites }>()
  useEffect(() => {
    if (!source || source.points) return
    const { doc, roads, radiusKm } = source
    const input: NightSource = {
      sites: doc.settlements.map(({ id, lon, lat, population }) => ({ id, lon, lat, population })),
      roads: roads ? { nodes: roads.nodes, segments: roads.segments } : undefined,
      radiusKm,
      water: doc.sitingWater,
    }
    const worker = new Worker(new URL('./nightPattern.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }: MessageEvent<LightSites>) => {
      patterns.set(doc, { roads, radiusKm, points: data })
      setResult({ source, points: data })
      worker.terminate()
    }
    worker.onerror = () => {
      setResult({ source })
      worker.terminate()
    }
    worker.postMessage(input)
    return () => {
      worker.terminate()
      setResult(undefined)
    }
  }, [source])
  const points = source?.points ?? (source && result?.source === source ? result.points : undefined)
  const failed = !!source && result?.source === source && !points
  if (view.nightLights === undefined) return undefined
  return {
    enabled: view.nightLights,
    toggle: view.setNightLights,
    failed: query.isError || failed,
    loading: active && !failed && !points,
    unavailable,
    sites: points,
  }
}

export function lightGeometry(sites: LightSites, globe: boolean) {
  const geometry = new THREE.BufferGeometry()
  const marks = new THREE.InterleavedBuffer(sites, 4)
  geometry.setAttribute('position', new THREE.InterleavedBufferAttribute(marks, 3, 0))
  geometry.setAttribute('extent', new THREE.InterleavedBufferAttribute(marks, 1, 3))
  // Positions are projected in GLSL. Culling must use the local map bounds.
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), globe ? 1 : Math.SQRT1_2)
  return geometry
}

// Screen blending gathers overlapping lights without clipping nearby cores.
// All lights share one draw call per world copy; time changes only a uniform.
const vertexShader = `
  attribute float extent;
  uniform vec3 sun;
  uniform float pixelRatio;
  varying float power;
  varying float warmth;
  varying float glow;

  void main() {
    vec2 ll = radians(position.xy);
    vec3 dir = vec3(cos(ll.y) * cos(ll.x), sin(ll.y), -cos(ll.y) * sin(ll.x));
    float night = 1. - smoothstep(${TWILIGHT_LO}, 0., dot(dir, sun));
    #ifdef GLOBE
      float facing = dot(dir, normalize(cameraPosition - dir));
      night *= smoothstep(0., .22, facing);
      vec3 local = dir;
    #else
      vec3 local = vec3(position.xy / vec2(360., 180.), 0.);
    #endif
    if (night * position.z <= 0.) {
      gl_Position = vec4(2., 2., 2., 1.);
      gl_PointSize = 1.;
      return;
    }
    vec4 clip = projectionMatrix * modelViewMatrix * vec4(local, 1.);
    #ifdef GLOBE
      float zoom = 1.8 / max(.01, clip.w);
    #else
      float zoom = 5. / clip.w;
    #endif
    float detail = smoothstep(.55, 9., zoom);
    bool core = extent > 4.;
    float size = core ? extent * (1. + 1.55 * detail) : extent * (1. + .75 * detail);
    power = night * position.z * (core ? .65 : .34 + 1.0 * detail);
    warmth = core ? .85 : 1. - smoothstep(.10, .48, position.z);
    glow = core ? 1. : 0.;
    gl_Position = clip;
    gl_PointSize = size * pixelRatio;
  }
`

const fragmentShader = `
  varying float power;
  varying float warmth;
  varying float glow;

  void main() {
    vec2 q = gl_PointCoord * 2. - 1.;
    float r2 = dot(q, q);
    vec3 tint = mix(vec3(1.,.97,.89), vec3(1.,.62,.26), warmth);
    vec3 color = tint * exp(-r2 * mix(8., 30., glow)) + vec3(.27,.13,.04) * exp(-r2 * 3.);
    gl_FragColor = vec4(color * power * (1. - smoothstep(.5,1.,r2)), 1.);
  }
`

export function useNightLights(sites: LightSites | undefined, globe: boolean, lon = 0, declination = 0) {
  const points = useMemo(() => {
    if (!sites?.length) return null
    const material = new THREE.ShaderMaterial({
      vertexShader, fragmentShader, defines: globe ? { GLOBE: 1 } : {},
      uniforms: { sun: { value: new THREE.Vector3() }, pixelRatio: { value: 1 } },
      transparent: true, depthWrite: false, toneMapped: false,
      blending: THREE.CustomBlending, blendSrc: THREE.OneMinusDstColorFactor, blendDst: THREE.OneFactor,
    })
    const lights = new THREE.Points(lightGeometry(sites, globe), material)
    lights.raycast = () => {}
    lights.onBeforeRender = renderer => { material.uniforms.pixelRatio.value = renderer.getPixelRatio() }
    return lights
  }, [sites, globe])
  useLayoutEffect(() => {
    if (points) points.material.uniforms.sun.value.set(...sunDirection(lon, declination))
  }, [points, lon, declination])
  useEffect(() => () => {
    points?.geometry.dispose()
    points?.material.dispose()
  }, [points])
  return points
}
