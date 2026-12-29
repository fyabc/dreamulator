import { Document, isAlias, isMap, isScalar, isSeq, parseDocument, visit } from 'yaml'

export interface SourceField {
  id: string
  label: string
  path: (string | number)[]
  value: number | null
  editable: boolean
  valid: (value: number) => boolean
}

export function sourceText(fields: SourceField[]) {
  const document = new Document()
  for (const field of fields) document.setIn(field.path, field.value)
  return document.toString()
}

export type SourceResult =
  | { error: 'syntax' | 'structure' | 'readonly' | 'range'; field?: string; line?: number }
  | { changes: Record<string, number> }

/** Accept only the displayed numeric leaves. Never turn input keys into write paths. */
export function readSource(text: string, fields: SourceField[]): SourceResult {
  if (!text.trim() || text.length > 8192) return { error: 'syntax' }
  try {
    const doc = parseDocument(text, { version: '1.2', uniqueKeys: true })
    const issue = doc.errors[0] ?? doc.warnings[0]
    if (issue) return { error: 'syntax', line: issue.linePos?.[0].line }
    let invalid = false
    let leaves = 0
    visit(doc, (key, node, path) => {
      if (path.length > 16 || isAlias(node) || ((isScalar(node) || isMap(node) || isSeq(node)) && (node.tag || node.anchor)) ||
          ((isMap(node) || isSeq(node)) && !node.items.length)) {
        invalid = true
        return visit.BREAK
      }
      if (key === 'key' && !isScalar(node)) invalid = true
      if (isScalar(node)) {
        if (key === 'key') {
          if (typeof node.value !== 'string') invalid = true
        } else leaves++
      }
    })
    if (invalid || leaves !== fields.length) return { error: 'structure' }
    const changes: Record<string, number> = {}
    for (const field of fields) {
      const value = doc.getIn(field.path)
      if (value === undefined) return { error: 'structure' }
      if (value === field.value) continue
      if (!field.editable) return { error: 'readonly', field: field.label }
      if (typeof value !== 'number' || !Number.isFinite(value) || !field.valid(value)) {
        return { error: 'range', field: field.label }
      }
      changes[field.id] = value
    }
    return { changes }
  } catch {
    return { error: 'syntax' }
  }
}
