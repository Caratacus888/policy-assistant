// The web app: ask a question, browse and add policies, see usage and eval results.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createApp, type App } from './app';
import { ask } from './core/answer';
import { parsePolicy } from './core/policies';
import { h, resultHtml, highlightQuote, EXAMPLES, type LinkFn } from './core/render';
import { HOW_IT_WORKS } from './core/how';

const MAX_BODY = 1_000_000;

const link: LinkFn = (ref, quote) => {
  const code = ref.split('-')[0];
  return `/policies/${encodeURIComponent(code)}${quote ? `?hl=${encodeURIComponent(quote)}` : ''}#${encodeURIComponent(ref)}`;
};

function layout(app: App, title: string, body: string, flash?: [string, 'ok' | 'err']): string {
  const mode = app.llm ? '' : '<div class="mode">No ANTHROPIC_API_KEY is set, so answers show the closest policy text instead of an AI-written answer. Add a key to .env for full answers.</div>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${h(title)} · Policy assistant</title><link rel="stylesheet" href="/style.css"></head><body>
<header><div><h1><a href="/">Policy assistant</a></h1><p>Answers staff questions from ${h(app.config.org)}'s own policies, with checked quotes.</p></div>
<nav><a href="/">Ask</a><a href="/policies">Policies</a><a href="/upload">Add a policy</a><a href="/data">Data</a><a href="#" onclick="document.getElementById('how').showModal();return false">How this works</a></nav></header>${mode}
<main>${flash ? `<div class="flash ${flash[1] === 'err' ? 'err' : ''}">${h(flash[0])}</div>` : ''}${body}</main>
<dialog id="how">${HOW_IT_WORKS}<form method="dialog"><button>Close</button></form></dialog>
<script>for(const f of document.querySelectorAll('form[data-busy]'))f.addEventListener('submit',()=>{const b=f.querySelector('button[type=submit],button:not([type])');if(b){b.disabled=true;b.textContent=f.dataset.busy}});
for(const b of document.querySelectorAll('[data-example]'))b.onclick=()=>{const q=document.getElementById('q');q.value=b.dataset.example;q.form.requestSubmit()};</script>
</body></html>`;
}

function askForm(q = ''): string {
  return `<section class="card"><form method="post" action="/ask" data-busy="Checking the policies…">
  <label>Your question<textarea id="q" name="q" rows="2" maxlength="1000" required placeholder="e.g. What should I do if a resident refuses their medication?">${h(q)}</textarea></label>
  <div class="buttons"><button type="submit">Ask</button><span class="small muted">Answers come only from the policies, and every quote is checked.</span></div></form>
  <h4>Try one</h4><div class="examples">${EXAMPLES.map(e => `<button type="button" data-example="${h(e)}">${h(e)}</button>`).join('')}</div></section>`;
}

async function page(app: App, req: IncomingMessage, url: URL): Promise<[number, string] | [302, string, 'redirect']> {
  const path = url.pathname;

  if (req.method === 'POST' && path === '/ask') {
    const form = await readForm(req);
    const q = form.get('q') ?? '';
    try {
      const r = await ask(q, { searcher: app.store, llm: app.llm, org: app.config.org });
      const id = await app.store.logAsk(r);
      const fb = `<form class="feedback" method="post" action="/feedback"><input type="hidden" name="id" value="${id}"><span class="small muted">Was this helpful?</span>
        <button class="ghost" name="v" value="up">👍 Yes</button><button class="ghost" name="v" value="down">👎 No</button></form>`;
      return [200, layout(app, 'Answer', askForm(q) + resultHtml(r, link, fb))];
    } catch (e) {
      return [200, layout(app, 'Ask', askForm(q), [(e as Error).message, 'err'])];
    }
  }

  if (req.method === 'POST' && path === '/feedback') {
    const form = await readForm(req);
    const v = form.get('v');
    if (v === 'up' || v === 'down') await app.store.feedback(Number(form.get('id')), v);
    return [302, '/?thanks=1', 'redirect'];
  }

  if (req.method === 'POST' && path === '/upload') {
    const form = await readForm(req);
    const text = (form.get('text') ?? '').trim();
    const title = (form.get('title') ?? '').trim();
    if (!text) return [200, layout(app, 'Add a policy', uploadForm(), ['Paste the policy text or choose a file first.', 'err'])];
    const p = parsePolicy(title && !/^#\s/m.test(text) ? `# ${title}\n\n${text}` : text, title || 'Untitled policy');
    try {
      await app.store.add(p, text);
    } catch (e) { return [200, layout(app, 'Add a policy', uploadForm(), [(e as Error).message, 'err'])]; }
    return [302, `/policies/${encodeURIComponent(p.code)}?added=${p.sections.length}`, 'redirect'];
  }

  if (path === '/') {
    return [200, layout(app, 'Ask', askForm(), url.searchParams.has('thanks') ? ['Thanks for the feedback.', 'ok'] : undefined)];
  }

  if (path === '/policies') {
    const list = await app.store.policies();
    return [200, layout(app, 'Policies', `<section class="card"><h3>Policies (${list.length})</h3><table><tr><th>Code</th><th>Policy</th><th>Sections</th></tr>
      ${list.map(p => `<tr><td>${h(p.code)}</td><td><a href="/policies/${encodeURIComponent(p.code)}">${h(p.title)}</a></td><td>${p.sections}</td></tr>`).join('')}</table>
      <p class="small muted">These are fictional sample policies for a fictional care home, written for this demo.</p></section>`)];
  }

  const pm = path.match(/^\/policies\/([A-Za-z]{2,6})$/);
  if (pm) {
    const p = await app.store.policy(pm[1]);
    if (!p) return [404, layout(app, 'Not found', '<section class="card">That policy was not found.</section>')];
    const hl = url.searchParams.get('hl') ?? undefined;
    const added = url.searchParams.get('added');
    const body = p.sections.map(s => `<div class="section" id="${h(s.ref)}"><h3>${h(s.heading)} <span class="ref">${h(s.ref)}</span></h3>
      ${highlightQuote(s.body, hl)}</div>`).join('');
    return [200, layout(app, p.title, `<p><a href="/policies">← All policies</a></p><section class="card"><h3>${h(p.title)}</h3>${body}</section>`,
      added ? [`Added "${p.title}" with ${added} section${added === '1' ? '' : 's'}. You can ask questions about it now.`, 'ok'] : undefined)];
  }

  if (path === '/upload') return [200, layout(app, 'Add a policy', uploadForm())];

  if (path === '/data') return [200, layout(app, 'Data', await dataPage(app))];

  return [404, layout(app, 'Not found', '<section class="card">Page not found.</section>')];
}

