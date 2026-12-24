// In-memory keyword search (BM25). Used by the browser demo, which has no database.
// The full app searches in PostgreSQL instead (src/db.ts).
import type { Policy } from './policies';
import { coverage, queryGroups, stem, words, STOPWORDS } from './text';
import type { Hit, Searcher } from './types';

interface Doc { hit: Omit<Hit, 'score' | 'coverage'>; terms: Map<string, number>; len: number; stems: Set<string> }

export class MemoryStore implements Searcher {
  private docs: Doc[] = [];
  private df = new Map<string, number>();
  private avgLen = 1;

  constructor(policies: Policy[] = []) { policies.forEach(p => this.add(p)); }

  add(p: Policy): void {
    this.docs = this.docs.filter(d => d.hit.code !== p.code);
    for (const s of p.sections) {
      // Title and heading count twice, like the weights in the Postgres search
      const tokens = [...words(`${p.title} ${s.heading}`), ...words(`${p.title} ${s.heading}`), ...words(s.body)]
        .filter(w => !STOPWORDS.has(w)).map(stem);
      const terms = new Map<string, number>();
      tokens.forEach(t => terms.set(t, (terms.get(t) ?? 0) + 1));
      this.docs.push({ hit: { ref: s.ref, code: p.code, title: p.title, heading: s.heading, body: s.body }, terms, len: tokens.length, stems: new Set(tokens) });
    }
    this.df.clear();
    for (const d of this.docs) for (const t of d.terms.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    this.avgLen = this.docs.reduce((a, d) => a + d.len, 0) / Math.max(1, this.docs.length);
  }

  get size(): number { return this.docs.length; }

  async search(question: string, k: number): Promise<Hit[]> {
    const groups = queryGroups(question).map(g => g.map(stem));
    const qTerms = [...new Set(groups.flat())];
    const N = this.docs.length, k1 = 1.2, b = 0.75;
    return this.docs
      .map(d => {
        let score = 0;
        for (const t of qTerms) {
          const f = d.terms.get(t); if (!f) continue;
          const idf = Math.log(1 + (N - (this.df.get(t) ?? 0) + 0.5) / ((this.df.get(t) ?? 0) + 0.5));
          score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.len / this.avgLen));
        }
        return { ...d.hit, score, coverage: coverage(groups, d.stems) };
      })
      .filter(h => h.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }
}
