async (world) => {
  const { getProject } = await import('/src/projects/projectStore.ts')
  const { staticApi } = await import('/src/api/staticClient.ts')
  const { worldDataFiles } = await import('/src/projects/worldDataArchive.ts')
  const { openProjectRaster } = await import('/src/projects/elevationProject.ts')
  const project = await getProject(world)
  const plan = await staticApi.getBuildPlan(world)
  for (const planet of Object.keys(project.build.maps)) {
    await staticApi.getMapMeta(world, planet, null)
    await staticApi.getElevationBlob(world, planet, null)
  }
  const trials = await staticApi.listSavedClimateTrials(world)
  for (const trial of trials) {
    await staticApi.getSavedClimateTrial(world, trial.planet, trial.branch, trial.id)
  }
  for (const layer of project.layers) await openProjectRaster(layer)
  const files = await worldDataFiles(project)
  const { entries } = JSON.parse(await files.get('checksums.json').text())
  const receipts = entries.filter(e => /^build\/layers\/[^/]+\/derived\/build-origin\.json$/.test(e.path))
    .map(e => e.path.split('/')[2]).sort()
  return {
    world, policy: { ...plan.build_origin, receipts },
    trials: trials.map(t => t.id).sort(),
    notes: Object.keys(project.documents ?? {}).sort(),
    results: project.layers.filter(x => x.kind === 'elevation-result').map(x => x.id).sort(),
    header: JSON.parse(await files.get('world-data.json').text()), entries,
  }
}
