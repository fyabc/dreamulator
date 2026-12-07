export function readT21Surface(files, points) {
  if (!files) return { landFraction: new Float64Array(points), geopotential: new Float64Array(points) }
  function read(code) {
    const tokens = files[`N032_surf_${code.padStart(4, '0')}.sra`].trim().split(/\s+/).map(Number)
    if (tokens.length !== points + 8 || tokens[0] !== Number(code) || tokens[4] !== 64 || tokens[5] !== 32
      || !tokens.every(Number.isFinite)) throw new Error(`Invalid T21 surface field ${code}`)
    return Float64Array.from(tokens.slice(8))
  }
  const landFraction = read('172').map(value => Number(value > 0.5))
  const geopotential = read('129')
  if (!landFraction.some(Boolean) || landFraction.every(Boolean) || !geopotential.some(Boolean)) {
    throw new Error('A mixed T21 fixture needs ocean, land and nonzero geopotential')
  }
  return { landFraction, geopotential }
}

export function diagnoseSolarZenith({ grid, step, values, radiationStep, dawnDeg, fixed }) {
  const [sinDeclination, cosDeclination, baseHourAngle] = radiationStep
  const dawn = Math.sin(dawnDeg * Math.PI / 180)
  const tolerance = 2e-6
  let maxErrorOutsideDawn = 0
  let maxAbsoluteError = 0
  let errorSquares = 0
  let dawnAmbiguousPoints = 0
  let pointsOutsideTolerance = 0
  for (let index = 0; index < grid.points; index++) {
    const sinLatitude = grid.latitudeSines[Math.floor(index / grid.longitudes)]
    const longitude = (index % grid.longitudes) * (2 * Math.PI / grid.longitudes)
    const hourAngle = baseHourAngle + longitude - (fixed ? 0 : Math.PI)
    const cosine = sinDeclination * sinLatitude
      + cosDeclination * Math.sqrt(1 - sinLatitude ** 2) * Math.cos(hourAngle)
    const error = Math.abs(values[index] - (cosine > dawn ? cosine : 0))
    maxAbsoluteError = Math.max(error, maxAbsoluteError)
    errorSquares += error ** 2
    if (Math.abs(cosine - dawn) <= tolerance) {
      dawnAmbiguousPoints++
    } else {
      maxErrorOutsideDawn = Math.max(error, maxErrorOutsideDawn)
      if (error > tolerance) pointsOutsideTolerance++
    }
  }
  return { step, tolerance, maxAbsoluteError, rmse: Math.sqrt(errorSquares / grid.points),
    maxErrorOutsideDawn, pointsOutsideTolerance, dawnAmbiguousPoints }
}

export function diagnoseEpsMonth({ grid, boundary, field, integrated, dsigma, gravity, dryCp,
  oceanHeatCapacity, seconds, includeFields }) {
  const first = integrated.snapshots[0]
  const next = integrated.snapshots.at(-1)
  const monthFields = Object.fromEntries(['airTemperature', 'surfaceTemperature', 'windU', 'windV', 'precipitation',
    'evaporation', 'surfacePressure', 'toaNetRadiation', 'surfaceNetHeat', 'seaIce'].map(name => [name, field(integrated.month, name)]))
  const { landFraction, geopotential } = boundary
  const landPoints = landFraction.reduce((sum, land) => sum + land, 0)
  function mean(values, mask = () => true) {
    let sum = 0
    let area = 0
    for (let index = 0; index < grid.points; index++) {
      if (!mask(index)) continue
      const weight = grid.latitudeWeights[Math.floor(index / grid.longitudes)]
      sum += values[index] * weight
      area += weight
    }
    return area ? sum / area : null
  }
  const bySurface = values => ({ global: mean(values), land: mean(values, index => landFraction[index] === 1),
    ocean: mean(values, index => landFraction[index] === 0) })
  const precipitation = Float64Array.from(monthFields.precipitation, value => value * seconds * 1000)
  const evaporation = Float64Array.from(monthFields.evaporation, value => value * seconds * 1000)
  const firstVapor = field(first, 'waterVapor')
  const vaporChange = Float64Array.from(field(next, 'waterVapor'), (value, index) => value - firstVapor[index])
  const vaporResidual = vaporChange.map((value, index) => value - evaporation[index] + precipitation[index])
  const columnSensible = snapshot => {
    const temperatures = Array.from(dsigma, (_weight, index) => field(snapshot, `layerTemperature${index + 1}`))
    return Float64Array.from(field(snapshot, 'surfacePressure'), (pressure, index) =>
      dsigma.reduce((total, weight, level) => total + weight * temperatures[level][index], 0) * pressure * dryCp / gravity)
  }
  const firstSensible = columnSensible(first)
  const sensibleChange = columnSensible(next).map((value, index) => (value - firstSensible[index]) / seconds)
  const atmosphericFlux = Float64Array.from(monthFields.toaNetRadiation, (value, index) => value - monthFields.surfaceNetHeat[index])
  const oceanStorage = Float64Array.from(landFraction, (land, index) => {
    if (land) return 0
    const depthIndex = grid.points + index
    const depth = next.ocean[depthIndex]
    if (!(depth > 0) || first.ocean[depthIndex] !== depth) throw new Error('Expected a positive fixed slab depth')
    return oceanHeatCapacity * depth * (next.ocean[index] - first.ocean[index]) / seconds
  })
  return {
    boundary: { landPoints, oceanPoints: grid.points - landPoints, weightedLandFraction: mean(landFraction),
      highestElevationM: Math.max(...geopotential) / gravity },
    monthly: { temperatureK: bySurface(monthFields.airTemperature), precipitationKgM2: bySurface(precipitation),
      evaporationKgM2: bySurface(evaporation), globalVaporStorageChangeKgM2: mean(vaporChange),
      globalVaporResidualKgM2: mean(vaporResidual), toaNetWm2: bySurface(monthFields.toaNetRadiation),
      surfaceNetWm2: bySurface(monthFields.surfaceNetHeat), atmosphericNetFluxWm2: mean(atmosphericFlux),
      atmosphericDrySensibleStorageWm2: bySurface(sensibleChange), oceanMixedLayerStorageWm2: {
        global: mean(oceanStorage), ocean: mean(oceanStorage, index => landFraction[index] === 0),
      } },
    ...(includeFields ? { fields: { latitudesDeg: Array.from(grid.latitudesDeg),
      landFraction: Array.from(landFraction), monthly: Object.fromEntries(Object.entries(monthFields)
        .map(([name, values]) => [name, Array.from(values)])), vaporStorageChange: Array.from(vaporChange),
      atmosphericDrySensibleStorageWm2: Array.from(sensibleChange), oceanMixedLayerStorageWm2: Array.from(oceanStorage) } } : {}),
  }
}
