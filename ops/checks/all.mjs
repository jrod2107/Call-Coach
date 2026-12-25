// Runs every check at once: npm test. Needs "npm ci", Postgres 14 or newer, and Chromium (npx playwright install chromium).
// One part only: node ops/checks/all.mjs static
import { spawn } from 'node:child_process'; import { existsSync, mkdtempSync, writeFileSync, cpSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join, dirname } from 'node:path'; import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..'), at = (f) => join(ROOT, f), tmp = mkdtempSync(join(tmpdir(), 'hub-check-'));
// The mail collector checks read a built copy of the collector that sits next to them.
const build = (from, format, to) => { const out = buildSync({ entryPoints: [at(from)], bundle: true, format, external: ['jsr:*'], write: false }).outputFiles[0].text; writeFileSync(join(tmp, to), out.replace(/^import "jsr:.*$/gm, '')); };
build('supabase/functions/work-order-collect/gmail.ts', 'cjs', 'gmail.cjs'); build('supabase/functions/work-order-collect/index.ts', 'esm', 'collect.mjs');
for (const f of ['gmail.test.cjs', 'work-order-collect.e2e.mjs']) cpSync(at('ops/tests/' + f), join(tmp, f));
const all = { static: at('ops/checks/static.mjs'), rules: at('ops/checks/rules.test.mjs'), behaviour: at('ops/checks/behaviour.test.mjs'), access: at('ops/checks/access.test.mjs'), pages: at('ops/checks/pages.test.mjs'), mail: join(tmp, 'gmail.test.cjs'), collector: join(tmp, 'work-order-collect.e2e.mjs'), states: at('ops/tests/states/run.mjs') };
const only = process.argv.slice(2), jobs = Object.entries(all).filter(([k, f]) => (!only.length || only.includes(k)) && existsSync(f));
const codes = await Promise.all(jobs.map(([k, f]) => new Promise((done) => { let out = ''; const p = spawn(process.execPath, [f], { cwd: ROOT }); p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('close', (c) => { const failed = c !== 0 || /\bFAIL(ED)?\b/.test(out); console.log(`${failed ? 'FAILED' : 'ok    '} ${k}\n${out.trim().replace(/^/gm, '         ')}`); done(failed); }); })));
process.exit(codes.some(Boolean) ? 1 : 0);
