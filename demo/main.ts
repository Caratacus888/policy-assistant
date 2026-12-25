// Browser demo: the same search, checks, evals and file reading as the full app, running in the page.
// Search is in-memory keyword search (no database in a browser); the full app uses PostgreSQL + pgvector,
// real accounts, and keeps everything between visits.
import { parsePolicy, type Policy } from '../src/core/policies';
import { MemoryStore } from '../src/core/memory-store';
import { ask } from '../src/core/answer';
import { runCase, summarise, type CaseResult, type EvalCase } from '../src/core/evals';
import { h, resultHtml, highlightQuote, threadHtml, textHtml, EXAMPLES, type LinkFn } from '../src/core/render';
import { HOW_IT_WORKS } from '../src/core/how';
import { pdfToMarkdown, wordHtmlToMarkdown, WORD_STYLE_MAP, SUPPORTED } from '../src/core/extract';
import { pdfLines } from '../src/pdf';
import { FAQ_CODE, addAnswerSection, answeredFrom, faqMarkdown, questionKey, suggestHeading } from '../src/core/gaps';
import { OFF_TOPIC } from '../src/core/guardrails';
// @ts-expect-error: mammoth's browser build has no type declarations
import mammoth from 'mammoth/mammoth.browser.js';
import type { Llm, Result, Turn } from '../src/core/types';

declare const POLICY_FILES: string[];
declare const EVAL_CASES: EvalCase[];
declare global { interface Window { claude?: { use(name: string): Promise<any> } } }

interface Doc { policy: Policy; version: number; updated: string; text: string }
interface OldVersion { code: string; title: string; version: number; text: string; from: string; to: string }

const ORG = 'Larchmere House';
const today = new Date().toISOString().slice(0, 10);
const docs: Doc[] = POLICY_FILES.map(t => ({ policy: parsePolicy(t), version: 1, updated: '2026-12-01', text: t }));
const oldVersions: OldVersion[] = [];
const store = new MemoryStore(docs.map(d => d.policy));
const versionOf = (code: string) => docs.find(d => d.policy.code === code)?.version;

let llm: Llm | null = null;
let role: 'staff' | 'manager' = 'manager';
const history: (Result & { feedback?: 'up' | 'down'; at: number })[] = [];
let thread: Turn[] = [];
let current: Result | null = null;
let flash: [string, 'ok' | 'err'] | null = null;
let evalRun: { results: CaseResult[]; running: boolean; mode: string; stop?: boolean } | null = null;
let busy = false;
const answered: { key: string; question: string; ref: string; verified: boolean; at: number }[] = [];
let check: Result | null = null; // the question asked again after an answer was added

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T | null;
const link: LinkFn = (ref, quote) => `#/p/${ref.split('-')[0]}?s=${ref}${quote ? `&hl=${encodeURIComponent(quote)}` : ''}`;
const MANAGER_PAGES = ['/add', '/answer', '/data'];

function route(): { path: string; params: URLSearchParams } {
  const raw = location.hash.slice(1) || '/';
  const [path, qs] = raw.split('?');
  return { path, params: new URLSearchParams(qs ?? '') };
}

