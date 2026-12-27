/**
 * ComputeBackendSelect — the "where does this run" box of a compute job: a
 * switch between automatic choice and each backend, and one status line per
 * backend naming the device or the reason it cannot run.
 *
 * With a single backend, or without a selection, the switch is omitted and the
 * box only lists the backends.
 */

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ComputeSelection } from '../../compute/computeBackend'

export interface ComputeBackendView<Id extends string> {
  id: Id
  /** Short name on the switch and at the start of the status line. */
  label: string
  /** Hover help on the switch: what running here means. */
  hint: string
  /** Device or reason shown after the label. */
  status: ReactNode
  /** Short trailing note, such as where an environment was found. */
  note?: string | null
  /** Hover help on the status line. */
  statusHint?: string
  pending?: boolean
  unavailable?: boolean
  /** Accent colour of the backend on its switch and its status dot. */
  tone: 'cyan' | 'emerald'
}

const ITEM = 'min-h-7 rounded px-1.5 py-1 text-[11px] disabled:opacity-45 disabled:cursor-not-allowed aria-pressed:bg-space-surface aria-pressed:font-semibold aria-pressed:ring-1 aria-pressed:ring-inset'
const text = { cyan: 'text-neon-cyan', emerald: 'text-emerald-300' } as const
const idleText = { cyan: 'text-neon-cyan/70', emerald: 'text-emerald-300/70' } as const
const ring = { cyan: 'aria-pressed:ring-neon-cyan/40', emerald: 'aria-pressed:ring-emerald-400/40' } as const
const dot = { cyan: 'bg-neon-cyan', emerald: 'bg-emerald-400' } as const

/**
 * One row per backend in two aligned columns: the backend's name, then the
 * device it would use or the reason it cannot run. The name never wraps, and a
 * long device name wraps inside its own column.
 */
export function ComputeDeviceList<Id extends string>({ backends, active }: {
  backends: readonly ComputeBackendView<Id>[]
  /** The backend that runs the job. */
  active?: Id | null
}) {
  return (
    <ul className="mt-1 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-1.5 gap-y-0.5">
      {backends.map((backend) => {
        const running = active === backend.id
        const state = running ? 'text-gray-200' : backend.unavailable ? 'text-gray-500' : 'text-gray-400'
        return (
          <li
            key={backend.id}
            className="contents"
            data-compute-backend={backend.id}
            data-state={backend.pending ? 'pending' : backend.unavailable ? 'unavailable' : 'ready'}
            data-active={running || undefined}
          >
            <span className={`flex items-start gap-1.5 ${state}`}>
              <span
                aria-hidden="true"
                className={`mt-[5px] size-1.5 shrink-0 rounded-full ${running ? dot[backend.tone] : 'border border-gray-600'}`}
              />
              <span className={`whitespace-nowrap ${running ? text[backend.tone] : undefined}`}>{backend.label}</span>
            </span>
            <span className={`min-w-0 break-words ${state}`} title={backend.statusHint}>
              {backend.status}
              {backend.note && <span className="block text-gray-500">{backend.note}</span>}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

export default function ComputeBackendSelect<Id extends string>({ title, backends, selection, active, onSelect, action, children }: {
  title: string
  backends: readonly ComputeBackendView<Id>[]
  /** Omit to hide the switch and list the backends only. */
  selection?: ComputeSelection<Id>
  /** The backend that runs the job. */
  active?: Id | null
  onSelect?: (id: ComputeSelection<Id>) => void
  /** Control at the end of the header, such as a help button. */
  action?: ReactNode
  /** Extra text under the status lines. */
  children?: ReactNode
}) {
  const { t } = useTranslation('common', { keyPrefix: 'computeBackend' })
  const switchable = selection !== undefined && backends.length > 1
  return (
    <section aria-label={title} className="rounded border border-space-border bg-space-surface p-2 text-xs text-gray-400">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-gray-200">{title}</p>
        <div className="flex items-center gap-1.5">
          {action}
          {switchable && (
            <div role="group" aria-label={t('choose')} className="flex rounded border border-space-border bg-space-bg p-0.5">
              <button
                type="button"
                aria-pressed={selection === 'auto'}
                title={t('autoHint')}
                onClick={() => onSelect?.('auto')}
                className={`${ITEM} text-gray-400 hover:text-gray-100 aria-pressed:text-gray-100 aria-pressed:ring-gray-500/50`}
              >
                {t('auto')}
              </button>
              {backends.map((backend) => (
                <button
                  key={backend.id}
                  type="button"
                  aria-pressed={selection === backend.id}
                  title={backend.hint}
                  disabled={backend.unavailable}
                  onClick={() => onSelect?.(backend.id)}
                  className={`${ITEM} ${idleText[backend.tone]} ${ring[backend.tone]} hover:text-gray-100`}
                >
                  {backend.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      <ComputeDeviceList backends={backends} active={active} />
      {children}
    </section>
  )
}
