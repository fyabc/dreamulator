/** Procedural facade atlas. Red stores wall brightness, green glass coverage,
 *  blue pale trim. Baking once keeps the fragment cost independent of the
 *  number of windows. Rows are upper, street, entrance, roof. */
export function createCityAtlas() {
  const canvas = document.createElement('canvas')
  canvas.width = 768
  canvas.height = 512
  const ctx = canvas.getContext('2d')!
  const rect = (x: number, y: number, w: number, h: number, color: string) => {
    ctx.fillStyle = color
    ctx.fillRect(x, y, w, h)
  }
  const glass = (x: number, y: number, w: number, h: number, panes: number) => {
    rect(x - 3, y - 3, w + 6, h + 9, '#800000')
    rect(x - 3, y - 4, w + 6, h + 6, '#ec00b0')
    rect(x, y, w, h, '#420000')
    const step = (w - 3) / panes
    for (let p = 0; p < panes; p++) {
      const left = x + 3 + p * step
      rect(left, y + 3, step - 3, h - 6, '#006900')
      rect(left, y + 9, step - 3, h * 0.55, '#00ef00')
      rect(left, y + h * 0.62, step - 3, h * 0.28, '#00af00')
      rect(left, y + h * 0.28, step - 3, 2, '#3c0000')
      rect(left + 1, y + 9, 2, h - 14, '#590060')
    }
    rect(x - 5, y + h, w + 10, 4, '#ff00d0')
  }
  const bay = (style: number, row: number) => {
    rect(0, 0, 128, 128, '#f50000')
    // Horizontal joints, plinth and shadow beneath the slab.
    rect(0, 0, 128, 5, '#b00000')
    rect(0, 5, 128, 2, '#ff0040')
    if (row > 0) rect(0, 112, 128, 16, '#8a0000')
    if (row === 2) {
      if (style === 3) {
        rect(11, 20, 106, 108, '#520000')
        for (let i = 0; i < 12; i++) rect(15, 26 + i * 9, 98, 8, '#ac0040')
        return
      }
      rect(26, 18, 76, 110, '#400000')
      rect(31, 26, 66, 100, '#720000')
      glass(36, 32, 56, 64, 2)
      rect(63, 30, 2, 96, '#390000')
      rect(14, 19, 100, 7, '#680000')
      rect(11, 12, 106, 9, '#ef0060')
      return
    }
    if (style === 0) {
      glass(31, 25, 66, 65, 2)
      if (row === 0) {
        rect(20, 75, 88, 3, '#550000')
        for (let x = 21; x < 109; x += 8) rect(x, 76, 2, 19, '#680000')
        rect(18, 95, 92, 5, '#ee0060')
      }
    } else if (style === 1) {
      glass(8, row ? 28 : 17, 112, row ? 78 : 77, 3)
      rect(0, 0, 128, 11, '#890000')
      if (row) rect(3, 14, 122, 9, '#ba0030')
    } else if (style === 2) {
      rect(0, 6, 9, 122, '#dd0055')
      rect(9, 6, 3, 122, '#980000')
      glass(36, 18, 56, 80, 2)
      rect(18, 8, 92, 6, '#ff00db')
    } else {
      for (let i = 0; i < 128; i += 8) rect(i, 5, 2, 123, '#ca0000')
      glass(8, 23, 112, 34, 4)
    }
  }
  const roof = (style: number) => {
    rect(0, 0, 128, 128, '#fa0000')
    if (style === 1) {
      for (let y = 0; y < 128; y += 8) {
        rect(0, y, 128, 1.5, '#ba0000')
        for (let x = y % 16 ? 4 : 0; x < 128; x += 8) rect(x, y + 1, 1, 6, '#d70000')
      }
    } else if (style === 2) {
      for (let x = 0; x < 128; x += 12) {
        rect(x, 0, 3, 128, '#a70000')
        rect(x + 3, 0, 1, 128, '#ff0080')
      }
    } else {
      rect(0, 0, 2, 128, '#cf0000')
      rect(0, 0, 128, 2, '#cf0000')
      if (style === 3) {
        rect(38, 36, 68, 66, '#880000')
        rect(30, 28, 67, 65, '#ec0070')
        for (let i = 0; i < 8; i++) rect(37, 34 + 7 * i, 52, 4, '#810000')
      }
    }
  }
  for (let row = 0; row < 4; row++) {
    for (let style = 0; style < 4; style++) {
      ctx.save()
      ctx.translate(style * 128, row * 128)
      ctx.beginPath()
      ctx.rect(0, 0, 128, 128)
      ctx.clip()
      if (row === 3) roof(style)
      else bay(style, row)
      ctx.restore()
    }
  }
  // Explicit reduced copies avoid bleeding between adjacent tiles and work
  // with the linear sampler Cesium uses for material canvases.
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(canvas, 0, 0, 512, 512, 512, 0, 128, 128)
  ctx.drawImage(canvas, 512, 0, 128, 128, 640, 0, 32, 32)
  return canvas
}

