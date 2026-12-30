import { useTranslation } from 'react-i18next'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'

interface Props {
  content: string
  filenames: string[]
  onSelect: (filename: string) => void
  personal?: boolean
}

/** Only resolve sibling documents from the active world, subject and branch. */
export function DocumentReader({ content, filenames, onSelect, personal }: Props) {
  const known = new Set(filenames)
  function sibling(href?: string) {
    if (!href) return
    try {
      const name = decodeURIComponent(href.replace(/^\.\//, '').split('#')[0])
      if (known.has(name)) return name
    } catch { /* A malformed link should not interrupt reading. */ }
  }
  return <article className="[&_button.doc-reference]:text-neon-cyan [&_button.doc-reference]:inline [&_button.doc-reference]:p-0 [&_button.doc-reference]:min-h-0 [&_button.doc-reference]:border-0 [&_button.doc-reference]:bg-transparent [&_button.doc-reference]:hover:underline prose prose-invert prose-sm max-w-none
            prose-headings:text-neon-cyan prose-headings:font-semibold
            prose-h1:text-xl prose-h1:neon-glow-subtle prose-h1:mb-4 prose-h1:pb-2 prose-h1:border-b prose-h1:border-space-border
            prose-h2:text-lg prose-h2:text-neon-cyan/90 prose-h2:mt-6 prose-h2:mb-3
            prose-h3:text-base prose-h3:text-amber-300 prose-h3:mt-4 prose-h3:mb-2
            prose-h4:text-sm prose-h4:text-amber-400/80 prose-h4:mt-3 prose-h4:mb-1.5
            prose-p:text-gray-300 prose-p:leading-relaxed prose-p:my-2
            prose-li:text-gray-300 prose-li:leading-relaxed
            prose-strong:text-gray-100
            prose-em:text-gray-400
            prose-a:text-neon-cyan prose-a:no-underline hover:prose-a:underline
            prose-code:text-amber-300 prose-code:bg-space-surface/60 prose-code:px-1 prose-code:py-0.5 prose-code:rounded prose-code:text-xs
            prose-pre:bg-space-surface/80 prose-pre:border prose-pre:border-space-border prose-pre:rounded-lg
            prose-blockquote:border-l-neon-cyan/40 prose-blockquote:text-gray-400 prose-blockquote:italic
            prose-hr:border-space-border
            [&_table]:w-full [&_table]:text-sm [&_table]:border-collapse [&_table]:my-3
            [&_th]:text-left [&_th]:text-amber-300 [&_th]:font-semibold [&_th]:px-3 [&_th]:py-2 [&_th]:border-b [&_th]:border-space-border [&_th]:bg-space-surface/40
            [&_td]:px-3 [&_td]:py-2 [&_td]:border-b [&_td]:border-space-border/40 [&_td]:text-gray-300
            [&_tr:hover_td]:bg-space-surface/20
          ">
    <ReactMarkdown skipHtml remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]}
      components={{
        a: ({ href, children }) => {
          const name = sibling(href)
          if (name) return <button type="button" className="doc-reference" onClick={() => onSelect(name)}>{children}</button>
          if (!href || (personal && !/^https?:\/\//i.test(href))) return <span>{children}</span>
          return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
        },
        code: ({ className, children }) => {
          const name = String(children).replace(/\n$/, '')
          if (!className && known.has(name)) return <button type="button" className="doc-reference font-mono"
            onClick={() => onSelect(name)}>{name}</button>
          return <code className={className}>{children}</code>
        },
        ...(personal ? { img: ({ alt }: { alt?: string }) => <span>{alt}</span> } : {}),
      }}>{content}</ReactMarkdown>
  </article>
}

export function DecisionStatus({ status }: { status?: string }) {
  const { t } = useTranslation('worlds')
  if (!status) return null
  const s = status.trim().toLowerCase()
  let cls = ''
  let label = ''
  if (s.startsWith('certified-current') || s === 'current') {
    cls = 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
    label = t('doc.statusCurrent')
  } else if (s.startsWith('accepted')) {
    cls = 'bg-teal-500/15 text-teal-300 border-teal-500/30'
    label = t('doc.statusAccepted')
  } else if (s.startsWith('proposed')) {
    cls = 'bg-sky-500/15 text-sky-300 border-sky-500/30'
    label = t('doc.statusProposed')
  } else if (s.startsWith('superseded')) {
    cls = 'bg-gray-500/15 text-gray-400 border-gray-500/30'
    label = t('doc.statusSuperseded')
  } else if (s.startsWith('deprecated')) {
    cls = 'bg-gray-500/15 text-gray-400 border-gray-500/30'
    label = t('doc.statusDeprecated')
  } else {
    return null
  }
  return (
    <span
      title={status}
      className={`ml-1.5 inline-block px-1.5 rounded border text-[10px] leading-4 align-middle whitespace-nowrap ${cls}`}
    >
      {label}
    </span>
  )
}