function render() {
  const { path, params } = route();
  let body = '';
  if (MANAGER_PAGES.includes(path) && role !== 'manager') body = '<section class="card">Only managers can open that page. Switch to "Manager" at the top to see it.</section>';
  else if (path === '/') body = askView();
  else if (path === '/policies') body = policiesView();
  else if (path.startsWith('/p/')) body = policyView(path.slice(3), params);
  else if (path.startsWith('/v/')) body = oldVersionView(path.slice(3));
  else if (path === '/add') body = addView();
  else if (path === '/evals') body = evalsView();
  else if (path === '/data') body = dataView();
  else if (path === '/answer') body = answerView(params);
  else body = '<section class="card">Page not found.</section>';
  const f = flash ? `<div class="flash ${flash[1] === 'err' ? 'err' : ''}">${h(flash[0])}</div>` : '';
  flash = null;
  $('#mode')!.innerHTML = llm
    ? '<div class="mode on">Live AI is on: answers are written by Claude and checked by the app.</div>'
    : '<div class="mode">Live AI is off here, so answers show the closest policy text. Open this page on claude.ai for AI-written answers.</div>';
  for (const a of document.querySelectorAll<HTMLAnchorElement>('nav a[data-nav]')) {
    a.hidden = !!a.dataset.manager && role !== 'manager';
    a.classList.toggle('on', a.hash === `#${path}` || (/^\/(p|v)\//.test(path) && a.hash === '#/policies'));
  }
  document.querySelectorAll<HTMLButtonElement>('[data-role]').forEach(b => b.classList.toggle('on', b.dataset.role === role));
  $('main')!.innerHTML = f + body;
  wire();
  const s = params.get('s');
  if (s) document.getElementById(s)?.scrollIntoView({ block: 'start' });
}

// ---------------- views ----------------

function askView(): string {
  const follow = thread.length > 0;
  const fb = '<div class="feedback"><span class="small muted">Was this helpful?</span><button class="ghost" data-fb="up">👍 Yes</button><button class="ghost" data-fb="down">👎 No</button></div>';
  const earlier = current ? thread.slice(0, -1) : thread;
  return `${current ? threadHtml(earlier) + resultHtml(current, link, fb) : ''}
    <section class="card"><form id="askForm">
    <label>${follow ? 'Ask a follow-up' : 'Your question'}<textarea id="q" rows="2" maxlength="1000" required placeholder="${follow ? 'e.g. What if they refuse again tomorrow?' : 'e.g. What should I do if a resident refuses their medication?'}"></textarea></label>
    <div class="buttons"><button id="askBtn" type="submit">${busy ? 'Checking the policies…' : 'Ask'}</button>
    ${follow ? '<a href="#/" id="newQ">Start a new question</a>' : '<span class="small muted">Answers come only from the policies, and every quote is checked.</span>'}</div></form>
    ${follow ? '' : `<h4>Try one</h4><div class="examples">${EXAMPLES.map(e => `<button type="button" data-example="${h(e)}">${h(e)}</button>`).join('')}</div>`}</section>`;
}

function policiesView(): string {
  const overdue = docs.filter(d => d.policy.reviewDate && d.policy.reviewDate < today).length;
  return `<section class="card"><h3>Policies (${docs.length})</h3>
    ${overdue && role === 'manager' ? `<p class="flash err">${overdue} ${overdue === 1 ? 'policy is' : 'policies are'} past ${overdue === 1 ? 'its' : 'their'} review date.</p>` : ''}
    <table><tr><th>Code</th><th>Policy</th><th>Sections</th><th>Version</th><th>Next review</th></tr>
    ${docs.map(({ policy: p, version }) => `<tr><td>${h(p.code)}</td><td><a href="#/p/${h(p.code)}">${h(p.title)}</a></td><td>${p.sections.length}</td><td>v${version}</td>
      <td>${p.reviewDate ? `${h(p.reviewDate)}${p.reviewDate < today ? ' <span class="badge overdue">Overdue</span>' : ''}` : '<span class="muted">Not set</span>'}</td></tr>`).join('')}</table>
    <p class="small muted">These are fictional sample policies for a fictional care home, written for this demo.</p></section>`;
}

function policyView(code: string, params: URLSearchParams): string {
  const d = docs.find(x => x.policy.code === code.toUpperCase());
  if (!d) return '<section class="card">That policy was not found.</section>';
  const p = d.policy, hl = params.get('hl') ?? undefined, target = params.get('s');
  const old = oldVersions.filter(v => v.code === p.code).sort((a, b) => b.version - a.version);
  return `<p><a href="#/policies">← All policies</a></p><section class="card"><h3>${h(p.title)}</h3>
    <p class="small muted">Version ${d.version} · updated ${h(d.updated)} · next review ${p.reviewDate ? h(p.reviewDate) : 'not set'}${p.reviewDate && p.reviewDate < today ? ' <span class="badge overdue">Overdue</span>' : ''}</p>
    ${p.sections.map(s => `<div class="section${s.ref === target ? ' target' : ''}" id="${h(s.ref)}"><h3>${h(s.heading)} <span class="ref">${h(s.ref)}</span></h3>${highlightQuote(s.body, hl)}</div>`).join('')}</section>
    ${old.length ? `<section class="card"><h3>Earlier versions</h3><ul class="plain">${old.map(v => `<li><a href="#/v/${h(v.code)}-${v.version}">Version ${v.version}</a> <span class="small muted">in use ${h(v.from)} to ${h(v.to)}</span></li>`).join('')}</ul></section>` : ''}`;
}

function oldVersionView(key: string): string {
  const [code, n] = key.split('-');
  const v = oldVersions.find(x => x.code === code && x.version === Number(n));
  if (!v) return '<section class="card">That version was not found.</section>';
  return `<p><a href="#/p/${h(code)}">← Current version</a></p><section class="card"><div class="old">This is version ${v.version}, which was in use from ${h(v.from)} to ${h(v.to)}. It is no longer used for answers.</div>${textHtml(v.text.replace(/^#{1,2}\s+/gm, ''))}</section>`;
}

function addView(): string {
  return `<section class="card"><h3>Add or update a policy</h3>
    <p class="muted">Choose a PDF, Word (.docx), .md or .txt file, or paste the text. Numbered headings (for example "3. Recording") become sections that answers can point to. A policy with the same code is saved as a new version, and the old one is kept. In this demo, changes last until you close the page.</p>
    <form id="addForm"><label>File <span class="hint">.pdf, .docx, .md or .txt</span><input id="file" type="file" accept=".pdf,.docx,.md,.txt"></label>
    <p class="small muted" id="fileNote"></p>
    <div class="grid2"><label>Title <span class="hint">only if the file has no title</span><input id="title" maxlength="120"></label>
    <label>Next review date<input id="review" type="date"></label></div>
    <label>Policy text<textarea id="text" rows="12" required placeholder="# Lone Working Policy&#10;&#10;## 1. Night checks&#10;Staff working alone at night must phone the on-call manager every 2 hours."></textarea></label>
    <button type="submit">Add policy</button></form></section>`;
}

function evalsView(): string {
  const rows = evalRun?.results ?? [];
  const m = rows.length ? summarise(rows) : null;
  const pct = (v: number | null) => (v === null ? '–' : `${Math.round(v * 100)}%`);
  const running = evalRun?.running;
  const avg = rows.length ? Math.round(rows.reduce((a, r) => a + r.ms, 0) / rows.length) : 0;
  return `<section class="card"><h3>Evals: ${EVAL_CASES.length} questions with known answers</h3>
    <p class="muted">Each question has the policy section that answers it and the facts the answer must include. Some aren't covered by the policies at all, some try to override the instructions, and some need a safety warning. Running them scores the search and the answers, so any change to the prompt or the search can be checked before it goes live.</p>
    <div class="buttons"><button id="runEvals" ${running ? 'disabled' : ''}>${running ? `Running… ${rows.length}/${EVAL_CASES.length}` : `Run evals${llm ? ' with live AI' : ''}`}</button>
    ${running ? '<button class="ghost" id="stopEvals">Stop</button>' : ''}
    <span class="small muted">${llm ? `This makes up to ${EVAL_CASES.length} AI calls and takes a minute or two.` : 'Live AI is off, so this scores the search and the closest-text answers.'}</span></div></section>
    ${m ? `<section class="card"><h3>Scores <span class="small muted">${h(evalRun!.mode)}</span></h3><table>${Object.entries(m).map(([k, v]) => `<tr><td>${h(k)}</td><td><b>${pct(v)}</b></td></tr>`).join('')}
      <tr><td>Citations removed by the checks</td><td><b>${rows.reduce((a, r) => a + r.removed, 0)}</b></td></tr>
      <tr><td>Average time per question</td><td><b>${avg} ms</b></td></tr></table></section>
    <section class="card"><h3>Each question</h3><table><tr><th></th><th>Question</th><th>Result</th><th>Problems</th></tr>
    ${rows.map(r => `<tr><td>${r.problems.length ? '<span class="failx">✗</span>' : '<span class="pass">✓</span>'}</td><td>${h(r.question)}</td><td>${h(r.status.replace('_', ' '))}${r.cited.length ? ` · ${h(r.cited.join(', '))}` : ''}</td><td class="small">${h(r.problems.join('; '))}</td></tr>`).join('')}</table></section>` : ''}`;
}

function dataView(): string {
  const n = history.length;
  const pct = (k: Result['status']) => (n ? Math.round((100 * history.filter(x => x.status === k).length) / n) : 0);
  const up = history.filter(x => x.feedback === 'up').length, down = history.filter(x => x.feedback === 'down').length;
  const ms = history.map(x => x.ms).sort((a, b) => a - b);
  const avg = ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : 0;
  const p95 = ms.length ? ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))] : 0;
  const gaps = openGaps();
  const counts = new Map<string, number>();
  history.forEach(x => x.citations.forEach(c => counts.set(c.ref, (counts.get(c.ref) ?? 0) + 1)));
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5);
  return `<div class="kpis"><div><b>${n}</b>questions asked</div><div><b>${pct('answered')}%</b>answered</div><div><b>${pct('not_covered')}%</b>not covered</div><div><b>${up}/${up + down}</b>marked helpful</div></div>
    <div class="kpis"><div><b>${avg} ms</b>average response</div><div><b>${p95} ms</b>slowest 5% (p95)</div><div><b>${history.filter(x => x.mode === 'ai' && x.status !== 'not_covered').length}</b>AI answers</div><div><b>–</b>AI cost (the full app works it out from token counts)</div></div>
    <section class="card"><h3>Questions the policies don't cover</h3><p class="small muted">Most asked first. Answer one and it's added to a policy, then checked; it comes off the list once the app can answer it.</p>
    ${gaps.length ? `<table><tr><th>Question</th><th>Asked</th><th></th></tr>${gaps.map(g => `<tr><td>${h(g.question)}</td><td>${g.times} time${g.times === 1 ? '' : 's'}</td><td><a class="btnlink" href="#/answer?q=${encodeURIComponent(g.question)}">Answer it</a></td></tr>`).join('')}</table>` : '<p class="muted">None yet. Try asking something the policies don\'t cover, like "Can I park in the staff car park overnight?"</p>'}</section>
    ${answered.length ? `<section class="card"><h3>Recently answered</h3><table>${[...answered].reverse().map(a => `<tr><td>${h(a.question)}</td><td><a href="${h(link(a.ref))}">${h(a.ref)}</a></td><td>${a.verified ? '<span class="badge green">Checked: now answered</span>' : '<span class="badge amber">Saved, still not answered</span>'}</td></tr>`).join('')}</table></section>` : ''}
    <section class="card"><h3>Most used sections</h3>${top.length ? `<ul class="plain">${top.map(([ref, c]) => `<li><a href="${h(link(ref))}">${h(ref)}</a>: ${c}</li>`).join('')}</ul>` : '<p class="muted">None yet.</p>'}
    <p class="small muted">Answers hidden because they couldn't be checked: ${history.filter(x => x.status === 'unverified').length}. Citations removed by the checks: ${history.reduce((a, x) => a + x.removed, 0)}. This demo counts this visit only; the full app keeps it in the database, by person.</p></section>`;
}