// Both adapters feed the same facade coordinates and sRGB material colours.
// Derivatives are taken before fract so adjacent bays do not produce seams.
export const CITY_SURFACE_GLSL = `
vec3 cityTile(sampler2D atlas, vec2 tile, vec2 uv, float size, float offset) {
    vec2 texel = vec2(offset, 0.) + tile * size + .5 + vec2(uv.x, 1.0 - uv.y) * (size - 1.);
    return textureLod(atlas, vec2(texel.x / 768., 1. - texel.y / 512.), 0.).rgb;
}

// One virtual room per bay. Reconstruct the local axes from the gradients
// of the continuous facade coordinates, including the bay aspect ratio.
vec3 cityRoom(vec3 glass, vec2 uv, vec3 eye, vec3 dx, vec3 dy, vec2 sx, vec2 sy, float variant) {
    vec3 u = dx * sy.y - dy * sx.y;
    vec3 v = dy * sx.x - dx * sy.x;
    vec3 ray = normalize(eye);
    float facing = abs(dot(ray, normalize(cross(dx, dy))));
    vec2 slope = vec2(dot(ray, u) * dot(v,v) / max(dot(u,u), 1.e-20), dot(ray, v))
               / (max(facing, .16) * max(length(v), 1.e-10));
    vec2 edge = mix(uv, 1. - uv, step(vec2(0.), slope)) / max(abs(slope), vec2(.0001));
    float back = .48 + .28 * variant;
    float depth = min(back, min(edge.x, edge.y));
    vec2 hit = clamp(uv + slope * depth, 0., 1.);
    float side = step(edge.x, edge.y);
    float panel = mix(.60, .95, hit.y);
    float wall = mix(mix(.58, 1.12, hit.y), panel, side);
    float rear = smoothstep(back - .025, back, depth);
    float trim = 1. - .36 * smoothstep(.31, .33, abs(hit.x - .5));
    float light = mix(wall, (.96 + .32 * hit.y) * trim, rear);
    light *= 1. - .34 * depth / back;
    // A grazing view sees primarily reflected sky. Keep the original
    // illumination mask and cap the contribution of luminous rooms.
    vec3 room = glass * light * mix(vec3(.87,.97,1.), vec3(1.15,1.,.84), variant);
    return mix(glass * 1.16, room, smoothstep(.12, .65, facing));
}

vec3 citySurface(sampler2D atlas, vec3 face, vec4 dims, vec3 tone, float night, float ground, vec3 eye, float solarDay) {
    float side = floor(face.z + .5);
    bool roof = side > 3.5;
    bool flatRoof = side == 4.;
    vec2 count = roof ? vec2(dims.x, flatRoof ? dims.y : ceil(dims.y * .5))
                      : vec2(mod(side, 2.) < .5 ? dims.x : dims.y, dims.z);
    vec2 coord = face.xy * count;
    vec2 sx = dFdx(coord), sy = dFdy(coord);
    vec3 dx = dFdx(eye), dy = dFdy(eye);
    vec2 footprint = abs(sx) + abs(sy);
    float px = 1.0 / max(0.0001, max(footprint.x, footprint.y));
    // The far view uses only material colour and the geometric silhouette.
    if (px < 1.6) return tone * (roof ? .92 : .81);
    vec2 cell = floor(coord);
    vec2 uv = fract(coord);
    float code = floor(dims.w + .5);
    float part = floor(code / 4096.);
    code = mod(code, 4096.);
    float seed = floor(code / 16.);
    float col = mod(code, 4.);
    float row = cell.y > .5 ? 0.0 : 1.0;
    bool door = part == 0. && row > .5 && side == mod(floor(code / 4.), 4.) && cell.x == floor(count.x * .5);
    if (door) {
        row = 2.0;
        uv.y = clamp((coord.y - ground) / max(.45, 1. - ground), 0., 1.);
    }
    if (roof) {
        row = 3.0;
        col = side - 4.;
        vec2 vent = floor(count * (.25 + .5 * fract(seed * vec2(.23, .47))));
        if (flatRoof && seed > 64. && all(equal(cell, vent))) col = 3.0;
    }
    // The clock face is upright in facade space. Angles advance clockwise from noon.
    if (part == 2. && !roof) {
        vec2 p = (face.xy - .5) * vec2(count.x / count.y, 1.);
        float r = length(p);
        float aa = max(.003, fwidth(r));
        vec3 trim = vec3(.21,.29,.28);
        vec3 dial = mix(vec3(.99,.89,.63), trim, smoothstep(.32-aa,.32+aa,r));
        float marks = cos(12. * atan(p.y, p.x));
        vec2 angle = 6.28318530718 * solarDay * vec2(2., 24.);
        vec2 hour = vec2(sin(angle.x), cos(angle.x));
        vec2 minute = vec2(sin(angle.y), cos(angle.y));
        float hands = min(length(p - hour * clamp(dot(p, hour), 0., .17)),
                          length(p - minute * clamp(dot(p, minute), 0., .235)));
        if (r > .25 && marks > .9 && px > 18.) dial = trim;
        dial = mix(trim, dial, smoothstep(.01-aa,.01+aa,hands));
        return mix(dial, tone, smoothstep(.39-aa,.39+aa,r));
    }
    if (part == 3.) {
        float trim = smoothstep(.025,.08,face.y) * (1. - smoothstep(.8,.94,face.y));
        if (side == 5.) trim = .5 + .3 * cos(face.x * 44.);
        return tone * (.76 + .34 * trim);
    }
    if (part == 4. && !roof) {
        float pane = smoothstep(.02,.09,min(uv.x,1.-uv.x)) * smoothstep(.04,.15,uv.y);
        vec3 glass = mix(vec3(.12,.25,.32),vec3(.46,.68,.73),face.y);
        return mix(tone, mix(glass, vec3(.96,.79,.45), night*.55), pane);
    }
    if (part == 1. && !roof) row = 0.;
    vec2 tile = vec2(col, row);
    vec3 mask;
    if (px <= 8.) mask = cityTile(atlas, tile, uv, 8., 640.);
    else if (px >= 56.) mask = cityTile(atlas, tile, uv, 128., 0.);
    else {
        mask = cityTile(atlas, tile, uv, 32., 512.);
        if (px < 16.) mask = mix(cityTile(atlas, tile, uv, 8., 640.), mask, smoothstep(8., 16., px));
        if (px > 32.) mask = mix(mask, cityTile(atlas, tile, uv, 128., 0.), smoothstep(32., 56., px));
    }
    vec3 painted = mix(tone, vec3(.93,.91,.85), mask.b) * mask.r;
    float lit = step(.72, fract(dot(cell, vec2(.71,.37)) + seed * .17 + side * .43));
    vec3 glass = mix(vec3(.32,.46,.56), vec3(1.,.74,.38), night * lit);
    if (!roof && !door && px > 42. && mask.g > 0.) {
        float variant = fract(seed * .73 + dot(cell, vec2(.39, .51)));
        vec3 room = cityRoom(glass, uv, eye, dx, dy, sx, sy, variant);
        glass = mix(glass, room, smoothstep(42., 85., px));
    }
    painted += glass * mask.g * (1. + 3. * night * lit);
    if (part == 1. && !roof) {
        float pier = min(uv.x, 1. - uv.x);
        painted = mix(tone * (pier < .06 ? 1.11 : .81), painted, smoothstep(.085,.115,pier));
    }
    if (roof) {
        vec2 edge = min(coord, count - coord);
        float rim = flatRoof ? min(edge.x, edge.y) : edge.y;
        painted *= mix(.66, 1., smoothstep(.025, .075, rim));
        painted += .17 * (1. - smoothstep(.01, .035, rim));
    } else {
        // No windows in the gable or the downhill extension of a foundation.
        if (face.y > 1.) painted = tone * .91;
        if (coord.y < (door ? ground : 0.)) painted = tone * .54;
        painted *= mix(.67, 1., smoothstep(.0,.11,abs(count.y - coord.y)));
    }
    return mix(tone * (roof ? .92 : .81), painted, smoothstep(1.6, 6., px));
}
`
