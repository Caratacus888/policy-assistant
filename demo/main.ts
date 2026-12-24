// Browser demo: the same search, checks and evals as the full app, running in the page.
// Search is in-memory keyword search (no database in a browser); the full app uses PostgreSQL + pgvector.
import { parsePolicy, type Policy } from '../src/core/policies';
import { MemoryStore } from '../src/core/memory-store';
import { ask } from '../src/core/answer';
import { runCase, summarise, type CaseResult, type EvalCase } from '../src/core/evals';
import { h, resultHtml, highlightQuote, EXAMPLES, type LinkFn } from '../src/core/render';
import { HOW_IT_WORKS } from '../src/core/how';
import type { Llm, Result } from '../src/core/types';

declare const POLICY_FILES: string[];
declare const EVAL_CASES: EvalCase[];
declare global { interface Window { claude?: { use(name: string): Promise<any> } } }

const ORG = 'Larchmere House';
const policies: Policy[] = POLICY_FILES.map(t => parsePolicy(t));
const store = new MemoryStore(policies);
let llm: Llm | null = null;
const history: (Result & { feedback?: 'up' | 'down' })[] = [];
let current: Result | null = null;
let lastQuestion = '';
let flash: [string, 'ok' | 'err'] | null = null;
let evalRun: { results: CaseResult[]; running: boolean; mode: string; stop?: boolean } | null = null;
let busy = false;

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T | null;
const link: LinkFn = (ref, quote) => `#/p/${ref.split('-')[0]}${quote ? `?hl=${encodeURIComponent(quote)}` : ''}&s=${ref}`;

function route(): { path: string; params: URLSearchParams } {
  const raw = location.hash.slice(1) || '/';
  const [path, qs] = raw.split('?');
  return { path, params: new URLSearchParams(qs ?? '') };
}

function render() {
  const { path, params } = route();
  let body = '';
  if (path === '/') body = askView();
  else if (path === '/policies') body = policiesView();
  else if (path.startsWith('/p/')) body = policyView(path.slice(3), params);
  else if (path === '/add') body = addView();
  else if (path === '/evals') body = evalsView();
  else if (path === '/data') body = dataView();
  else body = '<section class="card">Page not found.</section>';
  const f = flash ? `<div class="flash ${flash[1] === 'err' ? 'err' : ''}">${h(flash[0])}</div>` : '';
  flash = null;
  $('#mode')!.innerHTML = llm
    ? '<div class="mode on">Live AI is on: answers are written by Claude and checked by the app.</div>'
    : '<div class="mode">Live AI is off here, so answers show the closest policy text. Open this page on claude.ai for AI-written answers.</div>';
  $('main')!.innerHTML = f + body;
  for (const a of document.querySelectorAll('nav a[data-nav]')) a.classList.toggle('on', (a as HTMLAnchorElement).hash === `#${path}` || (path.startsWith('/p/') && (a as HTMLAnchorElement).hash === '#/policies'));
  wire();
  const s = params.get('s');
  if (s) document.getElementById(s)?.scrollIntoView({ block: 'start' });
}

function askView(): string {
  return `<section class="card"><form id="askForm">
    <label>Your question<textarea id="q" rows="2" maxlength="1000" required placeholder="e.g. What should I do if a resident refuses their medication?">${h(lastQuestion)}</textarea></label>
    <div class="buttons"><button id="askBtn" type="submit">${busy ? 'Checking the policies…' : 'Ask'}</button><span class="small muted">Answers come only from the policies, and every quote is checked.</span></div></form>
    <h4>Try one</h4><div class="examples">${EXAMPLES.map(e => `<button type="button" data-example="${h(e)}">${h(e)}</button>`).join('')}</div></section>
    ${current ? resultHtml(current, link, `<div class="feedback"><span class="small muted">Was this helpful?</span><button class="ghost" data-fb="up">👍 Yes</button><button class="ghost" data-fb="down">👎 No</button></div>`) : ''}`;
}

function policiesView(): string {
  return `<section class="card"><h3>Policies (${policies.length})</h3><table><tr><th>Code</th><th>Policy</th><th>Sections</th></tr>
    ${policies.map(p => `<tr><td>${h(p.code)}</td><td><a href="#/p/${h(p.code)}">${h(p.title)}</a></td><td>${p.sections.length}</td></tr>`).join('')}</table>
    <p class="small muted">These are fictional sample policies for a fictional care home, written for this demo.</p></section>`;
}

