/** Builds a quoted FTS5 prefix conjunction; null selects the caller's LIKE fallback. */
export function buildFtsMatchQuery(search: string): string | null {
  const terms = search
    .trim()
    .split(/\s+/)
    .map((term) =>
      term
        .replace(/["'`]/g, ' ')
        .replace(/[^\p{L}\p{N}_-]/gu, ' ')
        .trim(),
    )
    .filter((term) => term.length > 0)
    .map((term) => `"${term}"*`);

  return terms.length > 0 ? terms.join(' AND ') : null;
}
