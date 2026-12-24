// Sets everything up from the .env settings: database, search, AI.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openDb, migrate, PgStore, type Db } from './db';
import { Auth } from './auth';
import { ClaudeLlm, VoyageEmbedder } from './claude';
import { parsePolicy } from './core/policies';
import type { Llm } from './core/types';

try { process.loadEnvFile(); } catch { /* no .env file: use the defaults */ }

export const config = {
  org: process.env.ORG_NAME || 'Larchmere House',
  port: Number(process.env.PORT || 3000),
  anthropicKey: process.env.ANTHROPIC_API_KEY || '',
  model: process.env.CLAUDE_MODEL || 'claude-sonnet-5-5',
  voyageKey: process.env.VOYAGE_API_KEY || '',
  embedModel: process.env.EMBED_MODEL || 'voyage-3.5',
  embedDim: Number(process.env.EMBED_DIM || 1024),
  databaseUrl: process.env.DATABASE_URL || databaseUrlFromParts(),
  databaseSsl: (process.env.DATABASE_SSL === 'require' ? 'require' : '') as 'require' | '',
  databaseSslCa: process.env.DATABASE_SSL_CA || '',
  // Prices per million tokens, for the cost estimate on the Data page. Check your model's current prices.
  priceIn: Number(process.env.PRICE_IN_PER_MTOK || 3),
  priceOut: Number(process.env.PRICE_OUT_PER_MTOK || 15),
  secureCookies: process.env.COOKIE_SECURE === 'true',
  adminEmail: process.env.ADMIN_EMAIL || '',
  adminPassword: process.env.ADMIN_PASSWORD || '',
  dataDir: process.env.DATA_DIR || './data/pg',
  policiesDir: process.env.POLICIES_DIR || './policies',
};

/** On AWS the database password comes from Secrets Manager as JSON ({"username", "password"}), with the host separate. */
export function databaseUrlFromParts(): string {
  const host = process.env.DB_HOST, secret = process.env.DB_SECRET_JSON;
  if (!host || !secret) return '';
  const { username, password } = JSON.parse(secret) as { username: string; password: string };
  return `postgres://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${process.env.DB_PORT || 5432}/${process.env.DB_NAME || 'policy'}`;
}

export interface App { db: Db; store: PgStore; auth: Auth; llm: Llm | null; config: typeof config }

export async function createApp(opts: { memory?: boolean; llm?: Llm | null } = {}): Promise<App> {
  const db = await openDb(config.databaseUrl
    ? { url: config.databaseUrl, ssl: config.databaseSsl, sslCa: config.databaseSslCa }
    : { dir: opts.memory ? undefined : config.dataDir });
  await migrate(db, config.embedDim);
  const embedder = config.voyageKey ? new VoyageEmbedder(config.voyageKey, config.embedModel) : null;
  const store = new PgStore(db, embedder);
  if (await store.count() === 0) await loadPolicies(store, config.policiesDir);
  const auth = new Auth(db);
  // The first manager can come from settings (useful on a server); otherwise the app asks for one on first visit
  if (config.adminEmail && config.adminPassword && await auth.userCount() === 0) {
    await auth.createUser(config.adminEmail, 'Manager', config.adminPassword, 'manager');
  }
  const llm = opts.llm !== undefined ? opts.llm : config.anthropicKey ? new ClaudeLlm(config.anthropicKey, config.model) : null;
  return { db, store, auth, llm, config };
}

/** Loads every .md and .txt file in the policies folder. */
export async function loadPolicies(store: PgStore, dir: string): Promise<number> {
  const files = (await readdir(dir)).filter(f => /\.(md|txt)$/i.test(f)).sort();
  for (const f of files) {
    const text = await readFile(join(dir, f), 'utf8');
    await store.add(parsePolicy(text, f.replace(/\.\w+$/, '')), text);
  }
  return files.length;
}
