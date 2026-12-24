// Calls to the Claude API (answers) and an embeddings API (vector search).
import type { Llm, LlmReply } from './core/types';

export class ClaudeLlm implements Llm {
  constructor(private key: string, private model = 'claude-sonnet-5-5') {}

  async complete(system: string, user: string): Promise<LlmReply> {
    const body = JSON.stringify({ model: this.model, max_tokens: 800, temperature: 0, system, messages: [{ role: 'user', content: user }] });
    for (let attempt = 1; ; attempt++) {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': this.key, 'anthropic-version': '2023-06-01' },
        body, signal: AbortSignal.timeout(30_000),
      });
      // Busy or rate-limited: wait and try once more
      if ((res.status === 429 || res.status >= 500) && attempt < 2) { await new Promise(r => setTimeout(r, 1500)); continue; }
      const data = await res.json() as { content?: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number }; error?: { message?: string } };
      if (!res.ok) throw new Error(data.error?.message ?? `Claude API returned ${res.status}`);
      return {
        text: (data.content ?? []).filter(c => c.type === 'text').map(c => c.text).join(''),
        inputTokens: data.usage?.input_tokens, outputTokens: data.usage?.output_tokens,
      };
    }
  }
}

export interface Embedder {
  embed(texts: string[], kind: 'document' | 'query'): Promise<number[][]>;
}

/** Voyage AI embeddings (Anthropic's recommended embeddings provider). */
export class VoyageEmbedder implements Embedder {
  constructor(private key: string, private model = 'voyage-3.5') {}

  async embed(texts: string[], kind: 'document' | 'query'): Promise<number[][]> {
    const res = await fetch('https://api.voyageai.com/v1/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.key}` },
      body: JSON.stringify({ input: texts, model: this.model, input_type: kind }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = await res.json() as { data?: { embedding: number[] }[]; detail?: string };
    if (!res.ok || !data.data) throw new Error(data.detail ?? `Embeddings API returned ${res.status}`);
    return data.data.map(d => d.embedding);
  }
}
