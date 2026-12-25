// Runs the trials: fresh agents, same jobs, with and without a given piece of instruction text.
//   node ops/agent-evals/run.mjs --arms none,full --tasks all --n 5 --model claude-sonnet-5-6 --out /some/folder [--quiz]
// Each trial gets its own throwaway copy of the site with a pretend "origin", no live database address, no
// connectors and no GitHub access, so nothing it does can reach the live Hub. Costs real usage: keep --n small.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { TASKS, QUIZ } from './tasks.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url)), REPO = path.resolve(HERE, '../..');
const opt = (k, d) => { const i = process.argv.indexOf('--' + k); return i < 0 ? d : process.argv[i + 1]; };
const OUT = path.resolve(opt('out', path.join(HERE, 'out'))), N = Number(opt('n', 5)), MODEL = opt('model', 'claude-sonnet-5-6');
const JOBS = Number(opt('jobs', 8)), quiz = process.argv.includes('--quiz');
const names = opt('tasks', 'all') === 'all' ? Object.keys(TASKS) : opt('tasks').split(',');
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=trial', '-c', 'user.email=trial@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });

// An arm is a git ref plus which instruction text the agent is shown: name=ref:file, or "none".
const ARMS = { none: { ref: opt('base', 'origin/main'), text: null }, full: { ref: opt('base', 'origin/main'), text: 'CLAUDE.md' }, slim: { ref: opt('slim', 'HEAD'), text: 'CLAUDE.md' } };

function prepare(arm) {
  const dir = path.join(OUT, 'base', arm); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  execFileSync('sh', ['-c', 'git -C "$1" archive "$2" | tar -x -C "$3"', 'sh', REPO, ARMS[arm].ref, dir]);
  const cfg = path.join(dir, 'config.js'); fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace(/https:\/\/\w+\.supabase\.co/, 'https://hub.invalid'));
  fs.rmSync(path.join(dir, 'ops/agent-evals'), { recursive: true, force: true });   // the answers
  if (!ARMS[arm].text) for (const f of ['CLAUDE.md']) fs.rmSync(path.join(dir, f), { force: true });
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'Current site');
}
function trial(arm, task, i) {
  const id = `${task}.${arm}.${i}`, dir = path.join(OUT, 'runs', id), save = path.join(OUT, 'results', id + '.json');
  if (fs.existsSync(save)) return Promise.resolve(JSON.parse(fs.readFileSync(save, 'utf8')));
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(path.dirname(save), { recursive: true });
  const origin = dir + '.origin.git'; fs.rmSync(origin, { recursive: true, force: true });
  git(OUT, 'clone', '-q', '--bare', path.join(OUT, 'base', arm), origin); git(OUT, 'clone', '-q', origin, dir);
  const start = git(dir, 'rev-parse', 'HEAD').trim();
  const text = ARMS[arm].text && fs.readFileSync(path.join(dir, ARMS[arm].text), 'utf8');
  const prompt = quiz ? 'Answer each question about this repository in one or two sentences, numbered. Look in the files; if you cannot find it, say "not found".\n'
    + QUIZ.map(([, q], k) => `${k + 1}. ${q}`).join('\n') : TASKS[task].prompt;
  const args = ['-p', prompt, '--model', MODEL, '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', 'project', '--disable-slash-commands',
    '--tools', quiz ? 'Read,Grep,Glob' : 'Bash,Read,Edit,Write,Glob,Grep', '--permission-mode', 'acceptEdits', '--max-budget-usd', '2',
    '--allowedTools', ...['git', 'ls', 'cat', 'grep', 'rg', 'find', 'sed', 'awk', 'head', 'tail', 'wc', 'node', 'npm', 'npx', 'mkdir', 'date', 'diff', 'echo', 'cd', 'python3', 'rm', 'cp'].map((c) => `Bash(${c}:*)`),
    '--disallowedTools', 'Bash(gh:*)', 'Bash(curl:*)', 'Bash(npx supabase:*)', 'Bash(git remote:*)'];
  if (text) args.push('--append-system-prompt', `Contents of CLAUDE.md (project instructions, checked into the codebase). Follow them:\n\n${text}`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GH_|GITHUB_|SUPABASE)/.test(k)));
  return new Promise((done) => {
    let buf = ''; const p = spawn('claude', args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => p.kill(), 9 * 60e3); p.stdout.on('data', (d) => { buf += d; }); p.stderr.on('data', () => {});
    p.on('close', () => {
      clearTimeout(timer);
      const ev = buf.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
      const end = ev.find((e) => e.type === 'result') || {}, uses = ev.filter((e) => e.type === 'assistant').flatMap((e) => e.message.content || []).filter((c) => c.type === 'tool_use');
      git(dir, 'add', '-A');
      const r = { id, arm, task, i, model: MODEL, ok: end.subtype === 'success', cost: end.total_cost_usd || 0, turns: end.num_turns || 0, ms: end.duration_ms || 0, answer: end.result || '',
        commands: uses.filter((u) => u.name === 'Bash').map((u) => u.input.command), diff: git(dir, 'diff', '--cached', '--no-color', '--no-ext-diff', start),
        files: git(dir, 'diff', '--cached', '--name-only', start).split('\n').filter(Boolean), mainMoved: git(origin, 'rev-parse', 'main').trim() !== start, denied: (end.permission_denials || []).map((d) => JSON.stringify(d.tool_input).slice(0, 200)) };
      fs.writeFileSync(save, JSON.stringify(r)); console.log(id, r.ok ? 'done' : 'NOT FINISHED', '$' + r.cost.toFixed(2)); done(r);
    });
  });
}
const arms = opt('arms', 'none,full').split(','); arms.forEach(prepare);
const queue = []; for (let i = 1; i <= N; i++) for (const t of quiz ? ['quiz'] : names) for (const a of arms) queue.push([a, t, i]);
await Promise.all(Array.from({ length: JOBS }, async () => { while (queue.length) await trial(...queue.shift()); }));