/** Uncovered questions, grouped so the same question counts once, most asked first; answered ones drop off. */
function openGaps() {
  const groups = new Map<string, { question: string; times: number; last: number }>();
  for (const x of history) {
    if (x.status !== 'not_covered' || x.answer === OFF_TOPIC) continue;
    const k = questionKey(x.question), g = groups.get(k);
    groups.set(k, { question: x.question, times: (g?.times ?? 0) + 1, last: x.at });
  }
  return [...groups].filter(([k, g]) => !answered.some(a => a.key === k && a.verified && a.at >= g.last))
    .map(([, g]) => g).sort((a, b) => b.times - a.times || b.last - a.last);
}

function answerView(params: URLSearchParams): string {
  const q = params.get('q') ?? '';
  if (check) {
    const r = check; check = null;
    return `<p><a href="#/data">← Back to the Data page</a></p><h3 style="margin:4px 0 10px">The check: the question asked again</h3>${resultHtml(r, link)}`;
  }
  if (!q) return '<section class="card">Choose a question on the Data page.</section>';
  const hasFaq = docs.some(d => d.policy.code === FAQ_CODE);
  return `<p><a href="#/data">← Back to the Data page</a></p><section class="card"><h3>Answer a question the policies don't cover</h3>
    <p class="q" style="font-size:16px;font-weight:600">“${h(q)}”</p>
    <p class="muted">Your answer is added to a policy as a new section and saved as a new version, so the change is on record. The app then asks the question again to check it can answer it before taking it off the list.</p>
    <form id="answerForm"><div class="grid2"><label>Add it to<select id="acode">${hasFaq ? '' : `<option value="${FAQ_CODE}">Staff FAQ (new)</option>`}${docs.map(d => `<option value="${h(d.policy.code)}"${d.policy.code === FAQ_CODE ? ' selected' : ''}>${h(d.policy.code)} · ${h(d.policy.title)}</option>`).join('')}</select></label>
    <label>Section heading<input id="aheading" required maxlength="120" value="${h(suggestHeading(q))}"></label></div>
    <label>The answer <span class="hint">write it as the policy should say it</span><textarea id="aanswer" rows="5" required maxlength="5000" placeholder="e.g. Staff may leave their cars in bay C overnight. Tell reception your registration number."></textarea></label>
    <button id="answerBtn" type="submit">Save and check</button></form></section>`;
}

