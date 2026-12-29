import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { readSource, sourceText } from './parameterYaml'
import type { SourceProps } from './ParameterSource'

export default function ParameterSourceDialog({ group, source, fields, revision, locked, impact, apply, close }:
  SourceProps & { close: () => void }) {
  const { t } = useTranslation('worlds')
  const heading = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const [initial] = useState(() => ({ text: sourceText(fields), revision, source, group }))
  const [text, setText] = useState(initial.text)
  const editable = fields.some(field => field.editable)
  const stale = revision !== initial.revision || source !== initial.source || group !== initial.group ||
    sourceText(fields) !== initial.text
  const result = useMemo(() => readSource(text, fields), [text, fields])
  const changes = 'changes' in result ? result.changes : {}
  const diff = fields.filter(field => changes[field.id] !== undefined)
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  return <dialog ref={dialog} aria-labelledby={heading} onCancel={close} onKeyDown={event => event.stopPropagation()}
    className="m-auto max-h-[90dvh] w-[min(94vw,42rem)] overflow-auto rounded-xl border border-space-border bg-space-panel p-4 text-sm text-gray-100 shadow-2xl backdrop:bg-black/60 sm:p-6">
    <h2 id={heading} className="text-base font-semibold">{group} · {t(editable ? 'parameters.yaml.edit' : 'parameters.yaml.view')}</h2>
    <code className="mt-1 block break-all text-xs text-neon-cyan">{source}</code>
    <p className="my-3 leading-relaxed text-gray-300">{t(editable ? 'parameters.yaml.hint' : 'parameters.yaml.readonlyHint')}</p>
    <textarea value={text} onChange={event => setText(event.target.value)} aria-label={t('parameters.yaml.input')}
      readOnly={!editable || locked || stale} spellCheck={false} autoCapitalize="off" autoCorrect="off"
      aria-invalid={'error' in result} rows={Math.max(5, initial.text.split('\n').length + 1)}
      className="block w-full resize-y rounded-lg border border-space-border bg-black/30 p-3 font-mono text-sm leading-6 text-gray-100 focus:border-neon-cyan focus:outline-none" />
    <div className="mt-3 space-y-1" aria-live="polite">
      {stale ? <p role="alert" className="text-amber-200">{t('parameters.conflict')}</p>
        : locked && editable ? <p role="alert" className="text-amber-200">{t('parameters.yaml.locked')}</p>
        : 'error' in result ? <p role="alert" className="text-amber-200">
          {result.line && t('parameters.yaml.line', { line: result.line })}{t(`parameters.yaml.${result.error}`, { field: result.field })}
        </p> : diff.map(field => <div key={field.id} className="flex flex-wrap justify-between gap-2">
          <span>{field.label}</span><span className="break-all font-mono text-amber-100"><del className="text-gray-400">{field.value ?? '—'}</del> → {changes[field.id]}</span>
        </div>)}
      {!!diff.length && <p className="pt-1 text-xs leading-relaxed text-gray-300">{impact}</p>}
    </div>
    <footer className="mt-4 flex flex-wrap items-center gap-2">
      {editable && <button type="button" className="atlas-tool-button px-3" disabled={initial.text === text}
        onClick={() => setText(initial.text)}>{t('parameters.yaml.reset')}</button>}
      <button type="button" className="atlas-tool-button ml-auto px-3" onClick={close}>{t('parameters.yaml.close')}</button>
      {editable && <button type="button" className="atlas-primary px-3" disabled={!diff.length || locked || stale}
        onClick={() => { apply(changes); close() }}>{t('parameters.yaml.apply')}</button>}
    </footer>
  </dialog>
}
