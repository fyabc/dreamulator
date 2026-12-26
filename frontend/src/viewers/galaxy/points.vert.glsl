uniform float size, fade, mode, radius, pixelScale;
uniform vec3 center;
uniform bool elliptical;
varying vec3 tint;
varying float star;

void main() {
  vec3 p = position;
  float q = hashStar(p * .61);
  float alpha = fade;
#ifdef USE_COLOR
  tint = color;
#else
  vec3 v = (position - center) / radius;
  float r = length(v.xz);
  float s = hashStar(p * .017), h = hashStar(p * .051);
  vec3 coord = v * 8.72;
  float n = noise(coord) + .56 * noise(coord * 2.7) + .32 * noise(coord * 6.3) + .2 * noise(coord * 16.);
  float core = 1. - smoothstep(.025, .14, r);
  float gas = smoothstep(.7, 1.46, n);
  if (!elliptical) {
    vec2 radial = v.xz / max(.0001, r);
    float field = smoothstep(.69, .96, q);
    vec2 jitter = radial * ((s+h-1.)*.032 + (n-1.)*.0375 + field*(q-.5)*.102);
    jitter += vec2(-radial.y, radial.x) * ((s-.5)*.046 + (n-1.)*.0153);
    p.xz += radius * (jitter * (1.-core) + v.z * vec2(.45,-.28) * core);
    p.y += radius * (.75*v.y + .021*sin(v.z*3.)*cos(v.x*1.92)*r);
  }
  vec3 arms = mix(vec3(.26,.38,.65), vec3(.71,.81,1.), gas);
  arms = mix(arms, vec3(1.,.37,.29), .7*smoothstep(.65,.82,noise(coord*3.3))*gas);
  tint = mix(arms, vec3(1.,.62,.32), 1.-smoothstep(.05,.39,r));
  tint = elliptical ? vec3(1.,.85,.66) : mix(tint, vec3(1.,.68,.31), core);
  alpha *= mix(.065,.56,gas)*(.48+q)*(1.-.72*smoothstep(.38,1.03,r));
  alpha *= (1.-smoothstep(.66,1.09,r))*(.19+.81*smoothstep(.04,.23,r));
  alpha *= (.75+.5*(s+h))*mix(.40,.62,smoothstep(.12,.65,r))*(.7+.3*h);
  alpha *= mode == 0. ? .105 : mix(.04,1.,pow(h,5.));
#endif
  vec4 eye = modelViewMatrix * vec4(p, 1.);
  gl_Position = projectionMatrix * eye;
  float d = max(-eye.z, .1);
  star = mode == 0. ? 0. : 1.;
#ifdef USE_COLOR
  gl_PointSize = pixelScale * clamp(size*(.56+q) + 550./d, 3., 80.);
  if (mode < 3.5) alpha *= smoothstep(1.,33.,d);
#else
  // Depth in disk radii also accounts for the interactive overview scale.
  float depth = d / (radius * length(modelMatrix[0].xyz));
  float px = size * (.52+.80*q) * .33 / depth;
  if (mode == 0.) {
    gl_PointSize = pixelScale * clamp(px, 3., 75.);
    alpha *= (.28+.72*smoothstep(.44,1.97,depth)) * smoothstep(.058,.455,depth);
  } else {
    gl_PointSize = pixelScale * clamp(3.+px, 3., 24.);
    alpha *= smoothstep(.005,.095,depth)*(.65+.35*smoothstep(.29,1.31,depth));
  }
#endif
  tint *= alpha;
}