function policyView(code: string, params: URLSearchParams): string {
  const p = policies.find(x => x.code === code.toUpperCase());
  if (!p) return '<section class="card">That policy was not found.</section>';
  const hl = params.get('hl') ?? undefined, target = params.get('s');
  return `<p><a href="#/policies">← All policies</a></p><section class="card"><h3>${h(p.title)}</h3>${p.sections.map(s =>
    `<div class="section${s.ref === target ? ' target' : ''}" id="${h(s.ref)}"><h3>${h(s.heading)} <span class="ref">${h(s.ref)}</span></h3>${highlightQuote(s.body, hl)}</div>`).join('')}</section>`;
}

function addView(): string {
  return `<section class="card"><h3>Add or replace a policy</h3>
    <p class="muted">Choose a .md or .txt file, or paste the text. Start each section with a "## " heading (for example "## 3. Recording") so answers can point to the exact section. In this demo, added policies last until you close the page.</p>
    <form id="addForm"><label>File <span class="hint">.md or .txt</span><input id="file" type="file" accept=".md,.txt,text/plain,text/markdown"></label>
    <label>Title <span class="hint">only needed if the text has no "# Title" line</span><input id="title" maxlength="120"></label>
    <label>Policy text<textarea id="text" rows="12" required placeholder="# Lone Working Policy&#10;&#10;## 1. Night checks&#10;Staff working alone at night must phone the on-call manager every 2 hours."></textarea></label>
    <button type="submit">Add policy</button></form></section>`;
}

function evalsView(): string {
  const rows = evalRun?.results ?? [];
  const m = rows.length ? summarise(rows) : null;
  const pct = (v: number | null) => (v === null ? '–' : `${Math.round(v * 100)}%`);
  const running = evalRun?.running;
  return `<section class="card"><h3>Evals: ${EVAL_CASES.length} questions with known answers</h3>
    <p class="muted">Each question has the policy section that answers it and the facts the answer must include. Some aren't covered by the policies at all, some try to override the instructions, and some need a safety warning. Running them scores the search and the answers, so any change to the prompt or the search can be checked before it goes live.</p>
    <div class="buttons"><button id="runEvals" ${running ? 'disabled' : ''}>${running ? `Running… ${rows.length}/${EVAL_CASES.length}` : `Run evals${llm ? ' with live AI' : ''}`}</button>
    ${running ? '<button class="ghost" id="stopEvals">Stop</button>' : ''}
    <span class="small muted">${llm ? `This makes up to ${EVAL_CASES.length} AI calls and takes a minute or two.` : 'Live AI is off, so this scores the search and the closest-text answers.'}</span></div></section>
    ${m ? `<section class="card"><h3>Scores <span class="small muted">${h(evalRun!.mode)}</span></h3><table>${Object.entries(m).map(([k, v]) => `<tr><td>${h(k)}</td><td><b>${pct(v)}</b></td></tr>`).join('')}
      <tr><td>Citations removed by the checks</td><td><b>${rows.reduce((a, r) => a + r.removed, 0)}</b></td></tr></table></section>
    <section class="card"><h3>Each question</h3><table><tr><th></th><th>Question</th><th>Result</th><th>Problems</th></tr>
    ${rows.map(r => `<tr><td>${r.problems.length ? '<span class="failx">✗</span>' : '<span class="pass">✓</span>'}</td><td>${h(r.question)}</td><td>${h(r.status.replace('_', ' '))}${r.cited.length ? ` · ${h(r.cited.join(', '))}` : ''}</td><td class="small">${h(r.problems.join('; '))}</td></tr>`).join('')}</table></section>` : ''}`;
}

