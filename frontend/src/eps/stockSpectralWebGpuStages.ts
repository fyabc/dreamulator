const POINTS_PER_RING = 64

/** Generate the WGSL float32 twiddle constants for a stock longitude ring. */
function rootsOfUnity() {
  return Array.from({ length: POINTS_PER_RING }, (_, index) => {
    const angle = 2 * Math.PI * index / POINTS_PER_RING
    /** Format a twiddle component as a valid WGSL float literal. */
    const coordinate = (value: number) => Math.abs(value) < 1e-15 ? '0.0' : Math.fround(value).toExponential(9)
    return `vec2<f32>(${coordinate(Math.cos(angle))}, ${coordinate(Math.sin(angle))})`
  }).join(',\n')
}

/** Emit the stock WGSL kernels that transform data along longitude rings. */
export function stockLongitudeWebGpuStages(longitudeStep: number) {
  return `
const STOCK_RING = ${POINTS_PER_RING}u;
const stockRoots = array<vec2<f32>, STOCK_RING>(${rootsOfUnity()});
const STOCK_DIAGONAL = 0.7071067811865476;
const STOCK_NORMALIZE = 1.0 / f32(STOCK_RING);
var<workgroup> stockOctaves: array<vec2<f32>, 40>;
var<workgroup> stockHalves: array<vec2<f32>, 34>;

fn stockTwiddle(value: vec2<f32>, phaseIndex: u32, imaginarySign: f32) -> vec2<f32> {
  let phase = stockRoots[phaseIndex % STOCK_RING] * vec2<f32>(1.0, imaginarySign);
  return vec2<f32>(value.x * phase.x - value.y * phase.y, value.x * phase.y + value.y * phase.x);
}

fn stockQuarterTurn(value: vec2<f32>, turns: u32) -> vec2<f32> {
  switch (turns % 4u) {
    case 0u: { return value; }
    case 1u: { return vec2<f32>(-value.y, value.x); }
    case 2u: { return -value; }
    default: { return vec2<f32>(value.y, -value.x); }
  }
}

fn stockConjugate(value: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(value.x, -value.y);
}

fn stockAnalyzeOctave(start: u32, order: u32) -> vec2<f32> {
  let head = vec4<f32>(source[start], source[start + 8u], source[start + 16u], source[start + 24u]);
  let tail = vec4<f32>(source[start + 32u], source[start + 40u], source[start + 48u], source[start + 56u]);
  if (order % 2u == 0u) {
    let pairs = head + tail;
    if (order == 2u) {
      return STOCK_NORMALIZE * vec2<f32>(pairs.x - pairs.z, pairs.w - pairs.y);
    }
    let evens = pairs.x + pairs.z;
    let odds = pairs.y + pairs.w;
    return vec2<f32>(STOCK_NORMALIZE * (evens + select(odds, -odds, order == 4u)), 0.0);
  }
  let pairs = head - tail;
  let even = STOCK_NORMALIZE * vec2<f32>(pairs.x, -pairs.z);
  let odd = (STOCK_DIAGONAL * STOCK_NORMALIZE) * vec2<f32>(pairs.y - pairs.w, -(pairs.y + pairs.w));
  return vec2<f32>(even.x + select(odd.x, -odd.x, order == 3u), odd.y + select(even.y, -even.y, order == 3u));
}

fn stockFoldOctaves(order: u32, parity: u32) -> vec2<f32> {
  if (order % 8u == 4u) {
    let first = stockOctaves[5u * parity + 4u].x;
    let second = stockOctaves[5u * (parity + 2u) + 4u].x;
    let third = stockOctaves[5u * (parity + 4u) + 4u].x;
    let fourth = stockOctaves[5u * (parity + 6u) + 4u].x;
    let diagonal = STOCK_DIAGONAL * vec2<f32>(second - fourth, -(second + fourth));
    return vec2<f32>(first + select(diagonal.x, -diagonal.x, order == 12u),
      diagonal.y + select(-third, third, order == 12u));
  }
  let band = (order + 4u) / 8u;
  let mirrored = order < 8u * band;
  let localOrder = u32(abs(i32(order) - i32(8u * band)));
  var bins: array<vec2<f32>, 4>;
  for (var residue = 0u; residue < 4u; residue += 1u) {
    let value = stockOctaves[5u * (parity + 2u * residue) + localOrder];
    let rotated = stockTwiddle(value, 2u * localOrder * residue, -1.0);
    bins[residue] = stockQuarterTurn(select(rotated, stockConjugate(rotated), mirrored), (4u - band) * residue);
  }
  return (bins[0] + bins[2]) + (bins[1] + bins[3]);
}

@compute @workgroup_size(STOCK_RING)
fn stockAnalyzeLongitude(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  if (lane < 40u) { stockOctaves[lane] = stockAnalyzeOctave(group.x * STOCK_RING + lane / 5u, lane % 5u); }
  workgroupBarrier();
  if (lane < 34u) { stockHalves[lane] = stockFoldOctaves(lane % 17u, lane / 17u); }
  workgroupBarrier();
  if (lane < ORDERS) {
    let mirrored = lane > 16u;
    let order = min(lane, 32u - lane);
    let even = stockHalves[order];
    let odd = stockHalves[17u + order];
    let combined = select(even, stockConjugate(even), mirrored)
      + stockTwiddle(select(odd, stockConjugate(odd), mirrored), lane, -1.0);
    series[group.x * ORDERS + lane] = combined * ${longitudeStep * POINTS_PER_RING};
  }
}

fn stockSpectrumAt(row: u32, order: u32) -> vec2<f32> {
  if (order >= ORDERS) { return vec2<f32>(0.0); }
  return series[row * ORDERS + order];
}

fn stockSplitSpectrum(row: u32, order: u32, parity: u32) -> vec2<f32> {
  let direct = stockSpectrumAt(row, order);
  if (order == 0u) { return vec2<f32>(0.5 * direct.x, 0.0); }
  if (order == 16u) { return vec2<f32>(select(direct.x, -direct.y, parity != 0u), 0.0); }
  let folded = stockConjugate(stockSpectrumAt(row, 32u - order));
  if (parity == 0u) { return direct + folded; }
  return stockTwiddle(direct - folded, order, 1.0);
}

fn stockUnfoldOctave(order: u32, residue: u32) -> vec2<f32> {
  let halfStart = 17u * (residue % 2u);
  let quarter = residue / 2u;
  if (order == 0u) {
    let mean = stockHalves[halfStart].x;
    let alternating = stockHalves[halfStart + 16u].x;
    let middle = stockQuarterTurn(stockHalves[halfStart + 8u], quarter).x;
    return vec2<f32>(mean + select(alternating, -alternating, quarter % 2u != 0u) + middle, 0.0);
  }
  if (order == 4u) {
    let low = stockHalves[halfStart + 4u];
    let high = stockHalves[halfStart + 12u];
    var value = low.x + high.x;
    if (quarter == 2u) { value = high.y - low.y; }
    if (quarter % 2u != 0u) {
      let combined = vec2<f32>(low.x - high.x, low.y + high.y);
      value = STOCK_DIAGONAL * select(combined.x - combined.y, -combined.x - combined.y, quarter == 3u);
    }
    return vec2<f32>(value, 0.0);
  }
  let left = stockHalves[halfStart + order];
  let right = stockHalves[halfStart + order + 8u];
  let leftFolded = stockConjugate(stockHalves[halfStart + 16u - order]);
  let rightFolded = stockConjugate(stockHalves[halfStart + 8u - order]);
  let odd = quarter % 2u != 0u;
  let evenPair = left + select(leftFolded, -leftFolded, odd);
  let oddPair = right + select(rightFolded, -rightFolded, odd);
  return stockTwiddle(evenPair + stockQuarterTurn(oddPair, quarter), 2u * order * quarter, 1.0);
}

fn stockRenderOctave(residue: u32, sample: u32) -> f32 {
  let start = 5u * residue;
  let mean = stockOctaves[start].x;
  let first = stockOctaves[start + 1u];
  let second = stockOctaves[start + 2u];
  let third = stockOctaves[start + 3u];
  let alternating = stockOctaves[start + 4u].x;
  if (sample % 2u == 0u) {
    let aligned = sample % 4u == 0u;
    let body = mean + alternating + select(-second.x, second.x, aligned);
    let odd = select(third.y - first.y, first.x + third.x, aligned);
    return 2.0 * (body + select(odd, -odd, sample >= 4u));
  }
  let body = 2.0 * (mean - alternating + select(-second.y, second.y, sample % 4u == 3u));
  let real = select(first.x - third.x, third.x - first.x, sample == 3u || sample == 5u);
  let imaginary = select(-(first.y + third.y), first.y + third.y, sample >= 4u);
  return body + 1.4142135623730951 * (real + imaginary);
}

@compute @workgroup_size(STOCK_RING)
fn stockSynthesizeLongitude(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  if (lane < 34u) { stockHalves[lane] = stockSplitSpectrum(group.x, lane % 17u, lane / 17u); }
  workgroupBarrier();
  if (lane < 40u) { stockOctaves[lane] = stockUnfoldOctave(lane % 5u, lane / 5u); }
  workgroupBarrier();
  output[group.x * STOCK_RING + lane] = stockRenderOctave(lane % 8u, lane / 8u);
}
`
}

