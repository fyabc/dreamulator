// Both views interpolate physical quantities before applying the legend.
// Missing values have zero RGB and contribute no weight.
export const scalarGLSL = `
uniform highp sampler2DArray uScalarTex;
uniform sampler2D uScalarPalette;
uniform vec3 uScalarAxes[18], uScalarRange;
uniform bool uScalarActive, uScalarSmooth, uScalarLand;
uniform float uScalarOpacity, uHeightSpan;
vec4 scalarAt(ivec3 cell) {
  vec4 s = texelFetch(uScalarTex,cell,0);
  return vec4(s.xyz,mod(s.w,2.));
}
vec4 scalarFilter(vec2 xy, int f) {
  ivec3 cell = ivec3(ivec2(floor(xy)), f);
  vec2 t = fract(xy);
  vec4 a = mix(scalarAt(cell),scalarAt(cell+ivec3(1,0,0)),t.x);
  vec4 b = mix(scalarAt(cell+ivec3(0,1,0)),scalarAt(cell+ivec3(1,1,0)),t.x);
  return mix(a,b,t.y);
}
ivec3 scalarCell(vec2 xy, int n, int f) {
  return ivec3(clamp(ivec2(xy),ivec2(0),ivec2(n-1))+1, f);
}
float scalarLand(vec2 p, int n) {
  int f;
  vec2 xy = cubeUV(p,uScalarAxes,f)*float(n);
  return step(2.,texelFetch(uScalarTex,scalarCell(xy,n,f),0).w);
}
vec3 fieldColor(vec2 uv, vec3 background) {
  if (!uScalarActive) return uCubeSize > 0. ? cubeColor(uv) : background;
  vec2 p = (uv-.5)*vec2(6.28318530718,3.14159265359);
  int f, n = textureSize(uScalarTex,0).x-2;
  vec2 xy = cubeUV(p,uScalarAxes,f)*float(n);
  vec4 raw = texelFetch(uScalarTex,scalarCell(xy,n,f),0);
  float domain = floor(raw.w*.5);
  vec4 s = uScalarSmooth ? scalarFilter(xy+.5,f) : vec4(raw.xyz,mod(raw.w,2.));
  bool fine = uScalarSmooth && uCubeSize > 0.;
  float h = fine ? (cubeHeight(p)-uCubeSea)*uHeightSpan : 0.;
  bool water = domain == 2. || (fine ? h <= 0. : domain == 0.);
  bool missing = mod(raw.w,2.) < .5 && !(fine && uScalarLand && domain == 0.);
  vec3 color = vec3(.12,.16,.22);
  if (s.w > 1.e-6 && !missing && !(uScalarLand && water)) {
    vec3 data = s.xyz/s.w;
    float value = data.x + (h > 0. ? data.z*(h-data.y) : 0.);
    float t = uScalarRange.z > 0. ? log(1.+max(0.,value))/uScalarRange.z
        : (value-uScalarRange.x)/(uScalarRange.y-uScalarRange.x);
    float width = float(textureSize(uScalarPalette,0).x);
    float u = (clamp(t,0.,1.)*(width-1.)+.5)/width;
    color = mix(color,texture2D(uScalarPalette,vec2(u,.5)).rgb,uScalarOpacity);
  }
  if (uCubeCoast) {
    float edge;
    if (fine) {
      // Steep submarine shelves can have a large derivative without crossing
      // sea level. Require both signs inside the stroke's screen footprint.
      vec2 dx = .75*dFdx(p), dy = .75*dFdy(p);
      edge = 1.-smoothstep(.15,.95,abs(h)/max(fwidth(h),.001));
      if (edge > 0.) {
        vec4 nb = vec4(cubeHeight(p-dx),cubeHeight(p+dx),cubeHeight(p-dy),cubeHeight(p+dy));
        float low = min(min(nb.x,nb.y),min(nb.z,nb.w));
        float high = max(max(nb.x,nb.y),max(nb.z,nb.w));
        if (h > 0. ? low > uCubeSea : high <= uCubeSea) edge = 0.;
      }
    } else {
      vec2 dx = .68*dFdx(p), dy = .68*dFdy(p);
      float land = step(.5,domain);
      edge = abs(land-scalarLand(p+dx,n)) + abs(land-scalarLand(p-dx,n))
           + abs(land-scalarLand(p+dy,n)) + abs(land-scalarLand(p-dy,n));
    }
    color = mix(color,vec3(.007),min(1.,edge*.78));
  }
  return color;
}
`
