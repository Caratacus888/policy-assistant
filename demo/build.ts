// npm run build:demo — bundles the demo and the shared core into one HTML file: demo/index.html
import { build } from 'esbuild';
import { readFile, readdir, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const files = (await readdir(new URL('policies/', root))).filter(f => /\.(md|txt)$/.test(f)).sort();
const policies = await Promise.all(files.map(f => readFile(new URL(`policies/${f}`, root), 'utf8')));
const { cases } = JSON.parse(await readFile(new URL('evals/questions.json', root), 'utf8'));

const out = await build({
  entryPoints: [new URL('demo/main.ts', root).pathname],
  bundle: true, write: false, format: 'iife', target: 'es2020', minify: true, platform: 'browser',
  define: { POLICY_FILES: JSON.stringify(policies), EVAL_CASES: JSON.stringify(cases) },
});
const js = out.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const css = await readFile(new URL('public/style.css', root), 'utf8');
const html = (await readFile(new URL('demo/template.html', root), 'utf8'))
  .replace('/*CSS*/', () => css)
  .replace('/*JS*/', () => js);
await writeFile(new URL('demo/index.html', root), html);
console.log(`built demo/index.html (${Math.round(html.length / 1024)} KB)`);
