import { protectedDecision } from '../../projects/settingFiles'

/** Older catalogs omit the body flag. Keep those records accessible. */
export function hasDesignRecord(doc: { has_content?: boolean; type?: string; status?: string }) {
  return doc.has_content !== false || doc.type === 'decision' ||
    protectedDecision('design-notes', doc.type ?? '', doc.status ?? '')
}
