// Accounts and sign-in. Staff ask questions; managers also add policies, see the data and manage accounts.
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Db } from './db';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const SESSION_HOURS = 12;

export type Role = 'staff' | 'manager';
export interface User { id: number; email: string; name: string; role: Role }

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [kind, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const test = await scrypt(password, Buffer.from(salt, 'hex'), 32);
  const want = Buffer.from(hash, 'hex');
  return want.length === test.length && timingSafeEqual(want, test);
}

export function checkNewUser(email: string, name: string, password: string, role: string): string | null {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'Enter a valid email address.';
  if (!name.trim()) return 'Enter a name.';
  if (password.length < 10) return 'The password must be at least 10 characters.';
  if (role !== 'staff' && role !== 'manager') return 'Choose staff or manager.';
  return null;
}

export class Auth {
  private attempts = new Map<string, { n: number; until: number }>();

  constructor(private db: Db) {}

  async userCount(): Promise<number> {
    const { rows } = await this.db.query<{ n: number }>('select count(*)::int as n from users');
    return rows[0].n;
  }

  async createUser(email: string, name: string, password: string, role: Role): Promise<User> {
    const problem = checkNewUser(email, name, password, role);
    if (problem) throw new Error(problem);
    const { rows } = await this.db.query<User>(
      'insert into users (email, name, role, pass_hash) values (lower($1), $2, $3, $4) on conflict (email) do nothing returning id, email, name, role',
      [email.trim(), name.trim(), role, await hashPassword(password)]);
    if (!rows[0]) throw new Error('There is already an account with that email.');
    return rows[0];
  }

  async users(): Promise<(User & { created_at: string })[]> {
    const { rows } = await this.db.query<User & { created_at: string }>('select id, email, name, role, created_at::text from users order by name');
    return rows;
  }

  async removeUser(id: number, byId: number): Promise<void> {
    if (id === byId) throw new Error("You can't remove your own account.");
    await this.db.query('delete from users where id = $1', [id]);
  }

  /** Signs in. Too many wrong passwords from one address locks it out for 10 minutes. */
  async login(email: string, password: string, from: string): Promise<string> {
    const a = this.attempts.get(from);
    if (a && a.n >= 8 && a.until > Date.now()) throw new Error('Too many attempts. Try again in 10 minutes.');
    const { rows } = await this.db.query<{ id: number; pass_hash: string }>('select id, pass_hash from users where email = lower($1)', [email.trim()]);
    const ok = rows[0] ? await checkPassword(password, rows[0].pass_hash) : (await hashPassword(password), false);
    if (!ok) {
      this.attempts.set(from, { n: (a && a.until > Date.now() ? a.n : 0) + 1, until: Date.now() + 10 * 60_000 });
      throw new Error('That email and password don\'t match.');
    }
    this.attempts.delete(from);
    const token = randomBytes(32).toString('hex');
    await this.db.query(`insert into sessions (token, user_id, expires_at) values ($1, $2, now() + interval '${SESSION_HOURS} hours')`, [token, rows[0].id]);
    await this.db.query('delete from sessions where expires_at < now()');
    return token;
  }

  async userFor(token: string | undefined): Promise<User | null> {
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
    const { rows } = await this.db.query<User>(
      'select u.id, u.email, u.name, u.role from sessions s join users u on u.id = s.user_id where s.token = $1 and s.expires_at > now()', [token]);
    return rows[0] ?? null;
  }

  async logout(token: string | undefined): Promise<void> {
    if (token) await this.db.query('delete from sessions where token = $1', [token]);
  }
}

export const SESSION_COOKIE = 'sid';
export function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_HOURS * 3600}${secure ? '; Secure' : ''}`;
}
export function clearCookie(): string { return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`; }
export function readCookie(header: string | undefined, name: string): string | undefined {
  return header?.split(';').map(c => c.trim().split('=')).find(([k]) => k === name)?.[1];
}