function uploadForm(): string {
  return `<section class="card"><h3>Add or replace a policy</h3>
  <p class="muted">Choose a .md or .txt file, or paste the text. Start each section with a "## " heading (for example "## 3. Recording") so answers can point to the exact section. A policy with the same code replaces the old version.</p>
  <form method="post" action="/upload" data-busy="Adding…">
  <label>File <span class="hint">.md or .txt</span><input type="file" accept=".md,.txt,text/plain,text/markdown" onchange="const f=this.files[0];if(f)f.text().then(t=>{document.getElementById('text').value=t})"></label>
  <label>Title <span class="hint">only needed if the text has no "# Title" line</span><input name="title" maxlength="120"></label>
  <label>Policy text<textarea id="text" name="text" rows="14" required></textarea></label>
  <button type="submit">Add policy</button></form></section>`;
}

async function dataPage(app: App): Promise<string> {
  const { totals: t, gaps, topRefs, disliked } = await app.store.stats();
  const pct = (n: number) => (t.total ? Math.round((100 * n) / t.total) : 0);
  let evals = '<p class="muted">No eval results yet. Run <code>npm run eval</code>.</p>';
  try {
    const e = JSON.parse(await readFile(new URL('../evals/results/latest.json', import.meta.url), 'utf8'));
    const rows = Object.entries(e.metrics as Record<string, number | null>)
      .map(([k, v]) => `<tr><td>${h(k)}</td><td>${v === null ? '–' : `${Math.round(v * 100)}%`}</td></tr>`).join('');
    evals = `<p class="small muted">Last run ${h(e.ran_at)} · ${e.cases} questions · ${h(e.mode === 'ai' ? `answers by ${e.model}` : 'no AI key: search and closest-text answers only')}</p><table>${rows}</table>`;
  } catch { /* not run yet */ }
  return `<div class="kpis"><div><b>${t.total}</b>questions asked</div><div><b>${pct(t.answered)}%</b>answered</div>
    <div><b>${pct(t.not_covered)}%</b>not covered</div><div><b>${t.up}/${t.up + t.down}</b>marked helpful</div></div>
  <section class="card"><h3>Questions the policies don't cover</h3><p class="small muted">These show where the policies may have gaps.</p>
    ${gaps.length ? `<ul class="plain">${gaps.map(g => `<li>${h(g.question)} <span class="small muted">${h(g.created_at.slice(0, 16))}</span></li>`).join('')}</ul>` : '<p class="muted">None yet.</p>'}</section>
  <section class="card"><h3>Most used sections</h3>${topRefs.length ? `<ul class="plain">${topRefs.map(r => `<li><a href="${h(link(r.ref))}">${h(r.ref)}</a>: ${r.n}</li>`).join('')}</ul>` : '<p class="muted">None yet.</p>'}
    <p class="small muted">Answers hidden because they couldn't be checked: ${t.unverified}. Citations removed by the checks: ${t.removed}. Average response: ${t.avg_ms} ms.</p></section>
  ${disliked.length ? `<section class="card"><h3>Answers marked unhelpful</h3><ul class="plain">${disliked.map(d => `<li>${h(d.question)}</li>`).join('')}</ul></section>` : ''}
  <section class="card"><h3>Eval results</h3>${evals}</section>`;
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error('That is too large. The limit is 1 MB.');
    chunks.push(c as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

/** Rejects form posts from other websites (a simple CSRF check). */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin ?? req.headers.referer;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

export async function start(app: App, port: number) {
  const css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8');
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const send = (status: number, body: string, type = 'text/html; charset=utf-8') => {
      res.writeHead(status, { 'content-type': type, 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' });
      res.end(body);
    };
    try {
      if (url.pathname === '/style.css') return send(200, css, 'text/css; charset=utf-8');
      if (req.method === 'POST' && !sameOrigin(req)) return send(403, 'Forbidden', 'text/plain');
      const out = await page(app, req, url);
      if (out.length === 3) { res.writeHead(303, { location: out[1] }); return res.end(); }
      send(out[0], out[1]);
    } catch (e) {
      console.error(e);
      send(500, layout(app, 'Error', '<section class="card">Something went wrong. Please try again.</section>', [(e as Error).message, 'err']));
    }
  });
  await new Promise<void>(r => server.listen(port, r));
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = await createApp();
  await start(app, app.config.port);
  console.log(`Policy assistant running at http://localhost:${app.config.port} (${app.llm ? 'AI answers on' : 'no API key: closest-text answers'})`);
}
