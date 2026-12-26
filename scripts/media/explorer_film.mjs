/** Browser-side offline recorder. Install a dreamulator:film-ready listener
 * before navigation and pass its detail, a frame list and an async sink.
 * The sink owns output paths and encoding; the app never writes to disk. */
export async function recordFlight(rig, shot, save) {
  const { viewer, setPose, ready } = rig
  const { width, height, outputHeight = height, frames, fps = 24, timeoutMs = 30000 } = shot
  const { scene, canvas } = viewer
  if (outputHeight > height || ![width, height, outputHeight].every(n => Number.isSafeInteger(n) && n > 0) || !frames.length || !Number.isFinite(fps) || fps <= 0) {
    throw new Error('Invalid film dimensions, frame rate or empty track')
  }
  Object.assign(viewer.container.style, {
    position: 'fixed', inset: '0', width: width + 'px', height: height + 'px',
  })
  viewer.resolutionScale = 1
  viewer.forceResize()
  const settle = (warmMs) => new Promise((resolve, reject) => {
    const start = performance.now()
    let rendered = 0
    const remove = scene.postRender.addEventListener(() => {
      const state = ready()
      if (++rendered < 2 || performance.now() - start < warmMs
        || state.treesPending || !scene.globe.tilesLoaded || (shot.sky && !state.sky) || (shot.city && !state.city)) return
      remove()
      clearTimeout(timer)
      // Read in postRender before the drawing buffer is discarded.
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Empty frame')), 'image/jpeg', .95)
    })
    const timer = setTimeout(() => {
      remove()
      reject(new Error('Timed out waiting for flight frame'))
    }, timeoutMs)
  })
  for (const [index, pose] of frames.entries()) {
    setPose(pose, index / fps, height / outputHeight)
    const image = await settle(index ? 0 : shot.warmMs ?? 1000)
    if (canvas.width !== width || canvas.height !== height) throw new Error('Film viewport changed')
    await save(index, image, ready())
  }
}
