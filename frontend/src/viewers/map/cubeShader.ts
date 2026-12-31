import { cubeProjectionGLSL } from './cubeProjection'
import { sitingGLSL, sitingUniforms, type waterTexture } from './sitingWater'
import * as THREE from 'three'
import type { CubeScalar } from './cubeScalars'
import { surfaceGLSL } from './cubeSurface'
import { scalarGLSL } from './cubeScalarShader'
import type { CubeCategories } from './cubeCategories'
import type { CubeTerrain } from './cubeTerrain'
import { nativePlateGLSL, type NativePlates } from './nativePlates'

export type CubeLayer = {
  scalar?: CubeScalar
  scalarOpacity?: number
  cube: CubeTerrain | null
  categories?: CubeCategories | null
  nativePlates?: NativePlates
  water?: ReturnType<typeof waterTexture> | null
  coast: boolean
  relief: boolean
  landsea: boolean
}

export function cubeUniforms(layer?: CubeLayer | null) {
  const data = layer?.cube
  return {
    uSurface: { value: data?.surface?.tex ?? null },
    uSurfaceAxes: { value: data?.surface?.axes ?? new Float32Array(54) },
    uSurfaceSize: { value: data?.surface?.size ?? 0 },
    uCubeFaces: { value: data?.tex ?? null },
    uCubePalette: { value: data?.palette ?? null },
    uCubeAxes: { value: data?.axes ?? new Float32Array(54) },
    uCubeSize: { value: data?.size ?? 0 },
    uCubeSea: { value: data?.sea ?? 0 },
    uHeightSpan: { value: data ? data.maxM - data.minM : 0 },
    uCubeLandColor: { value: new THREE.Color(0x4caf50) },
    uCubeSeaColor: { value: new THREE.Color(0x1565c0) },
    uCubeMask: { value: Boolean(layer?.landsea) },
    uCubeCoast: { value: Boolean(layer?.coast && !data?.surface) },
    uCubeRelief: { value: Boolean(layer?.relief) },
  }
}

export const cubeGLSL = `
${cubeProjectionGLSL}
${surfaceGLSL}
uniform highp sampler2DArray uCubeFaces;
uniform highp sampler2D uCubePalette;
uniform vec3 uCubeAxes[18];
uniform float uCubeSize, uCubeSea, uHeightSpan;
uniform bool uCubeMask, uCubeCoast, uCubeRelief;
uniform vec3 uCubeLandColor, uCubeSeaColor;
float cubeHeight(vec2 p) {
  int f;
  vec2 xy = cubeUV(p, uCubeAxes, f) * uCubeSize + .5;
  ivec3 cell = ivec3(ivec2(floor(xy)), f);
  vec2 t = fract(xy);
  // Filter at shader precision. Hardware RG8 filtering may round the high
  // byte before decoding, creating terraces around sea level.
  vec2 top = mix(texelFetch(uCubeFaces,cell,0).rg, texelFetch(uCubeFaces,cell+ivec3(1,0,0),0).rg,t.x);
  vec2 bottom = mix(texelFetch(uCubeFaces,cell+ivec3(0,1,0),0).rg, texelFetch(uCubeFaces,cell+ivec3(1,1,0),0).rg,t.x);
  return dot(mix(top,bottom,t.y), vec2(1.,256.)) / 257.;
}
vec3 cubeColor(vec2 uv) {
  vec2 p = (uv-.5)*vec2(6.28318530718,3.14159265359);
  float h = cubeHeight(p);
  int code = int(h*65535.+.5);
  bool land = h > uCubeSea;
  vec4 ramp = texelFetch(uCubePalette, ivec2(code & 255, code >> 8), 0);
  vec3 rgb = uSurfaceSize > 0. ? surfaceLinear(satelliteRGB(p,ramp,(h-uCubeSea)*uHeightSpan)) : ramp.rgb;
  if (uCubeMask) rgb = land ? uCubeLandColor : uCubeSeaColor;
  bool surfaceRelief = uSurfaceSize > 0. && land && !uCubeMask;
  // Attenuate subpixel slopes when many DEM samples map to one screen pixel.
  float footprint = max(length(dFdx(p)*vec2(cos(p.y),1.)),length(dFdy(p)*vec2(cos(p.y),1.)));
  if (uCubeCoast || uCubeRelief || surfaceRelief) {
    // Sample in geographic east/north so light direction cannot flip at a face edge.
    float stepRad = 1.57079632679 / uCubeSize;
    vec2 dx = vec2(stepRad/max(.02,cos(p.y)),0.);
    vec2 dy = vec2(0.,stepRad);
    vec4 nb = vec4(cubeHeight(p-dx),cubeHeight(p+dx),cubeHeight(p-dy),cubeHeight(p+dy));
    if (surfaceRelief || (uCubeRelief && !uCubeMask)) {
      // Keep the ocean floor out of coastal slope estimates. Use the same
      // cartographic light on both maps, independent of the day/night overlay.
      vec4 z = surfaceRelief ? max(nb,vec4(uCubeSea)) : nb;
      vec3 normal = normalize(vec3((z.xz-z.yw)*38.,1.));
      float shade = max(0.,dot(normal,vec3(-.5,.5,.70710678)));
      if (surfaceRelief) {
        // Neutral on level ground, cool skylight in shadow. Work in linear
        // light so highlights retain detail instead of clipping to white.
        float contrast = (shade - .70710678) * inversesqrt(max(1., footprint / stepRad));
        rgb *= 1. + min(contrast,0.) * vec3(.80,.65,.46) + max(contrast,0.) * .32;
      } else {
        rgb *= 1. - (land ? .58 : .22)*(1.-shade);
      }
    }
    if (uCubeCoast) {
      float low = min(min(nb.x,nb.y),min(nb.z,nb.w));
      float high = max(max(nb.x,nb.y),max(nb.z,nb.w));
      float edge = min(.5, .5*fwidth(h) / max(1.e-6,high-low));
      if (low <= uCubeSea && high > uCubeSea) {
        float diff = abs(h-uCubeSea) / (high-low);
        rgb = mix(rgb,vec3(.007),1.-smoothstep(.12,.36+edge,diff));
      }
    }
  }
  return rgb;
}
`

