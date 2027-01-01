import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../components/AtlasIcon'
import VersionStamp from '../components/VersionStamp'

const base = import.meta.env.BASE_URL + 'notices/'
const repo = 'https://github.com/fyabc/dreamulator'
const documents = [
  ['copyright', 'Project.txt'],
  ['components', 'SOURCES.txt'],
  ['thirdParty', 'THIRD-PARTY.txt'],
  ['data', 'DATA.txt'],
] as const

export default function LicensePage() {
  const { t } = useTranslation('common')
  const digest = __SOURCE_SHA256__
  return (
    <div className="h-full overflow-y-auto">
      <article className="mx-auto max-w-4xl px-5 py-7 text-sm leading-relaxed text-gray-300 sm:px-10 sm:py-12">
        <div className="flex flex-wrap items-center justify-between gap-2 text-space-muted">
          <Link className="atlas-text-action inline-flex items-center gap-2" to="/">
            <AtlasIcon name="arrow" className="size-4 rotate-180" />{t('license.home')}
          </Link>
          <VersionStamp label="Dreamulator" />
        </div>
        <h1 className="atlas-page-title mb-6 mt-5">{t('license.title')}</h1>
        <section className="space-y-3 rounded-xl border border-space-border bg-space-panel p-5 sm:p-6">
          <h2 className="flex flex-wrap items-center gap-3 text-lg font-semibold text-white">
            {t('license.software')}
            <span className="rounded border border-neon-cyan/30 px-2 py-0.5 font-mono text-xs text-neon-cyan">GPL-3.0-only</span>
          </h2>
          <p>© 2026–2027 Yang Fan &amp; Dreamulator contributors</p>
          <p>{t('license.terms')}</p>
          <p>{t('license.creations')}</p>
          <a href={digest ? base + 'LICENSE.txt' : 'https://www.gnu.org/licenses/gpl-3.0.html'}
            className="atlas-text-action inline-flex items-center gap-2" target="_blank" rel="noopener noreferrer">
            {t('license.full')} <AtlasIcon name="arrow" className="size-4 -rotate-45" />
          </a>
        </section>
        <section className="my-7 space-y-3">
          <h2 className="text-lg font-semibold text-white">{t('license.source')}</h2>
          {digest ? <>
            <p>{t('license.description')}</p>
            <a className="atlas-primary inline-flex items-center gap-2" href={base + 'dreamulator-' + digest + '.zip'} download>
              <AtlasIcon name="download" /> {t('license.download')}
            </a>
            <p className="text-xs leading-relaxed text-space-muted">
              SHA-256 {t('license.checksum')} <code className="break-all select-all">{digest}</code>
            </p>
          </> : <p>{t('license.dev')}</p>}
        </section>
        <h2 className="border-b border-space-border pb-2 text-lg font-semibold text-white">{t('license.credits')}</h2>
        <div className="grid gap-x-8 sm:grid-cols-2">
          {digest && documents.map(([key, file]) => (
            <a key={file} href={base + file} target="_blank" rel="noopener noreferrer"
              className="flex items-center justify-between gap-2 border-b border-space-border py-3 hover:text-neon-cyan">
              {t(`license.${key}`)} <AtlasIcon name="arrow" className="size-4 -rotate-45" />
            </a>
          ))}
        </div>
        <a href={repo} className="atlas-text-action mt-6 inline-flex items-center gap-2" target="_blank" rel="noopener noreferrer">
          {t('license.repository')} · GitHub <AtlasIcon name="arrow" className="size-4 -rotate-45" />
        </a>
      </article>
    </div>
  )
}
