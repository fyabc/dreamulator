float hashStar(vec3 p) {
  p = fract(p * .1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}

float noise(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3. - 2. * f);
  vec3 a = vec3(1, 0, 0), b = a.yxz, c = a.yzx;
  return mix(
    mix(mix(hashStar(i), hashStar(i + a), f.x), mix(hashStar(i + b), hashStar(i + a + b), f.x), f.y),
    mix(mix(hashStar(i + c), hashStar(i + a + c), f.x), mix(hashStar(i + b + c), hashStar(i + a + b + c), f.x), f.y),
    f.z);
}
