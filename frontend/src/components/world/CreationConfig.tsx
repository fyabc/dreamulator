import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { readConfig, writeConfig } from '../../projects/creationConfig'
import type { TemplateInfo } from '../../projects/starterWorld'
import type { StarterInput } from '../../projects/worldCreation'
import { downloadBlob } from '../../utils/downloadBlob'

type Props = {
  draft?: string
  setDraft: (value?: string) => void
  templates: TemplateInfo[]
  current?: StarterInput
  apply: (config: ReturnType<typeof readConfig>) => void
}

export default function CreationConfig({ templates, current, apply, draft, setDraft }: Props) {
  const { t } = useTranslation('worlds')
  const [message, setMessage] = useState('')
  const json = current && writeConfig(current)
  function load(text: string) {
    try {
      apply(readConfig(text, templates))
      setDraft(undefined)
      setMessage('applied')
    } catch (e) {
      const reason = e instanceof Error ? e.message : ''
      setMessage(['template', 'preset', 'grid', 'algorithm', 'parameters'].includes(reason) ? reason : 'invalid')
    }
  }
  return <details className="rounded-xl border border-space-border px-4 py-3 text-sm">
    <summary className="cursor-pointer text-gray-200">{t('config.title')}</summary>
    <p className="mt-3 text-gray-400">{t('config.help')}</p>
    <textarea rows={10} aria-label={t('config.json')} spellCheck={false}
      className="atlas-field my-3 w-full font-mono text-xs" value={draft ?? json ?? ''}
      onChange={event => { setDraft(event.target.value); setMessage('') }} />
    <div className="flex flex-wrap items-center gap-2">
      <label className="atlas-tool-button relative cursor-pointer focus-within:ring-2">
        {t('config.choose')}
        <input type="file" className="sr-only" accept=".json,application/json" onChange={async event => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (!file) return
          try {
            setDraft(await file.text())
            setMessage('ready')
          } catch { setMessage('invalid') }
        }} />
      </label>
      <button type="button" className="atlas-tool-button" disabled={!draft || !templates.length}
        onClick={() => load(draft!)}>{t('config.apply')}</button>
      <button type="button" className="atlas-tool-button" disabled={draft === undefined}
        onClick={() => { setDraft(undefined); setMessage('') }}>{t('config.reset')}</button>
      <button type="button" className="atlas-tool-button" disabled={!json || draft !== undefined}
        onClick={() => downloadBlob(new Blob([json!], { type: 'application/json' }), current!.id + '.creation.json')}>{t('config.save')}</button>
    </div>
    <p role="status" className="mt-2 text-space-muted">{message ? t('config.' + message)
      : draft !== undefined ? t('config.ready') : !json ? t('config.empty') : null}</p>
  </details>
}