/** Emit the stock WGSL kernels that project and reconstruct latitude modes. */
export function stockLatitudeWebGpuStages() {
  return `
override STOCK_MOMENTUM: bool = false;

fn stockProjectionWeights(latitude: u32, mode: u32) -> vec4<f32> {
  let offset = 4u * (latitude * MODES + mode);
  return vec4<f32>(tables.stockProjection[offset], tables.stockProjection[offset + 1u],
    tables.stockProjection[offset + 2u], tables.stockProjection[offset + 3u]);
}

fn stockModeParity(mode: u32, order: u32) -> f32 {
  var degree = order;
  while (degree * (degree + 1u) / 2u + order < mode) { degree += 1u; }
  return select(1.0, -1.0, (degree + order) % 2u != 0u);
}

@compute @workgroup_size(${POINTS_PER_RING})
fn stockAnalyzeLatitude(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let mode = globalId.x;
  if (mode >= MODES) { return; }
  let order = modeOrder(mode);
  let parity = stockModeParity(mode, order);
  var coefficient = vec2<f32>(0.0);
  for (var north = 0u; north < LATITUDES / 2u; north += 1u) {
    let south = LATITUDES - 1u - north;
    let pair = series[north * ORDERS + order] + parity * series[south * ORDERS + order];
    coefficient += stockProjectionWeights(north, mode).x * pair;
  }
  storeMode(mode, order, coefficient);
}

@compute @workgroup_size(${POINTS_PER_RING})
fn stockAnalyzeVectorLatitude(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let mode = globalId.x;
  if (mode >= MODES) { return; }
  let order = modeOrder(mode);
  let parity = stockModeParity(mode, order);
  var vorticity = vec2<f32>(0.0);
  var divergence = vec2<f32>(0.0);
  if (mode != 0u) {
    for (var north = 0u; north < LATITUDES / 2u; north += 1u) {
      let northIndex = north * ORDERS + order;
      let southIndex = (LATITUDES - 1u - north) * ORDERS + order;
      let factors = stockProjectionWeights(north, mode);
      let eastWeight = factors.y;
      let northWeight = factors.z;
      let eastNorth = series[northIndex];
      let eastSouth = parity * series[southIndex];
      let northNorth = series[SERIES_LENGTH + northIndex];
      let northSouth = parity * series[SERIES_LENGTH + southIndex];
      vorticity += northWeight * (eastNorth - eastSouth);
      vorticity += eastWeight * rotateComplex(northNorth + northSouth);
      divergence -= northWeight * (northNorth - northSouth);
      divergence += eastWeight * rotateComplex(eastNorth + eastSouth);
    }
  }
  storeMode(mode, order, vorticity);
  storeMode(MODES + mode, order, divergence);
}

@compute @workgroup_size(${POINTS_PER_RING})
fn stockProjectTendency(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let mode = globalId.x;
  if (mode >= MODES) { return; }
  let order = modeOrder(mode);
  let parity = stockModeParity(mode, order);
  var rate = vec2<f32>(0.0);
  var vorticity = vec2<f32>(0.0);
  for (var latitude = 0u; latitude < LATITUDES / 2u; latitude += 1u) {
    let north = latitude * ORDERS + order;
    let south = (LATITUDES - 1u - latitude) * ORDERS + order;
    let factors = stockProjectionWeights(latitude, mode);
    let scalarPair = series[north] + parity * series[south];
    let eastNorth = series[SERIES_LENGTH + north];
    let eastSouth = parity * series[SERIES_LENGTH + south];
    let meridionalNorth = series[2u * SERIES_LENGTH + north];
    let meridionalSouth = parity * series[2u * SERIES_LENGTH + south];
    let eastContribution = factors.y * rotateComplex(eastNorth + eastSouth);
    let northContribution = factors.z * (meridionalNorth - meridionalSouth);
    if (STOCK_MOMENTUM) {
      rate += factors.w * scalarPair;
      rate -= northContribution;
      rate += eastContribution;
      vorticity += factors.z * (eastNorth - eastSouth);
      vorticity += factors.y * rotateComplex(meridionalNorth + meridionalSouth);
    } else {
      rate += northContribution;
      rate += factors.x * scalarPair;
      rate -= eastContribution;
    }
  }
  storeMode(mode, order, rate);
  if (STOCK_MOMENTUM) { storeMode(MODES + mode, order, vorticity); }
}

@compute @workgroup_size(${POINTS_PER_RING})
fn stockSynthesizeLatitude(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let index = globalId.x;
  if (index >= SERIES_LENGTH) { return; }
  let latitude = index / ORDERS;
  let order = index % ORDERS;
  var coefficient = vec2<f32>(0.0);
  for (var degree = order; degree < ORDERS; degree += 1u) {
    let mode = degree * (degree + 1u) / 2u + order;
    coefficient += tables.basis[latitude * MODES + mode] * loadMode(mode);
  }
  series[index] = coefficient;
}
`
}
