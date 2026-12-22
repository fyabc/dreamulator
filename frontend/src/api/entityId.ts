/** Entity IDs use slash-delimited namespaces; URLs and filenames use the final segment. */
export function entityUrlKey(id: string): string {
  const slash = id.lastIndexOf('/')
  return slash >= 0 ? id.slice(slash + 1) : id
}
