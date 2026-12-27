import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { api } from '../../api/client'
import type { ImportedState } from '../../api/elevationImport'
import { worldOverviewPath } from '../../projects/projectStore'
import ImportElevationButton from '../map/ImportElevationButton'

const geologicalOwners = new Set(['physics', 'chemistry', 'astronomy', 'geological'])

export default function WorldHeightmapImport({ world, branch, planets }: {
  world: string; branch: string | null; planets: string[]
}) {
  const { t } = useTranslation('worlds')
  const navigate = useNavigate()
  const client = useQueryClient()
  const [selected, setSelected] = useState('')
  const branches = useQuery({ queryKey: ['branches', world], queryFn: () => api.listBranches(world), enabled: !!branch })
  const planet = planets.includes(selected) ? selected : planets[0]
  const fork = branches.data?.find(item => item.name === branch)?.fork_layer
  if (!planet || (branch && (!fork || !geologicalOwners.has(fork)))) return null

  return <>
    {planets.length > 1 && <select aria-label={t('temperatureTrial.planet')} className="atlas-tool-button text-sm"
      value={planet} onChange={event => setSelected(event.target.value)}>
      {planets.map(id => <option key={id} value={id}>{id}</option>)}
    </select>}
    <ImportElevationButton worldName={world} planetId={planet} branch={branch}
      label={t('creation.starter.importHeightmap')} onImported={result => {
        for (const key of ['mapPlanets', 'mapMeta', 'elevationBlob', 'buildPlan', 'buildGrid', 'world']) {
          void client.invalidateQueries({ queryKey: [key, world] })
        }
        const query = branch ? '?' + new URLSearchParams({ branch }) : ''
        const state: ImportedState = { imported: { world, result } }
        navigate(`${worldOverviewPath(world)}/map/${encodeURIComponent(planet)}${query}`, { state })
      }} />
  </>
}