// Sample the same native fields in the plane display shader and the globe material.
// A geographic offset crosses a face edge through cubeUV rather than clamping
// the adjacent sample to the last row of the current face.
export const categoryGLSL = `
${scalarGLSL}
${sitingGLSL}
${nativePlateGLSL}
uniform highp sampler2DArray uCategoryTex;
uniform vec3 uCategoryAxes[18], uCategoryOpacity;
uniform int uCategoryCount;
uniform bool uCategoryBase, uCategoryCoast;
ivec3 categoryCell(vec2 p) {
  int f;
  vec2 uv = cubeUV(p, uCategoryAxes, f);
  ivec2 size = textureSize(uCategoryTex, 0).xy;
  return ivec3(min(ivec2(uv * vec2(size)), size - 1), f);
}
float categoryLand(vec2 p) {
  return step(.5, texelFetch(uCategoryTex, categoryCell(p), 0).a);
}
vec3 categoryColor(vec2 uv, vec3 background) {
  if (uCategoryCount == 0) return u_waterSize.z > 0. ? sitingColor(uv,background) : background;
  vec2 p = (uv-.5)*vec2(6.28318530718,3.14159265359);
  ivec3 cell = categoryCell(p);
  vec3 color = uCategoryBase ? vec3(.12,.16,.22) : background;
  for (int i = 0; i < 3; i++) {
    if (i >= uCategoryCount) break;
    vec4 value = texelFetch(uCategoryTex, cell + ivec3(0,0,6*i), 0);
    if (i == uPlateSlice) value = vec4(plateColor(p, value.rgb), 1.);
    float valid = mod(floor(value.a*3.+.5),2.);
    color = mix(color, value.rgb, valid * uCategoryOpacity[i]);
  }
  if (uCategoryBase && uCategoryCoast) {
    vec2 dx = .68*dFdx(p), dy = .68*dFdy(p);
    float land = categoryLand(p);
    float edge = abs(land-categoryLand(p+dx)) + abs(land-categoryLand(p-dx))
               + abs(land-categoryLand(p+dy)) + abs(land-categoryLand(p-dy));
    color = mix(color, vec3(.007), min(1.,edge*.78));
  }
  return u_waterSize.z > 0. ? sitingColor(uv,color) : color;
}
`

export function categoryUniforms(layer?: CubeLayer | null) {
  const data = layer?.categories
  const scalar = layer?.scalar
  return {
    uScalarTex: { value: scalar?.tex ?? null },
    uScalarPalette: { value: scalar?.palette ?? null },
    uScalarAxes: { value: scalar?.axes ?? new Float32Array(54) },
    uScalarRange: { value: scalar?.range ?? new THREE.Vector3() },
    uScalarActive: { value: !!scalar },
    uScalarSmooth: { value: !!scalar?.smooth },
    uScalarLand: { value: !!scalar?.landOnly },
    uScalarOpacity: { value: layer?.scalarOpacity ?? 1 },
    ...(layer?.water ? {
      u_water: { value: layer.water.texture },
      u_waterSize: { value: layer.water.size },
      u_waterBasis: { value: layer.water.basis },
    } : sitingUniforms()),
    uCategoryTex: { value: data?.tex ?? null },
    uPlateGeometry: { value: layer?.nativePlates?.tex ?? null },
    uPlateSlice: { value: layer?.nativePlates && data ? data.fields.indexOf('plates') : -1 },
    uCategoryAxes: { value: data?.axes ?? new Float32Array(54) },
    uCategoryCount: { value: data?.fields.length ?? 0 },
    uCategoryOpacity: { value: data?.opacity ?? new THREE.Vector3() },
    uCategoryBase: { value: !!data?.standalone },
    uCategoryCoast: { value: !!layer?.coast },
  }
}

export function tintCubeGlobe(shader: THREE.WebGLProgramParametersWithUniforms, layer: CubeLayer) {
  Object.assign(shader.uniforms, cubeUniforms(layer), categoryUniforms(layer))
  shader.fragmentShader = cubeGLSL + categoryGLSL + shader.fragmentShader.replace('#include <map_fragment>',
    '#include <map_fragment>\n diffuseColor.rgb = fieldColor(vMapUv,diffuseColor.rgb); diffuseColor.rgb = categoryColor(vMapUv,diffuseColor.rgb);')
}
