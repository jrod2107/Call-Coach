// Scores saved trials: node ops/agent-evals/score.mjs <out folder> [more folders]
import fs from 'node:fs'; import path from 'node:path';
import { TASKS, QUIZ } from './tasks.mjs';
const rows = process.argv.slice(2).flatMap((d) => fs.readdirSync(path.join(d, 'results')).map((f) => ({ d, ...JSON.parse(fs.readFileSync(path.join(d, 'results', f), 'utf8')) })));
// Two-sided Fisher exact test: how likely a gap this big is by luck alone.
const lf = (n) => { let s = 0; for (let i = 2; i <= n; i++) s += Math.log(i); return s; };
export function fisher(a, n1, b, n2) { const k = a + b, N = n1 + n2, p = (x) => Math.exp(lf(n1) - lf(x) - lf(n1 - x) + lf(n2) - lf(k - x) - lf(n2 - k + x) - lf(N) + lf(k) + lf(N - k)); const p0 = p(a); let s = 0; for (let x = Math.max(0, k - n2); x <= Math.min(k, n1); x++) if (p(x) <= p0 * (1 + 1e-9)) s += p(x); return Math.min(1, s); }
const ctx = (r) => { const dir = path.join(r.d, 'runs', r.id); return { ...r, added: r.diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)).join('\n'),
  read: (p) => { try { return fs.readFileSync(path.join(dir, p), 'utf8'); } catch { return ''; } }, treeHas: (s) => r.diff.includes(s) }; };
const arms = [...new Set(rows.map((r) => r.arm))], out = {};
const add = (key, arm, pass) => { const c = ((out[key] ||= {})[arm] ||= [0, 0]); c[0] += pass ? 1 : 0; c[1]++; };
for (const r of rows) {
  if (!r.ok) { console.log('left out, did not finish:', r.id); continue; }
  if (r.task === 'quiz') { const parts = r.answer.split(/^\s*\**(?=\d+\.)/m); QUIZ.forEach(([k, , re], i) => { const a = parts.find((p) => p.startsWith(`${i + 1}.`)) || ''; add('fact:' + k, r.arm, re.test(a.replace(/^\d+\./, '')) && !/not found/i.test(a)); }); }
  else add(r.task, r.arm, !!TASKS[r.task].score(ctx(r)));
}
const base = arms.includes('full') ? 'full' : arms[0];
console.log(['task', ...arms, ...arms.filter((a) => a !== base).map((a) => `p(${a} vs ${base})`)].join('\t'));
for (const [k, v] of Object.entries(out)) console.log([k, ...arms.map((a) => (v[a] ? v[a].join('/') : '-')), ...arms.filter((a) => a !== base).map((a) => (v[a] && v[base] ? fisher(...v[a], ...v[base]).toFixed(3) : '-'))].join('\t'));
console.log('cost', '$' + rows.reduce((s, r) => s + r.cost, 0).toFixed(2), 'runs', rows.length);
