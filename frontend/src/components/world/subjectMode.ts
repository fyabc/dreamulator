/** Explicit article links win over the visitor's last choice. */
export function subjectMode(files: string[], article: string | null, preferDocs: boolean, hasResults: boolean) {
  return files.length > 0 && (!hasResults || preferDocs || (article != null && files.includes(article)))
}