// ---------------- actions ----------------

async function doAsk(q: string) {
  if (busy || !q.trim()) return;
  busy = true; render();
  try {
    current = await ask(q, { searcher: store, llm, org: ORG, history: thread });
    current.citations.forEach(c => { c.version = versionOf(c.ref.split('-')[0]); });
    history.push({ ...current, at: Date.now() });
    thread = [...thread, { question: current.question, answer: current.answer }].slice(-4);
  } catch (e) { flash = [(e as Error).message || 'Something went wrong.', 'err']; }
  busy = false; render();
}

/** Saves a policy, keeping the old text as a numbered version. Returns the new version number. */
function savePolicy(p: Policy, text: string): number {
  const i = docs.findIndex(x => x.policy.code === p.code);
  let version = 1;
  if (i >= 0) {
    const old = docs[i];
    oldVersions.push({ code: p.code, title: old.policy.title, version: old.version, text: old.text, from: old.updated, to: today });
    version = old.version + 1;
    docs[i] = { policy: p, version, updated: today, text };
  } else docs.push({ policy: p, version, updated: today, text });
  store.add(p);
  return version;
}

async function answerGap(q: string, code: string, heading: string, answer: string) {
  if (!heading.trim() || !answer.trim()) { flash = ['Add a heading and the answer.', 'err']; render(); return; }
  const btn = $<HTMLButtonElement>('#answerBtn'); if (btn) { btn.disabled = true; btn.textContent = 'Saving and checking…'; }
  const current = docs.find(d => d.policy.code === code)?.text ?? (code === FAQ_CODE ? faqMarkdown(ORG) : '');
  const { markdown, ref } = addAnswerSection(current, heading, answer);
  const p = parsePolicy(markdown);
  const version = savePolicy(p, markdown);
  try {
    const r = await ask(q, { searcher: store, llm, org: ORG });
    r.citations.forEach(c => { c.version = versionOf(c.ref.split('-')[0]); });
    const ok = answeredFrom(r, p.code, ref);
    answered.push({ key: questionKey(q), question: q, ref, verified: ok, at: Date.now() });
    check = r;
    flash = [ok ? `Added to ${p.title} as ${ref} (version ${version}). Checked: the app now answers this question, so it's off the list.`
      : `Added to ${p.title} as ${ref} (version ${version}), but the app still couldn't answer the question from it, so it stays on the list. Try using the words staff used in the question, in the heading or the answer.`, ok ? 'ok' : 'err'];
  } catch (e) { flash = [(e as Error).message, 'err']; }
  render();
}

