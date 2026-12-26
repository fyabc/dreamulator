uniform float opacity;
uniform float bar;
uniform float span;
uniform sampler2D density;
varying vec2 plane;

float cloud(vec2 p) {
  float v = 0., w = .56;
  for (int i = 0; i < OCTAVES; i++) {
    v += w * (noise(vec3(p, 3.21)) - .5);
    p = mat2(1.71, 1.22, -1.22, 1.71) * p + 8.93;
    w *= .65;
  }
  return v;
}

void main() {
  vec2 p = plane;
  float r = length(p);
  if (r > 1.13) discard;
  float f = cloud(10.*p);
  vec2 radial = p/max(r, .0001);
  float jitter = .042*f+.017*sin(p.x*14.+p.y*7.);
  vec2 coord = p+(radial+vec2(radial.y, -radial.x)*.5)*jitter;
  float arm = texture2D(density, .5+coord/span).r;
  float offset = texture2D(density, .5+(coord+radial*.030)/span).r;
  float detail = cloud(36.*p+vec2(f, 0.));
  // Warp in disk space. Stretching polar noise by the arm winding also
  // stretches its finest octaves into concentric hairlines.
  vec2 flow = vec2(f, cloud(8. * p.yx + 7.9));
  float lane = .59 * cloud(17. * p + 1.45 * flow) + .41 * detail;
  float edge = 1.-smoothstep(.64, 1.10, r+f*.14);
  // Interleaved dust lanes absorb blue light more strongly.
  float dust = smoothstep(-.12, .28, lane+.20*f)*(.18+offset*2.01);
  float gas = clamp(arm*2.18, 0., 1.)*smoothstep(.08, .31, r);
  float glow = exp(-2.54*r)*(.54+.46*(1.-smoothstep(.39, .98, r)));
  vec3 oldStars = vec3(.60, .53, .45)*glow*(1.04+.47*f);
  float bulge = length(mat2(.86, -.51, .51, .86)*p*vec2(1., bar));
  vec3 core = vec3(1., .81, .61)*(1.54*exp(-bulge*13.)+4.4*exp(-r*60.));
  vec3 blue = mix(vec3(.77, .73, .73), vec3(.50, .74, 1.19), smoothstep(.19, .63, r));
  vec3 light = oldStars+core+blue*gas*max(0., .70+2.25*f+detail*1.5)*exp(-.97*r);
  light*=exp(-dust*vec3(.72, 1.15, 1.58)*smoothstep(.012, .145, r));
  light+=vec3(.66, .82, 1.13)*gas*smoothstep(.10, .52, f+.46*detail)*smoothstep(.14, .33, r);
  light+=vec3(1.53, .21, .33)*gas*smoothstep(.20, .38, detail)*max(0., f+.12);
  gl_FragColor = vec4(1.-exp(-light), edge*opacity);
}
