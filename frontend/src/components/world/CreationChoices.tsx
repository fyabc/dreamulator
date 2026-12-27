import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { isStaticMode } from '../../api/mode'
import earthHeightmap from '../../assets/earth-heightmap.webp'
import earthRelief from '../../assets/earth-relief.webp'
import AtlasIcon from '../AtlasIcon'
import { useWorldImport } from './useWorldImport'
import { WorldImportButton, WorldImportStatus } from './WorldArchiveImport'

export default function CreationChoices() {
  const { t } = useTranslation('worlds')
  const restore = useWorldImport()
  const choices = [
    { start: 'template', title: t('creation.fromScratch'), detail: t('creation.fromScratchHelp'),
      action: t('creation.pickTemplate'), art: <img src={earthRelief} alt="" width="960" height="960" /> },
    { start: 'heightmap', title: t('creation.hasHeightmap'), detail: t('creation.hasHeightmapHelp'),
      action: t('creation.pickHeightmap'), art: <img src={earthHeightmap} alt="" width="1024" height="512" /> },
  ]
  return <>
    <div className="world-choices">
      {choices.map(item => <Link key={item.start} to={'?start=' + item.start} className="world-choice">
        <div className={'world-art ' + (item.start === 'template' ? 'world-space' : 'world-heightmap')}>
          {item.art}
        </div>
        <div className="flex flex-1 flex-col p-5 sm:p-6">
          <h2 className="text-xl font-semibold">{item.title}</h2>
          <p className="mb-5 mt-2 text-sm leading-6 text-space-muted">{item.detail}</p>
          <span className="mt-auto inline-flex items-center gap-2 text-sm font-medium text-neon-cyan">
            {item.action}<AtlasIcon name="arrow" className="size-4" />
          </span>
        </div>
      </Link>)}
    </div>
    {isStaticMode() && <div className="flex flex-wrap items-center gap-3 text-sm text-space-muted">
      <AtlasIcon name="folder" className="size-5" />
      {t('creation.haveBackup')}
      <WorldImportButton restore={restore} />
      <WorldImportStatus restore={restore} />
    </div>}
  </>
}