function addPolicy(text: string, title: string, review: string) {
  const p = parsePolicy(title && !/^#\s/m.test(text) ? `# ${title}\n\n${text}` : text, title || 'Untitled policy');
  if (!p.sections.length) { flash = ['That document has no text in it.', 'err']; render(); return; }
  if (/^\d{4}-\d{2}-\d{2}$/.test(review)) p.reviewDate = review;
  const version = savePolicy(p, text);
  flash = [`${version > 1 ? `Updated "${p.title}" to version ${version}` : `Added "${p.title}"`} with ${p.sections.length} section${p.sections.length === 1 ? '' : 's'}. You can ask questions about it now.`, 'ok'];
  // Changing the address redraws the page (with the message); if it's already there, redraw now
  const target = `#/p/${p.code}`;
  if (location.hash === target) render(); else location.hash = target;
}

async function readFile(file: File): Promise<string> {
  if (!SUPPORTED.test(file.name)) throw new Error('Choose a .pdf, .docx, .md or .txt file.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (/\.pdf$/i.test(file.name)) return pdfToMarkdown(await pdfLines(bytes));
  if (/\.docx$/i.test(file.name)) return wordHtmlToMarkdown((await mammoth.convertToHtml({ arrayBuffer: bytes.buffer }, { styleMap: WORD_STYLE_MAP })).value);
  return new TextDecoder().decode(bytes);
}

function wire() {
  $('#askForm')?.addEventListener('submit', e => { e.preventDefault(); doAsk($<HTMLTextAreaElement>('#q')!.value); });
  $('#newQ')?.addEventListener('click', e => {
    // Already on the Ask page, so the address doesn't change: clear the conversation and redraw here
    e.preventDefault();
    thread = []; current = null;
    if (location.hash && location.hash !== '#/') location.hash = '#/'; else render();
    $<HTMLTextAreaElement>('#q')?.focus();
  });
  document.querySelectorAll<HTMLButtonElement>('[data-example]').forEach(b => b.onclick = () => doAsk(b.dataset.example!));
  document.querySelectorAll<HTMLButtonElement>('[data-fb]').forEach(b => b.onclick = () => {
    const last = history[history.length - 1];
    if (last) last.feedback = b.dataset.fb as 'up' | 'down';
    flash = ['Thanks for the feedback.', 'ok']; render();
  });
  $<HTMLInputElement>('#file')?.addEventListener('change', async e => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (!f) return;
    const note = $('#fileNote')!;
    note.textContent = `Reading ${f.name}…`;
    try { $<HTMLTextAreaElement>('#text')!.value = await readFile(f); note.textContent = `Read ${f.name}. Check the text below, then press Add policy.`; }
    catch (err) { note.textContent = (err as Error).message; }
  });
  $('#addForm')?.addEventListener('submit', e => {
    e.preventDefault();
    addPolicy($<HTMLTextAreaElement>('#text')!.value.trim(), $<HTMLInputElement>('#title')!.value.trim(), $<HTMLInputElement>('#review')!.value);
  });
  $('#answerForm')?.addEventListener('submit', e => {
    e.preventDefault();
    answerGap(route().params.get('q') ?? '', $<HTMLSelectElement>('#acode')!.value, $<HTMLInputElement>('#aheading')!.value, $<HTMLTextAreaElement>('#aanswer')!.value);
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

document.body.insertAdjacentHTML('beforeend', `<dialog id="how">${HOW_IT_WORKS}<p class="small muted">This demo searches in the browser and keeps changes until you close the page. The full app (on GitHub) stores the policies in PostgreSQL, searches them with full-text search plus pgvector, and has real staff and manager accounts.</p><form method="dialog"><button>Close</button></form></dialog>`);
$('#howBtn')!.onclick = e => { e.preventDefault(); ($('#how') as HTMLDialogElement).showModal(); };
document.querySelectorAll<HTMLButtonElement>('[data-role]').forEach(b => b.onclick = () => { role = b.dataset.role as typeof role; render(); });
window.addEventListener('hashchange', () => { if (route().path === '/' && !current) thread = []; render(); });
render();

// Live AI comes from the page's Claude capability when it's opened on claude.ai
(async () => {
  try {
    const sample = window.claude ? await window.claude.use('sample') : null;
    if (sample) {
      llm = { complete: async (system, user) => ({ text: (await sample(`${system}\n\n${user}`, { modelTier: 'default' })).text as string }) };
      render();
    }
  } catch { llm = null; }
})();