function dataView(): string {
  const n = history.length;
  const pct = (k: Result['status']) => (n ? Math.round((100 * history.filter(x => x.status === k).length) / n) : 0);
  const up = history.filter(x => x.feedback === 'up').length, down = history.filter(x => x.feedback === 'down').length;
  const gaps = history.filter(x => x.status === 'not_covered');
  const counts = new Map<string, number>();
  history.forEach(x => x.citations.forEach(c => counts.set(c.ref, (counts.get(c.ref) ?? 0) + 1)));
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5);
  return `<div class="kpis"><div><b>${n}</b>questions asked</div><div><b>${pct('answered')}%</b>answered</div><div><b>${pct('not_covered')}%</b>not covered</div><div><b>${up}/${up + down}</b>marked helpful</div></div>
    <section class="card"><h3>Questions the policies don't cover</h3><p class="small muted">These show where the policies may have gaps.</p>
    ${gaps.length ? `<ul class="plain">${gaps.map(g => `<li>${h(g.question)}</li>`).join('')}</ul>` : '<p class="muted">None yet. Try asking something the policies don\'t cover.</p>'}</section>
    <section class="card"><h3>Most used sections</h3>${top.length ? `<ul class="plain">${top.map(([ref, c]) => `<li><a href="${h(link(ref))}">${h(ref)}</a>: ${c}</li>`).join('')}</ul>` : '<p class="muted">None yet.</p>'}
    <p class="small muted">Answers hidden because they couldn't be checked: ${history.filter(x => x.status === 'unverified').length}. Citations removed by the checks: ${history.reduce((a, x) => a + x.removed, 0)}. This demo counts this visit only; the full app keeps it in the database.</p></section>`;
}

async function doAsk(q: string) {
  if (busy || !q.trim()) return;
  busy = true; lastQuestion = q; render();
  try {
    current = await ask(q, { searcher: store, llm, org: ORG });
    history.push(current);
  } catch (e) { flash = [(e as Error).message || 'Something went wrong.', 'err']; }
  busy = false; render();
}

function wire() {
  $('#askForm')?.addEventListener('submit', e => { e.preventDefault(); doAsk($<HTMLTextAreaElement>('#q')!.value); });
  document.querySelectorAll<HTMLButtonElement>('[data-example]').forEach(b => b.onclick = () => doAsk(b.dataset.example!));
  document.querySelectorAll<HTMLButtonElement>('[data-fb]').forEach(b => b.onclick = () => {
    const last = history[history.length - 1];
    if (last) last.feedback = b.dataset.fb as 'up' | 'down';
    flash = ['Thanks for the feedback.', 'ok']; current = null; render();
  });
  $<HTMLInputElement>('#file')?.addEventListener('change', async e => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) $<HTMLTextAreaElement>('#text')!.value = await f.text();
  });
  $('#addForm')?.addEventListener('submit', e => {
    e.preventDefault();
    const text = $<HTMLTextAreaElement>('#text')!.value.trim(), title = $<HTMLInputElement>('#title')!.value.trim();
    const p = parsePolicy(title && !/^#\s/m.test(text) ? `# ${title}\n\n${text}` : text, title || 'Untitled policy');
    if (!p.sections.length) { flash = ['That document has no text in it.', 'err']; render(); return; }
    const i = policies.findIndex(x => x.code === p.code);
    if (i >= 0) policies[i] = p; else policies.push(p);
    store.add(p);
    flash = [`Added "${p.title}" with ${p.sections.length} section${p.sections.length === 1 ? '' : 's'}. You can ask questions about it now.`, 'ok'];
    location.hash = `#/p/${p.code}`;
  });
  $('#runEvals')?.addEventListener('click', runAllEvals);
  $('#stopEvals')?.addEventListener('click', () => { if (evalRun) evalRun.stop = true; });
}

async function runAllEvals() {
  evalRun = { results: [], running: true, mode: llm ? 'answers by live AI' : 'search and closest-text answers (live AI off)' };
  render();
  for (const c of EVAL_CASES) {
    if (evalRun.stop) break;
    try { evalRun.results.push(await runCase(c, { searcher: store, llm, org: ORG, k: 4 })); }
    catch (e) { flash = [`Stopped: ${(e as Error).message}`, 'err']; break; }
    if (route().path === '/evals') render();
  }
  evalRun.running = false;
  render();
}

document.body.insertAdjacentHTML('beforeend', `<dialog id="how">${HOW_IT_WORKS}<p class="small muted">This demo searches in the browser. The full app (on GitHub) stores the policies in PostgreSQL and searches them with full-text search plus pgvector.</p><form method="dialog"><button>Close</button></form></dialog>`);
$('#howBtn')!.onclick = e => { e.preventDefault(); ($('#how') as HTMLDialogElement).showModal(); };
window.addEventListener('hashchange', render);
render();

// Live AI comes from the page's Claude capability when it's opened on claude.ai
(async () => {
  try {
    const sample = window.claude ? await window.claude.use('sample') : null;
    if (sample) {
      llm = { complete: async (system, user) => (await sample(`${system}\n\n${user}`, { modelTier: 'default' })).text as string };
      render();
    }
  } catch { llm = null; }
})();
