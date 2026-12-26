import { Cartesian3, Matrix4, type Viewer } from 'cesium'

/** Offline dolly track. Positions are planet-fixed metres. The last two
 * vectors describe the camera frame without the singularity of Euler angles
 * at nadir. The last component is the vertical field of view in degrees. */
export function filmFrame(values: readonly number[], aspect: number) {
  const [x, y, z, dx, dy, dz, ux, uy, uz, vertical] = values
  if (values.length !== 10 || !values.every(Number.isFinite) || vertical <= 0 || vertical >= 180
    || Math.hypot(x, y, z) === 0 || !(aspect > 0)) throw new Error('Invalid flight frame')
  const direction = new Cartesian3(dx, dy, dz)
  const up = new Cartesian3(ux, uy, uz)
  const right = Cartesian3.cross(direction, up, new Cartesian3())
  if (Cartesian3.magnitude(right) < 1e-8) throw new Error('Degenerate flight basis')
  Cartesian3.normalize(direction, direction)
  Cartesian3.normalize(right, right)
  Cartesian3.cross(right, direction, up)
  const slope = Math.tan(vertical * Math.PI / 360)
  const fov = 2 * Math.atan(slope * Math.max(1, aspect))
  return { position: new Cartesian3(x, y, z), direction, up, right, fov, slope }
}

/** Keep the full globe sampled at least once per 1/1600 of its diameter.
 * Once normal terrain refinement is finer, retain the interactive budget. */
export function filmError(radiusM: number, distanceM: number, pixelM: number, normal: number) {
  // A wide ground lens must not force refinement out to the horizon.
  const orbital = Math.min(1, Math.max(0, distanceM / radiusM - 1))
  return normal + orbital * (Math.min(normal, radiusM / 800 / pixelM) - normal)
}

export function createFilmCamera(viewer: Viewer) {
  const { camera, scene } = viewer
  const globe = scene.globe
  const normal = globe.maximumScreenSpaceError
  const samples = scene.msaaSamples
  const frustum = camera.frustum
  if (!('fov' in frustum)) throw new Error('Flight requires a perspective camera')
  camera.lookAtTransform(Matrix4.IDENTITY)
  scene.screenSpaceCameraController.enableInputs = false
  scene.screenSpaceCameraController.enableCollisionDetection = false
  scene.screenSpaceCameraController.maximumZoomDistance = Number.POSITIVE_INFINITY
  return (values: readonly number[]) => {
    const pose = filmFrame(values, viewer.canvas.width / viewer.canvas.height)
    frustum.fov = pose.fov
    Cartesian3.clone(pose.position, camera.position)
    Cartesian3.clone(pose.direction, camera.direction)
    Cartesian3.clone(pose.right, camera.right)
    Cartesian3.clone(pose.up, camera.up)
    const distance = Cartesian3.magnitude(pose.position)
    // A resolved MSAA depth at a terrain edge can describe a different
    // surface than the colour sample. Cloud occlusion needs one ray per
    // pixel on the distant globe. Film at a higher resolution for AA.
    const targetSamples = distance >= 2 * globe.ellipsoid.maximumRadius ? 1 : samples
    if (scene.msaaSamples !== targetSamples) scene.msaaSamples = targetSamples
    const pixelM = 2 * distance * pose.slope / viewer.canvas.height
    globe.maximumScreenSpaceError = filmError(globe.ellipsoid.maximumRadius, distance, pixelM, normal)
  }
}
