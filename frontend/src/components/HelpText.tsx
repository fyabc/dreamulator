/**
 * HelpText — text in the help format of the help page: paragraphs separated
 * by blank lines, "- " bullet lists, fenced code blocks, and inline **bold**
 * and `code`. `compact` sets it in the smaller type of a settings card.
 */

const styles = {
  page: {
    paragraph: 'mb-2 text-sm leading-relaxed text-gray-300',
    list: 'my-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-gray-300',
    code: 'rounded bg-space-surface px-1 py-0.5 text-sm text-neon-cyan',
  },
  compact: {
    paragraph: 'text-xs leading-relaxed text-gray-400',
    list: 'list-disc space-y-1 pl-4 text-xs leading-relaxed text-gray-400',
    code: 'rounded bg-space-surface px-1 text-neon-cyan',
  },
} as const

function renderInline(text: string, code: string) {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\n)/g).map((part, index) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return <code key={index} className={code}>{part.slice(1, -1)}</code>
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={index} className="text-gray-200">{part.slice(2, -2)}</strong>
    }
    return part === '\n' ? <br key={index} /> : part
  })
}

export default function HelpText({ text, compact = false }: { text: string; compact?: boolean }) {
  const style = compact ? styles.compact : styles.page
  return (
    <div className={compact ? 'space-y-1.5' : undefined}>
      {text.split('\n\n').map((block, index) => {
        const trimmed = block.trim()
        if (!trimmed) return null
        if (trimmed.startsWith('```')) {
          const lines = trimmed.split('\n')
          return (
            <pre key={index} className="bg-black/30 rounded-lg p-3 my-2 overflow-x-auto">
              <code className="text-xs text-gray-300 font-mono whitespace-pre-wrap">{lines.slice(1, -1).join('\n')}</code>
            </pre>
          )
        }
        if (trimmed.startsWith('- ')) {
          return (
            <ul key={index} className={style.list}>
              {trimmed.split('\n').filter((line) => line.startsWith('- ')).map((item, itemIndex) => (
                <li key={itemIndex}>{renderInline(item.slice(2), style.code)}</li>
              ))}
            </ul>
          )
        }
        return <p key={index} className={style.paragraph}>{renderInline(trimmed, style.code)}</p>
      })}
    </div>
  )
}
