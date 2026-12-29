import { useTranslation } from 'react-i18next'

export default function BuildCompatibility({ missing }: { missing: string[] }) {
  const { t } = useTranslation('worlds')
  return <div role="alert" className="space-y-1 rounded-lg border border-amber-300/25 bg-amber-300/5 p-3 text-sm leading-relaxed text-amber-100">
    <p>{t(window.isSecureContext ? 'browserBuild.unsupported' : 'browserBuild.insecure')}</p>
    <p className="break-words text-xs text-space-muted">{t('browserBuild.missing', { features: missing.join(', ') })}</p>
  </div>
}
