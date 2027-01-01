// Opens the real page files in a browser, signed in as a made-up person, against the throwaway database. The addresses
// the pages normally use never leave this computer: page files come from this folder, the Supabase library from npm,
// and every call to the live project's address is answered by the stand-in in lib.mjs.
import { readFileSync, existsSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { need, ROOT, world } from './lib.mjs';

const LIVE = readFileSync(join(ROOT, 'config.js'), 'utf8').match(/supabaseUrl:\s*"https:\/\/([^".]+)\.supabase\.co"/)[1];
const UMD = readFileSync(join(dirname(need.resolve('@supabase/supabase-js/package.json')), 'dist/umd/supabase.js'), 'utf8');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
let browser;
export const closeBrowser = async () => { if (browser) await browser.close(); browser = null; };

// functions: { slug: async (body, request) => Response } or a handler from loadFunction. onDb can hold or break one call.
export async function openPage(db, who, path, { functions = {}, onDb = null, services = {}, auth = null, signedIn = true, timezoneId = 'America/Chicago', now = null } = {}) {
  browser ||= await need('playwright').chromium.launch();
  const ctx = await browser.newContext({ timezoneId, viewport: { width: 1200, height: 900 } });
  const net = world(db, services, onDb), errors = [], calls = [];
  await ctx.route('**/*', async (route) => {
    const r = route.request(), u = new URL(r.url());
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', 'access-control-expose-headers': '*' };
    try {
      if (u.host === 'hub.test') {
        let f = join(ROOT, decodeURIComponent(u.pathname)); if (u.pathname.endsWith('/')) f = join(f, 'index.html');
        return existsSync(f) ? await route.fulfill({ body: readFileSync(f), contentType: TYPES[extname(f)] || 'application/octet-stream' }) : await route.fulfill({ status: 404 });
      }
      if (/supabase-js/.test(u.pathname)) return await route.fulfill({ body: UMD, contentType: 'text/javascript' });
      if (u.host !== `${LIVE}.supabase.co`) return await route.abort();
      if (r.method() === 'OPTIONS') return await route.fulfill({ status: 204, headers: cors });
      const headers = await r.allHeaders(); for (const k of Object.keys(headers)) if (k.startsWith(':')) delete headers[k];
      const body = r.postData(), slug = u.pathname.match(/^\/functions\/v1\/([\w-]+)/)?.[1];
      if (slug) calls.push({ slug, body: body ? JSON.parse(body) : null });
      const req = () => new Request('https://sb.test' + u.pathname + u.search, { method: r.method(), headers, body: body || undefined });
      const res = slug ? await (functions[slug] || (async () => Response.json({ error: 'not pretended' }, { status: 500 })))(req())
        : auth && u.pathname.startsWith('/auth/v1/') ? await auth(req(), u) : await net(req());
      await route.fulfill({ status: res.status, headers: { ...Object.fromEntries(res.headers), ...cors }, body: Buffer.from(await res.arrayBuffer()) });
    } catch (e) { await route.abort().catch(() => {}); if (!/closed/.test(e.message)) errors.push('route ' + e.message); }
  });
  if (signedIn) await ctx.addInitScript(([k, v]) => { if (location.host === 'hub.test') localStorage.setItem(k, v); }, [`sb-${LIVE}-auth-token`, JSON.stringify(session(who))]);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  if (now) await page.clock.setFixedTime(new Date(now));
  await page.goto('http://hub.test/' + path);
  const js = (fn, arg) => page.evaluate(fn, arg);
  const until = async (fn, arg) => { try { await page.waitForFunction(fn, arg, { timeout: 5000 }); return true; } catch { return false; } };
  const toast = () => js(() => { const t = document.getElementById('toast'); return t && !t.hidden ? t.textContent : ''; });
  return { page, js, until, toast, errors, calls, close: () => ctx.close() };
}
export const session = (who) => ({ access_token: who.jwt, refresh_token: 'r', token_type: 'bearer', expires_in: 1e8, expires_at: 4102444800,
  user: { id: who.id, aud: 'authenticated', role: 'authenticated', email: 'x@test.example', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z', factors: [{ id: 'f1', factor_type: 'totp', status: 'verified', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }] } });
