// The web app. Staff ask questions and read policies; managers also add policies, see the data,
// answer questions the policies did not cover, and manage accounts.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createApp, type App } from './app';
import { ask } from './core/answer';
import { parsePolicy } from './core/policies';
import { h, resultHtml, highlightQuote, threadHtml, textHtml, EXAMPLES, type LinkFn } from './core/render';
import { HOW_IT_WORKS } from './core/how';
import { SUPPORTED } from './core/extract';
import { OFF_TOPIC } from './core/guardrails';
import { FAQ_CODE, addAnswerSection, answeredFrom, faqMarkdown, questionKey, suggestHeading } from './core/gaps';
import { readPolicyFile } from './files';
import { sessionCookie, clearCookie, readCookie, SESSION_COOKIE, type User } from './auth';

const MAX_BODY = 15_000_000; // a 10 MB file, sent as base64

const link: LinkFn = (ref, quote) => {
  const code = ref.split('-')[0];
  return `/policies/${encodeURIComponent(code)}${quote ? `?hl=${encodeURIComponent(quote)}` : ''}#${encodeURIComponent(ref)}`;
};

interface Ctx { app: App; req: IncomingMessage; url: URL; user: User | null }
type Out =
  | { html: string; status?: number; cookie?: string }
  | { redirect: string; cookie?: string };

const flashOf = (url: URL): [string, 'ok' | 'err'] | undefined => {
  const ok = url.searchParams.get('ok'), err = url.searchParams.get('err');
  return ok ? [ok, 'ok'] : err ? [err, 'err'] : undefined;
};
const go = (path: string, msg?: string, kind: 'ok' | 'err' = 'ok'): Out =>
  ({ redirect: msg ? `${path}${path.includes('?') ? '&' : '?'}${kind}=${encodeURIComponent(msg)}` : path });
const money = (n: number) => (n < 0.01 && n > 0 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);

function layout(c: Ctx, title: string, body: string, flash?: [string, 'ok' | 'err']): string {
  const { app, user } = c;
  const mode = app.llm ? '' : '<div class="mode">No ANTHROPIC_API_KEY is set, so answers show the closest policy text instead of an AI-written answer. Add a key to .env for full answers.</div>';
  const mgr = user?.role === 'manager';
  const nav = user ? `<nav><a href="/">Ask</a><a href="/policies">Policies</a>${mgr ? '<a href="/upload">Add a policy</a><a href="/data">Data</a><a href="/users">Accounts</a>' : ''}
    <a href="#" onclick="document.getElementById('how').showModal();return false">How this works</a>
    <span class="user">${h(user.name)} (${user.role}) · <form method="post" action="/logout"><button>Sign out</button></form></span></nav>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${h(title)} · Policy assistant</title><link rel="stylesheet" href="/style.css"></head><body>
<header><div><h1><a href="/">Policy assistant</a></h1><p>Answers staff questions from ${h(app.config.org)}'s own policies, with checked quotes.</p></div>${nav}</header>${user ? mode : ''}
<main>${flash ? `<div class="flash ${flash[1] === 'err' ? 'err' : ''}">${h(flash[0])}</div>` : ''}${body}</main>
<dialog id="how">${HOW_IT_WORKS}<form method="dialog"><button>Close</button></form></dialog>
<script>for(const f of document.querySelectorAll('form[data-busy]'))f.addEventListener('submit',()=>{const b=f.querySelector('button[type=submit]');if(b){b.disabled=true;b.textContent=f.dataset.busy}});
for(const b of document.querySelectorAll('[data-example]'))b.onclick=()=>{const q=document.getElementById('q');q.value=b.dataset.example;q.form.requestSubmit()};</script>
</body></html>`;
}

function askForm(q = '', thread: number | null = null): string {
  const follow = thread !== null;
  return `<section class="card"><form method="post" action="/ask" data-busy="Checking the policies…">
  ${follow ? `<input type="hidden" name="thread" value="${thread}">` : ''}
  <label>${follow ? 'Ask a follow-up' : 'Your question'}<textarea id="q" name="q" rows="2" maxlength="1000" required placeholder="${follow ? 'e.g. What if they refuse again tomorrow?' : 'e.g. What should I do if a resident refuses their medication?'}">${h(q)}</textarea></label>
  <div class="buttons"><button type="submit">Ask</button>${follow ? '<a href="/">Start a new question</a>' : '<span class="small muted">Answers come only from the policies, and every quote is checked.</span>'}</div></form>
  ${follow ? '' : `<h4>Try one</h4><div class="examples">${EXAMPLES.map(e => `<button type="button" data-example="${h(e)}">${h(e)}</button>`).join('')}</div>`}</section>`;
}

