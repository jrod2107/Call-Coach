// Runs every state test: node ops/tests/states/run.mjs
//
// From a folder that has these npm packages: pg, esbuild, playwright, @supabase/supabase-js@2.45.4. Postgres 14 or
// newer must be installed (set PG_BIN if its programs are somewhere unusual). Nothing touches the live site: each file
// starts its own throwaway database from base.sql and supabase/migrations, and Housecall Pro, Gmail and the rest are
// pretended. What the tests protect is written down in docs/state-machines.md.
//
//   guards.test.mjs      the rules the database keeps, tried as each kind of person
//   eod.test.mjs         sending and updating the End of day report
//   functions.test.mjs   mail collector, job copy, triage, making a job in Housecall Pro
//   pages.test.mjs       the pages in a real browser
//   job-statuses*.mjs    the status each job gets, and its pages
//   visit-results*.mjs   how each visit ended, why we went, the daily count, and its pages
//
// One file only: node ops/tests/states/run.mjs eod
// To see how things were before a migration: BEFORE=20261226 node ops/tests/states/guards.test.mjs
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url)), want = process.argv.slice(2);
const files = readdirSync(here).filter((f) => f.endsWith('.test.mjs') && (!want.length || want.some((w) => f.startsWith(w))));
if (!files.length) { console.log('No test file matches ' + want.join(', ')); process.exit(1); }
const codes = await Promise.all(files.map((f) => new Promise((done) => {
  const p = spawn(process.execPath, [join(here, f)], { cwd: process.cwd(), env: process.env }); let out = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => { const lines = out.trim().split('\n'); console.log(code ? out.trim() : lines[lines.length - 1]); done(code); });
})));
process.exit(codes.some(Boolean) ? 1 : 0);
