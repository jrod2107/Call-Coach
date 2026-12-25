// Checks the rules in rules.mjs against the files as they are now: node ops/checks/static.mjs
// known.json holds how many old breaks each file still has. The number may only go down; a new break always fails.
import { execFileSync } from 'node:child_process'; import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path'; import { fileURLToPath } from 'node:url'; import { RULES } from './rules.mjs';
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..'), KNOWN = join(ROOT, 'ops/checks/known.json');
export function realSite() {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter((f) => f && existsSync(join(ROOT, f)));
  const memo = new Map(); return { files, read: (f) => { if (!memo.has(f)) memo.set(f, files.includes(f) ? readFileSync(join(ROOT, f), 'utf8') : ''); return memo.get(f); } };
}
export function check(site, known) {
  const problems = [], now = {};
  for (const r of RULES) {
    const by = {}; for (const v of r.find(site)) (by[v.f] ||= []).push(v);
    for (const [f, list] of Object.entries(by)) { (now[r.id] ||= {})[f] = list.length; const had = known[r.id]?.[f] || 0; if (list.length > had) problems.push({ rule: r, f, list, had }); }
    for (const [f, had] of Object.entries(known[r.id] || {})) if ((by[f]?.length || 0) < had) problems.push({ rule: r, f, list: [], had, stale: by[f]?.length || 0 });
  }
  return { problems, now };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const known = existsSync(KNOWN) ? JSON.parse(readFileSync(KNOWN, 'utf8')) : {}, { problems, now } = check(realSite(), known);
  if (process.argv.includes('--write-known')) { writeFileSync(KNOWN, JSON.stringify(now, null, 1) + '\n'); console.log('known.json written'); process.exit(); }
  for (const p of problems) {
    if (p.stale !== undefined) { console.log(`${p.rule.id}  ${p.f}: down from ${p.had} to ${p.stale}. Lower the number in ops/checks/known.json.`); continue; }
    console.log(`\n${p.rule.id}  ${p.rule.say}${p.had ? ` (${p.had} old ones are known, now ${p.list.length})` : ''}`); for (const v of p.list) console.log(`  ${v.f}:${v.line}  ${v.why}`);
  }
  console.log(problems.length ? `\n${problems.length} problem(s).` : `${RULES.length} rules hold.`); process.exit(problems.length ? 1 : 0);
}
