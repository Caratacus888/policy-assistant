// npm run add-user -- email@example.com "Full Name" staff|manager
// Prompts for nothing: the password is read from the PASSWORD environment variable, so it isn't saved in your shell history.
import { createApp } from '../src/app';

const [email, name, role = 'staff'] = process.argv.slice(2);
const password = process.env.PASSWORD ?? '';
if (!email || !name || !password || (role !== 'staff' && role !== 'manager')) {
  console.log('Usage: PASSWORD=... npm run add-user -- email@example.com "Full Name" staff|manager');
  process.exit(1);
}
const app = await createApp();
try {
  const u = await app.auth.createUser(email, name, password, role);
  console.log(`Created ${u.role} account for ${u.name} <${u.email}>`);
} catch (e) { console.error((e as Error).message); process.exitCode = 1; }
await app.db.close();
