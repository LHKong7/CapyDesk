/**
 * Full-text search over memory entries and session summaries
 * (docs/multi-session-memory-design.md, "搜索"): a small BM25 index in plain
 * TypeScript, no outside dependency. Chinese, Japanese and Korean text is
 * cut into overlapping pairs of characters (and single characters for a lone
 * one); other text into lowercase words. The collections are small (at most
 * a few thousand documents), kept in memory and updated one document at a time.
 */

const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const WORD = /[\p{L}\p{N}_]/u;

/** The terms of a text, in order (repeats kept). */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const lower = text.toLowerCase();
  let word = "";
  let run: string[] = [];
  const flushWord = () => {
    if (word) tokens.push(word);
    word = "";
  };
  const flushRun = () => {
    if (run.length === 1) tokens.push(run[0]);
    for (let i = 0; i + 1 < run.length; i++) tokens.push(run[i] + run[i + 1]);
    run = [];
  };
  for (const char of lower) {
    if (CJK.test(char)) {
      flushWord();
      run.push(char);
    } else if (WORD.test(char)) {
      flushRun();
      word += char;
    } else {
      flushWord();
      flushRun();
    }
  }
  flushWord();
  flushRun();
  return tokens;
}

/** How alike two texts are, 0–1: the Dice coefficient of their sets of terms. */
export function similarity(a: string, b: string): number {
  const left = new Set(tokenize(a));
  const right = new Set(tokenize(b));
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  return (2 * shared) / (left.size + right.size);
}

interface Doc {
  terms: Map<string, number>;
  length: number;
}

export interface SearchHit {
  id: string;
  score: number;
}

const K1 = 1.2;
const B = 0.75;

export class Bm25Index {
  private readonly docs = new Map<string, Doc>();
  /** How many documents hold each term. */
  private readonly df = new Map<string, number>();
  private totalLength = 0;

  get size(): number {
    return this.docs.size;
  }

  has(id: string): boolean {
    return this.docs.has(id);
  }

  ids(): string[] {
    return [...this.docs.keys()];
  }

  /** Add or replace a document. */
  set(id: string, text: string) {
    this.delete(id);
    const terms = new Map<string, number>();
    const tokens = tokenize(text);
    for (const token of tokens) terms.set(token, (terms.get(token) ?? 0) + 1);
    for (const term of terms.keys()) this.df.set(term, (this.df.get(term) ?? 0) + 1);
    this.docs.set(id, { terms, length: tokens.length });
    this.totalLength += tokens.length;
  }

  delete(id: string) {
    const doc = this.docs.get(id);
    if (!doc) return;
    for (const term of doc.terms.keys()) {
      const count = (this.df.get(term) ?? 1) - 1;
      if (count > 0) this.df.set(term, count);
      else this.df.delete(term);
    }
    this.totalLength -= doc.length;
    this.docs.delete(id);
  }

  /** Documents matching any term of the query, best first. */
  search(query: string, { limit = 10, filter }: { limit?: number; filter?: (id: string) => boolean } = {}): SearchHit[] {
    const terms = [...new Set(tokenize(query))];
    if (!terms.length || !this.docs.size) return [];
    const total = this.docs.size;
    const average = this.totalLength / total || 1;
    const hits: SearchHit[] = [];
    for (const [id, doc] of this.docs) {
      if (filter && !filter(id)) continue;
      let score = 0;
      for (const term of terms) {
        const frequency = doc.terms.get(term);
        if (!frequency) continue;
        const df = this.df.get(term) ?? 0;
        const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
        score += idf * ((frequency * (K1 + 1)) / (frequency + K1 * (1 - B + (B * doc.length) / average)));
      }
      if (score > 0) hits.push({ id, score });
    }
    return hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
  }
}
