const ASCII_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "not", "but", "use", "only", "all", "can", "will", "has", "have", "into",
  "your", "you", "our", "its", "may", "must", "should", "when", "then", "also",
]);

/**
 * Extracts normalized search tokens from mixed ASCII/code and CJK text without
 * external tokenizers (Round 007 finding: SQLite FTS5 unicode61 treats contiguous
 * Chinese clauses as single giant tokens, missing 2-4 char domain terms).
 */
export function extractSearchTokens(text: string): string[] {
  const tokens: string[] = [];

  // 1. ASCII words & code identifiers (split composite identifiers into parts too).
  const asciiMatches = text.match(/[A-Za-z0-9][A-Za-z0-9_./:-]*/g) ?? [];
  for (const raw of asciiMatches) {
    const parts = raw.toLowerCase().split(/[_./:-]+/).filter((p) => p.length >= 2);
    for (const part of parts) {
      if (ASCII_STOPWORDS.has(part)) continue;
      if (/^\d+$/.test(part) && part.length < 3) continue;
      tokens.push(part);
    }
  }

  // 2. CJK runs -> overlapping 2-character bigrams (handles Chinese terms cleanly in FTS5).
  const cjkMatches = text.match(/\p{Script=Han}+/gu) ?? [];
  for (const run of cjkMatches) {
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i++) {
      tokens.push(run.slice(i, i + 2));
    }
  }

  return tokens;
}

/** Expands content into FTS5-indexable text containing both original words and CJK bigrams. */
export function indexableFtsText(text: string): string {
  const tokens = extractSearchTokens(text);
  if (tokens.length === 0) return text;
  // Keep deduplicated tokens alongside original text to avoid inflating BM25 doc length excessively.
  const unique = [...new Set(tokens)];
  return `${text} ${unique.join(" ")}`;
}

/**
 * Builds a safe, bounded FTS5 MATCH expression for mixed English/code/CJK queries.
 * Punctuation and FTS5 operators are neutralized by quoting each token.
 */
export function buildSafeFtsQuery(raw: string, maxTerms = 48): string | undefined {
  const tokens = extractSearchTokens(raw);
  if (tokens.length === 0) return undefined;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const safe = token.replace(/["*^():]/g, "").trim();
    if (!safe || seen.has(safe)) continue;
    seen.add(safe);
    unique.push(safe);
    if (unique.length >= maxTerms) break;
  }
  if (unique.length === 0) return undefined;
  return unique.map((t) => `"${t}"`).join(" OR ");
}