// ---------------- pages ----------------

async function route(c: Ctx): Promise<Out> {
  const { app, req, url, user } = c;
  const path = url.pathname, post = req.method === 'POST';
  const flash = flashOf(url);
  const page = (title: string, body: string, status = 200): Out => ({ html: layout(c, title, body, flash), status });

  // First visit: create the first manager account
  if (await app.auth.userCount() === 0) {
    if (post && path === '/setup') {
      const f = await readForm(req);
      try {
        await app.auth.createUser(f.get('email') ?? '', f.get('name') ?? '', f.get('password') ?? '', 'manager');
        const token = await app.auth.login(f.get('email') ?? '', f.get('password') ?? '', ip(req));
        return { redirect: '/?ok=' + encodeURIComponent('Your manager account is ready. Add staff accounts under Accounts.'), cookie: sessionCookie(token, app.config.secureCookies) };
      } catch (e) { return go('/setup', (e as Error).message, 'err'); }
    }
    if (path !== '/setup') return go('/setup');
    return page('Set up', `<section class="card narrow"><h3>Create the first manager account</h3><p class="muted">Managers add policies, see the data and create staff accounts.</p>${userFields('Create account')}</section>`);
  }

  if (path === '/login') {
    if (post) {
      const f = await readForm(req);
      try {
        const token = await app.auth.login(f.get('email') ?? '', f.get('password') ?? '', ip(req));
        return { redirect: '/', cookie: sessionCookie(token, app.config.secureCookies) };
      } catch (e) { return go('/login', (e as Error).message, 'err'); }
    }
    return page('Sign in', `<section class="card narrow"><h3>Sign in</h3><form method="post" action="/login">
      <label>Email<input name="email" type="email" autocomplete="username" required></label>
      <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
      <button type="submit">Sign in</button></form></section>`);
  }
  if (!user) return go('/login');
  if (post && path === '/logout') { await app.auth.logout(readCookie(req.headers.cookie, SESSION_COOKIE)); return { redirect: '/login', cookie: clearCookie() }; }

  // ---- Staff and managers ----
  if (post && path === '/ask') {
    const f = await readForm(req);
    const q = f.get('q') ?? '';
    const thread = Number(f.get('thread')) || null;
    try {
      const history = thread ? await app.store.thread(thread, user.id) : [];
      const r = await ask(q, { searcher: app.store, llm: app.llm, org: app.config.org, history });
      const id = await app.store.logAsk(r, user.id, thread);
      const fb = `<form class="feedback" method="post" action="/feedback"><input type="hidden" name="id" value="${id}"><span class="small muted">Was this helpful?</span>
        <button class="ghost" name="v" value="up">👍 Yes</button><button class="ghost" name="v" value="down">👎 No</button></form>`;
      return page('Answer', threadHtml(history) + resultHtml(r, link, fb) + askForm('', thread ?? id));
    } catch (e) {
      return { html: layout(c, 'Ask', askForm(q, thread), [(e as Error).message, 'err']) };
    }
  }

  if (post && path === '/feedback') {
    const f = await readForm(req);
    const v = f.get('v');
    if (v === 'up' || v === 'down') await app.store.feedback(Number(f.get('id')), v, user.id);
    return go('/', 'Thanks for the feedback.');
  }

  if (path === '/') return page('Ask', askForm());

  if (path === '/policies') {
    const list = await app.store.policies();
    const overdue = list.filter(p => p.overdue).length;
    return page('Policies', `<section class="card"><h3>Policies (${list.length})</h3>
      ${overdue && user.role === 'manager' ? `<p class="flash err">${overdue} ${overdue === 1 ? 'policy is' : 'policies are'} past ${overdue === 1 ? 'its' : 'their'} review date.</p>` : ''}
      <table><tr><th>Code</th><th>Policy</th><th>Sections</th><th>Version</th><th>Next review</th></tr>
      ${list.map(p => `<tr><td>${h(p.code)}</td><td><a href="/policies/${encodeURIComponent(p.code)}">${h(p.title)}</a></td><td>${p.sections}</td><td>v${p.version}</td>
        <td>${p.review_date ? `${h(p.review_date)}${p.overdue ? ' <span class="badge overdue">Overdue</span>' : ''}` : '<span class="muted">Not set</span>'}</td></tr>`).join('')}</table>
      <p class="small muted">These are fictional sample policies for a fictional care home, written for this demo.</p></section>`);
  }

  const vm = path.match(/^\/policies\/([A-Za-z]{2,6})\/v\/(\d+)$/);
  if (vm) {
    const v = await app.store.oldVersion(vm[1], Number(vm[2]));
    if (!v) return page('Not found', '<section class="card">That version was not found.</section>', 404);
    return page(v.title, `<p><a href="/policies/${h(vm[1].toUpperCase())}">← Current version</a></p><section class="card">
      <div class="old">This is version ${v.version}, which was in use from ${h(v.valid_from.slice(0, 10))} to ${h(v.replaced_at.slice(0, 10))}. It is no longer used for answers.</div>
      ${textHtml(v.body.replace(/^#{1,2}\s+/gm, ''))}</section>`);
  }

  const pm = path.match(/^\/policies\/([A-Za-z]{2,6})$/);
  if (pm) {
    const p = await app.store.policy(pm[1]);
    if (!p) return page('Not found', '<section class="card">That policy was not found.</section>', 404);
    const hl = url.searchParams.get('hl') ?? undefined;
    const meta = `Version ${p.version} · updated ${h(p.added_at.slice(0, 10))}${p.updated_by ? ` by ${h(p.updated_by)}` : ''} · next review ${p.review_date ? h(p.review_date) : 'not set'}${p.overdue ? ' <span class="badge overdue">Overdue</span>' : ''}`;
    const body = p.sections.map(s => `<div class="section" id="${h(s.ref)}"><h3>${h(s.heading)} <span class="ref">${h(s.ref)}</span></h3>${highlightQuote(s.body, hl)}</div>`).join('');
    const versions = p.versions.length ? `<section class="card"><h3>Earlier versions</h3><ul class="plain">${p.versions.map(v =>
      `<li><a href="/policies/${h(p.code)}/v/${v.version}">Version ${v.version}</a> <span class="small muted">in use ${h(v.valid_from.slice(0, 10))} to ${h(v.replaced_at.slice(0, 10))}${v.updated_by ? `, added by ${h(v.updated_by)}` : ''}</span></li>`).join('')}</ul></section>` : '';
    return page(p.title, `<p><a href="/policies">← All policies</a></p><section class="card"><h3>${h(p.title)}</h3><p class="small muted">${meta}</p>${body}</section>${versions}`);
  }

  // ---- Managers only ----
  if (user.role !== 'manager') return page('Not allowed', '<section class="card">Only managers can open that page.</section>', 403);

  if (path === '/upload') {
    if (post) {
      const f = await readForm(req);
      try {
        let text = (f.get('text') ?? '').trim();
        const fileName = f.get('file_name') ?? '', b64 = f.get('file_b64') ?? '';
        if (b64) {
          if (!SUPPORTED.test(fileName)) throw new Error('Choose a .pdf, .docx, .md or .txt file.');
          text = (await readPolicyFile(fileName, new Uint8Array(Buffer.from(b64, 'base64')))).trim();
        }
        if (!text) throw new Error('Choose a file or paste the policy text first.');
        const title = (f.get('title') ?? '').trim();
        const p = parsePolicy(title && !/^#\s/m.test(text) ? `# ${title}\n\n${text}` : text, title || fileName.replace(/\.\w+$/, '') || 'Untitled policy');
        const review = f.get('review_date');
        if (review && /^\d{4}-\d{2}-\d{2}$/.test(review)) p.reviewDate = review;
        const { version } = await app.store.add(p, text, user.id);
        return go(`/policies/${encodeURIComponent(p.code)}`, `${version > 1 ? `Updated "${p.title}" to version ${version}` : `Added "${p.title}"`} with ${p.sections.length} section${p.sections.length === 1 ? '' : 's'}. You can ask questions about it now.`);
      } catch (e) { return go('/upload', (e as Error).message, 'err'); }
    }
    return page('Add a policy', uploadForm());
  }

  if (path === '/data') return page('Data', await dataPage(app));

  if (path === '/answer') {
    if (post) {
      const f = await readForm(req);
      const q = (f.get('q') ?? '').trim().slice(0, 1000), code = (f.get('code') ?? '').toUpperCase();
      const heading = (f.get('heading') ?? '').trim().slice(0, 120), answer = (f.get('answer') ?? '').trim().slice(0, 5000);
      const back = `/answer?q=${encodeURIComponent(q)}`;
      if (!q || !heading || !answer) return go(back, 'Add a heading and the answer.', 'err');
      // Add the answer to the chosen policy as a new numbered section, saved as a new version
      const current = await app.store.policyText(code) ?? (code === FAQ_CODE ? faqMarkdown(app.config.org) : null);
      if (!current) return go(back, 'Choose a policy.', 'err');
      const { markdown, ref } = addAnswerSection(current, heading, answer);
      const p = parsePolicy(markdown);
      const { version } = await app.store.add(p, markdown, user.id);
      // Ask the question again, exactly as staff would, to check the app can now answer it
      const r = await ask(q, { searcher: app.store, llm: app.llm, org: app.config.org });
      const ok = answeredFrom(r, p.code, ref);
      await app.store.recordAnswer(questionKey(q), q, p.code, ref, ok, user.id);
      const msg = ok
        ? `Added to ${p.title} as ${ref} (version ${version}). Checked: the app now answers this question, so it's off the list.`
        : `Added to ${p.title} as ${ref} (version ${version}), but the app still couldn't answer the question from it, so it stays on the list. Try using the words staff used in the question, in the heading or the answer.`;
      return { html: layout(c, 'Answer it', `<p><a href="/data">← Back to the Data page</a></p><h3 style="margin:4px 0 10px">The check: the question asked again</h3>${resultHtml(r, link)}`, [msg, ok ? 'ok' : 'err']) };
    }
    const q = (url.searchParams.get('q') ?? '').trim();
    if (!q) return go('/data');
    const policies = await app.store.policies();
    const hasFaq = policies.some(p => p.code === FAQ_CODE);
    return page('Answer it', `<p><a href="/data">← Back to the Data page</a></p><section class="card"><h3>Answer a question the policies don't cover</h3>
      <p class="q" style="font-size:16px;font-weight:600">“${h(q)}”</p>
      <p class="muted">Your answer is added to a policy as a new section and saved as a new version, so the change is on record. The app then asks the question again to check it can answer it before taking it off the list.</p>
      <form method="post" action="/answer" data-busy="Saving and checking…"><input type="hidden" name="q" value="${h(q)}">
      <div class="grid2"><label>Add it to<select name="code">${hasFaq ? '' : `<option value="${FAQ_CODE}">Staff FAQ (new)</option>`}${policies.map(p => `<option value="${h(p.code)}"${p.code === FAQ_CODE ? ' selected' : ''}>${h(p.code)} · ${h(p.title)}</option>`).join('')}</select></label>
      <label>Section heading<input name="heading" required maxlength="120" value="${h(suggestHeading(q))}"></label></div>
      <label>The answer <span class="hint">write it as the policy should say it</span><textarea name="answer" rows="5" required maxlength="5000" placeholder="e.g. Staff may leave their cars in bay C overnight. Tell reception your registration number."></textarea></label>
      <button type="submit">Save and check</button></form></section>`);
  }

  if (path === '/users') {
    if (post) {
      const f = await readForm(req);
      try {
        if (f.get('remove')) { await app.auth.removeUser(Number(f.get('remove')), user.id); return go('/users', 'Account removed.'); }
        const role = f.get('role') === 'manager' ? 'manager' : 'staff';
        await app.auth.createUser(f.get('email') ?? '', f.get('name') ?? '', f.get('password') ?? '', role);
        return go('/users', `Created an account for ${f.get('name')}.`);
      } catch (e) { return go('/users', (e as Error).message, 'err'); }
    }
    const users = await app.auth.users();
    return page('Accounts', `<section class="card"><h3>Accounts</h3><table><tr><th>Name</th><th>Email</th><th>Role</th><th></th></tr>
      ${users.map(u => `<tr><td>${h(u.name)}</td><td>${h(u.email)}</td><td>${u.role}</td><td>${u.id === user.id ? '<span class="small muted">You</span>' : `<form class="inline" method="post" action="/users" onsubmit="return confirm('Remove this account?')"><input type="hidden" name="remove" value="${u.id}"><button class="ghost">Remove</button></form>`}</td></tr>`).join('')}</table></section>
      <section class="card"><h3>Add an account</h3>${userFields('Add account', true)}</section>`);
  }

  return page('Not found', '<section class="card">Page not found.</section>', 404);
}

function userFields(button: string, withRole = false): string {
  const action = withRole ? '/users' : '/setup';
  return `<form method="post" action="${action}"><div class="grid2"><label>Name<input name="name" required maxlength="80"></label><label>Email<input name="email" type="email" required></label></div>
    <div class="grid2"><label>Password <span class="hint">at least 10 characters</span><input name="password" type="password" minlength="10" required autocomplete="new-password"></label>
    ${withRole ? '<label>Role<select name="role"><option value="staff">Staff: can ask questions</option><option value="manager">Manager: can also add policies and see data</option></select></label>' : ''}</div>
    <button type="submit">${button}</button></form>`;
}

function uploadForm(): string {
  return `<section class="card"><h3>Add or update a policy</h3>
  <p class="muted">Choose a PDF, Word (.docx), .md or .txt file, or paste the text. Numbered headings (for example "3. Recording") become sections that answers can point to. A policy with the same code is saved as a new version, and the old one is kept.</p>
  <form method="post" action="/upload" data-busy="Reading the policy…">
  <label>File <span class="hint">.pdf, .docx, .md or .txt, up to 10 MB</span><input id="file" type="file" accept=".pdf,.docx,.md,.txt"></label>
  <input type="hidden" name="file_name" id="file_name"><input type="hidden" name="file_b64" id="file_b64">
  <p class="small muted" id="file_note"></p>
  <div class="grid2"><label>Title <span class="hint">only if the file has no title</span><input name="title" maxlength="120"></label>
  <label>Next review date<input name="review_date" type="date"></label></div>
  <label>Or paste the policy text<textarea id="text" name="text" rows="10"></textarea></label>
  <button type="submit">Add policy</button></form></section>
  <script>document.getElementById('file').onchange=async e=>{const f=e.target.files[0];if(!f)return;const note=document.getElementById('file_note');
    if(f.size>10e6){note.textContent='That file is over 10 MB.';e.target.value='';return}
    const b=new Uint8Array(await f.arrayBuffer());let s='';for(let i=0;i<b.length;i+=32768)s+=String.fromCharCode.apply(null,b.subarray(i,i+32768));
    document.getElementById('file_name').value=f.name;document.getElementById('file_b64').value=btoa(s);note.textContent=f.name+' will be read when you press Add policy.'}</script>`;
}

async function dataPage(app: App): Promise<string> {
  const s = await app.store.stats({ in: app.config.priceIn, out: app.config.priceOut }, OFF_TOPIC);
  const answered = await app.store.answeredGaps();
  const t = s.totals;
  const pct = (n: number) => (t.total ? Math.round((100 * n) / t.total) : 0);
  let evals = '<p class="muted">No eval results yet. Run <code>npm run eval</code>.</p>';
  try {
    const e = JSON.parse(await readFile(new URL('../evals/results/latest.json', import.meta.url), 'utf8'));
    const rows = Object.entries(e.metrics as Record<string, number | null>)
      .map(([k, v]) => `<tr><td>${h(k)}</td><td>${v === null ? '–' : `${Math.round(v * 100)}%`}</td></tr>`).join('');
    evals = `<p class="small muted">Last run ${h(e.ran_at)} · ${e.cases} questions · ${h(e.mode === 'ai' ? `answers by ${e.model}` : 'no AI key: search and closest-text answers only')}${e.search === 'hybrid' ? ' · keyword + vector search' : ''}</p><table>${rows}</table>`;
  } catch { /* not run yet */ }
  return `<div class="kpis"><div><b>${t.total}</b>questions asked</div><div><b>${pct(t.answered)}%</b>answered</div>
    <div><b>${pct(t.not_covered)}%</b>not covered</div><div><b>${t.up}/${t.up + t.down}</b>marked helpful</div></div>
  <div class="kpis"><div><b>${t.avg_ms} ms</b>average response</div><div><b>${t.p95_ms} ms</b>slowest 5% (p95)</div>
    <div><b>${money(s.cost)}</b>AI cost so far (estimate)</div><div><b>${money(s.costPerAnswer)}</b>per AI answer</div></div>
  <section class="card"><h3>Questions the policies don't cover</h3><p class="small muted">Most asked first. Answer one and it's added to a policy, then checked; it comes off the list once the app can answer it.</p>
    ${s.gaps.length ? `<table><tr><th>Question</th><th>Asked</th><th></th></tr>${s.gaps.map(g => `<tr><td>${h(g.question)}<div class="small muted">last ${h(g.last.slice(0, 16))}${g.askers ? ` · ${h(g.askers)}` : ''}</div></td>
      <td>${g.times} time${g.times === 1 ? '' : 's'}</td><td><a class="btnlink" href="/answer?q=${encodeURIComponent(g.question)}">Answer it</a></td></tr>`).join('')}</table>` : '<p class="muted">None. Every question asked so far was covered or has been answered.</p>'}</section>
  ${answered.length ? `<section class="card"><h3>Recently answered</h3><table>${answered.map(a => `<tr><td>${h(a.question)}<div class="small muted">${h(a.answered_at.slice(0, 16))}${a.by ? ` · ${h(a.by)}` : ''}</div></td><td><a href="${h(link(a.ref))}">${h(a.ref)}</a></td>
      <td>${a.verified ? '<span class="badge green">Checked: now answered</span>' : '<span class="badge amber">Saved, still not answered</span>'}</td></tr>`).join('')}</table></section>` : ''}
  <section class="card"><h3>Most used sections</h3>${s.topRefs.length ? `<ul class="plain">${s.topRefs.map(r => `<li><a href="${h(link(r.ref))}">${h(r.ref)}</a>: ${r.n}</li>`).join('')}</ul>` : '<p class="muted">None yet.</p>'}
    <p class="small muted">Answers hidden because they couldn't be checked: ${t.unverified}. Citations removed by the checks: ${t.removed}. AI tokens used: ${(t.tokens_in + t.tokens_out).toLocaleString()} in ${t.ai_calls} answers. Cost uses $${app.config.priceIn} in / $${app.config.priceOut} out per million tokens (set in .env).</p></section>
  <section class="card"><h3>Questions by person</h3>${s.byUser.length ? `<ul class="plain">${s.byUser.map(u => `<li>${h(u.name)}: ${u.n}</li>`).join('')}</ul>` : '<p class="muted">None yet.</p>'}</section>
  ${s.disliked.length ? `<section class="card"><h3>Answers marked unhelpful</h3><ul class="plain">${s.disliked.map(d => `<li>${h(d.question)}${d.asked_by ? ` <span class="small muted">${h(d.asked_by)}</span>` : ''}</li>`).join('')}</ul></section>` : ''}
  <section class="card"><h3>Eval results</h3>${evals}</section>`;
}

// ---------------- plumbing ----------------

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error('That is too large. The limit is 10 MB.');
    chunks.push(c as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

const ip = (req: IncomingMessage) => (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0].trim() || req.socket.remoteAddress || '';

/** Rejects form posts from other websites (a CSRF check, alongside SameSite cookies). */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin ?? req.headers.referer;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

export async function start(app: App, port: number) {
  const css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8');
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const headers = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY' };
    try {
      if (url.pathname === '/style.css') { res.writeHead(200, { ...headers, 'content-type': 'text/css; charset=utf-8' }); return res.end(css); }
      if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
      if (req.method === 'POST' && !sameOrigin(req)) { res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('Forbidden'); }
      const user = await app.auth.userFor(readCookie(req.headers.cookie, SESSION_COOKIE));
      const out = await route({ app, req, url, user });
      const cookie = out.cookie ? { 'set-cookie': out.cookie } : {};
      if ('redirect' in out) { res.writeHead(303, { ...headers, ...cookie, location: out.redirect }); return res.end(); }
      res.writeHead(out.status ?? 200, { ...headers, ...cookie, 'content-type': 'text/html; charset=utf-8' });
      res.end(out.html);
    } catch (e) {
      console.error(e);
      res.writeHead(500, { ...headers, 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><p>Something went wrong. Please try again.</p><p>${h((e as Error).message)}</p>`);
    }
  });
  await new Promise<void>(r => server.listen(port, r));
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = await createApp();
  await start(app, app.config.port);
  console.log(`Policy assistant running at http://localhost:${app.config.port} (${app.llm ? 'AI answers on' : 'no API key: closest-text answers'}${app.store.hybrid ? ', keyword + vector search' : ', keyword search'})`);
}
