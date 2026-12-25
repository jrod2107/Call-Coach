import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// HCP proxy for the City Appliance intake tool.
// The HCP API key lives ONLY here, as the HCP_API_KEY secret.
// verify_jwt=true plus isStaff(): only signed-in csr/admin profiles that entered their 6-digit code can call this function.
// Request/response shapes verified against docs.housecallpro.com (2026-11-08):
//   money fields (unit_price, unit_cost) are in CENTS.

const HCP_BASE = "https://api.housecallpro.com";

const ALLOWED_ORIGINS = [
  "https://jrod2107.github.io",
  "http://localhost:8000",
  "http://localhost:5173",
];

function cors(origin: string | null) {
  const o = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": o,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}

async function hcp(path: string, init: RequestInit = {}) {
  const key = Deno.env.get("HCP_API_KEY");
  if (!key) {
    return { status: 500, body: { error: "HCP_API_KEY secret is not set. Add it in Supabase: Edge Functions settings, secret name HCP_API_KEY." } };
  }
  const res = await fetch(HCP_BASE + path, {
    ...init,
    headers: {
      "Authorization": `Token ${key}`,
      "Accept": "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers || {}),
    },
  });
  let body: unknown = null;
  const text = await res.text();
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  if (res.status >= 400) body = { error: "HCP returned " + res.status, hcp_status: res.status, detail: body };
  return { status: res.status, body };
}

const id = (v: unknown) => encodeURIComponent(String(v || ""));

/* Job tags by name. Housecall Pro adds and removes job tags by tag id, so look the name up in the company's tag list
   (creating the tag when it is new), then add it to or remove it from the job. Used when a work order's job, made
   before the tenant was reached, is filled in later by the intake. */
async function tagIds(names: string[], create: boolean) {
  const want = new Map(names.map((n) => [n.trim().toLowerCase(), n.trim()]).filter(([k]) => k));
  const found = new Map<string, string>();
  for (let page = 1; page <= 5 && found.size < want.size; page++) {
    const r = await hcp(`/tags?page_size=200&page=${page}`);
    if (r.status !== 200) return { error: r };
    const b = r.body as { tags?: { id: string; name: string }[]; total_pages?: number };
    for (const t of b.tags || []) { const k = String(t.name || "").trim().toLowerCase(); if (want.has(k) && !found.has(k)) found.set(k, t.id); }
    if (!b.total_pages || page >= b.total_pages) break;
  }
  if (create) {
    for (const [k, n] of want) {
      if (found.has(k)) continue;
      const r = await hcp("/tags", { method: "POST", body: JSON.stringify({ name: n }) });
      const tid = (r.body as { id?: string })?.id;
      if (r.status >= 200 && r.status < 300 && tid) found.set(k, tid);
    }
  }
  return { found, want };
}
async function jobTags(jobId: unknown, names: unknown, remove: boolean) {
  let list = (Array.isArray(names) ? names : []).map((n) => String(n || "").slice(0, 60)).filter(Boolean).slice(0, 15);
  if (!jobId || !list.length) return { status: 400, body: { error: "job_id and tag names are needed" } };
  const jr = await hcp(`/jobs/${id(jobId)}`);
  if (jr.status !== 200) return jr;
  const have = new Set(((jr.body as { tags?: string[] })?.tags || []).map((x) => String(x).trim().toLowerCase()));
  list = list.filter((n) => remove ? have.has(n.trim().toLowerCase()) : !have.has(n.trim().toLowerCase()));
  if (!list.length) return { status: 200, body: { ok: true } };
  const t = await tagIds(list, !remove);
  if ("error" in t && t.error) return t.error;
  const { found, want } = t as { found: Map<string, string>; want: Map<string, string> };
  const failed: string[] = [];
  for (const [k, n] of want) {
    const tid = found.get(k);
    if (!tid) { if (!remove) failed.push(n); continue; }
    const r = remove
      ? await hcp(`/jobs/${id(jobId)}/tags/${id(tid)}`, { method: "DELETE" })
      : await hcp(`/jobs/${id(jobId)}/tags`, { method: "POST", body: JSON.stringify({ tag_id: tid }) });
    if (r.status >= 300 && !(remove && r.status === 404)) failed.push(n + " (" + r.status + ")");
  }
  return failed.length ? { status: 502, body: { error: "Some tags did not save: " + failed.join(", ") } } : { status: 200, body: { ok: true } };
}

/* ---------- making a job, once ----------
   Two people, a double press, or a retry after a lost answer must not make the same job twice. Each request is noted in
   hcp_job_requests under a fingerprint of its contents (no customer details are kept):
     asking   being made now
     made     here is the job; the same request within 15 minutes gets that job back
     unknown  Housecall Pro never answered, so the next try first looks among the customer's jobs
   job_fields is left out of the fingerprint because the intake page retries without it. See docs/state-machines.md. */
type Req = { key: string; state: string; hcp_job_id: string | null; asked_at: string };
type Job = Record<string, unknown>;
const ordered = (v: unknown): unknown => Array.isArray(v) ? v.map(ordered)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordered((v as Job)[k])])) : v;
async function requests(query: string, method: string, body?: unknown): Promise<Req[]> {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/hcp_job_requests${query}`, {
    method, headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json", Prefer: "return=representation,resolution=ignore-duplicates" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status >= 300) throw new Error(`job requests ${r.status}`);
  return await r.json();
}
const squash = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
async function makeJob(job: Job) {
  const { job_fields: _fields, ...same } = job;
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(ordered(same)))));
  const key = [...sum].map((b) => b.toString(16).padStart(2, "0")).join(""), mine = `?key=eq.${key}`;
  const say = (status: number, error: string) => ({ status, body: { error } });
  const BUSY = "This job is being made right now. Wait a minute, then try again.";
  const LOST = "Housecall Pro did not answer, so the job may have been made. Try again: the Hub looks for it first.";
  const asked = new Date().toISOString();
  try {
    if (!(await requests("", "POST", { key, state: "asking", asked_at: asked })).length) {
      const [was] = await requests(mine, "GET");
      if (!was) return say(409, BUSY);
      const age = Date.now() - Date.parse(was.asked_at);
      if (was.state === "made" && age < 15 * 60_000) {
        const r = await hcp(`/jobs/${id(was.hcp_job_id)}`);
        if (r.status !== 404) return r;                    // 404: deleted since, so make a new one
      }
      if (was.state === "asking" && age < 60_000) return say(409, BUSY);
      const took = await requests(`${mine}&state=eq.${was.state}&asked_at=eq.${encodeURIComponent(was.asked_at)}`, "PATCH", { state: "asking", hcp_job_id: null, asked_at: asked });
      if (!took.length) return say(409, BUSY);
      if (was.state !== "made") {
        const back = () => requests(mine, "PATCH", { state: "unknown", asked_at: was.asked_at });
        const r = await hcp(`/jobs?customer_id=${id(job.customer_id)}&page_size=20&sort_by=created_at&sort_direction=desc`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
        const list = r && r.status === 200 && (r.body as { jobs?: Job[] })?.jobs;
        if (!list) { await back(); return say(502, LOST); }
        const near = list.filter((j) => Math.abs(Date.parse(String(j.created_at)) - Date.parse(was.asked_at)) < 2 * 60_000);
        const notes = (j: Job) => (Array.isArray(j.notes) ? j.notes : []).map((n) => squash(n && typeof n === "object" ? (n as Job).content : n)).filter(Boolean);
        const found = near.find((j) => squash(job.notes) && notes(j).includes(squash(job.notes))) || near.find((j) => !notes(j).length || !squash(job.notes));
        if (found) { await requests(mine, "PATCH", { state: "made", hcp_job_id: String(found.id) }).catch(() => {}); return { status: 200, body: found }; }
      }
    }
  } catch (e) { console.error("job_create", (e as Error).message); return say(503, "The job was not made. Try again in a minute."); }

  const r = await hcp("/jobs", { method: "POST", body: JSON.stringify(job), signal: AbortSignal.timeout(45_000) }).catch(() => null);
  const made = r && r.status < 300 ? String((r.body as Job)?.id || "") : "";
  // Should one of these not save, the row stays "asking", and a try after a minute looks for the job first.
  if (made) await requests(mine, "PATCH", { state: "made", hcp_job_id: made }).catch(() => {});
  else if (r && r.status >= 400 && r.status < 500) await requests(mine, "DELETE").catch(() => {});
  else await requests(mine, "PATCH", { state: "unknown" }).catch(() => {});
  return r && (made || r.status >= 400 && r.status < 500) ? r : say(502, LOST);
}

/* ---------- staff check ----------
   verify_jwt alone lets the site's public (publishable) key through, so check
   here that the caller is a signed-in user whose profile role is csr or admin.
   Users can read their own profile row (RLS) but cannot change their role. */
const STAFF_ROLES = ["csr", "admin"];
const CODE_NEEDED = "You need your 6-digit sign-in code for this. Enter it on the Jobs page, then try again.";
/* Customer details also need two-step sign-in (the 6-digit code), the same rule the database uses for job data.
   The token was just checked by /auth/v1/user, so its "aal" claim can be trusted. */
function hasCode(jwt: string): boolean {
  try {
    const b = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(b + "=".repeat((4 - b.length % 4) % 4))).aal === "aal2";
  } catch { return false; }
}
async function isStaff(req: Request): Promise<"ok" | "nocode" | false> {
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!jwt.startsWith("eyJ")) return false; // publishable and secret keys are not user sessions
  const url = Deno.env.get("SUPABASE_URL"), anon = Deno.env.get("SUPABASE_ANON_KEY");
  if (!url || !anon) return false;
  const h = { Authorization: `Bearer ${jwt}`, apikey: anon };
  const u = await fetch(`${url}/auth/v1/user`, { headers: h });
  if (u.status !== 200) return false;
  const uid = String(((await u.json()) as Record<string, unknown>)?.id || "");
  if (!uid) return false;
  const p = await fetch(`${url}/rest/v1/profiles?id=eq.${encodeURIComponent(uid)}&select=role`, { headers: h });
  if (p.status !== 200) return false;
  const rows = (await p.json()) as Record<string, unknown>[];
  if (!(Array.isArray(rows) && rows.length === 1 && STAFF_ROLES.includes(String(rows[0].role)))) return false;
  return hasCode(jwt) ? "ok" : "nocode";
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  const headers = { ...cors(origin), "Content-Type": "application/json" };

  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(origin) });
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "POST only" }), { status: 405, headers });
  const staff = await isStaff(req);
  if (!staff) return new Response(JSON.stringify({ error: "Sign in with a City Appliance staff account." }), { status: 401, headers });
  if (staff === "nocode") return new Response(JSON.stringify({ error: CODE_NEEDED }), { status: 403, headers });

  let action = "", payload: Record<string, unknown> = {};
  try {
    const j = await req.json();
    action = String(j.action || "");
    payload = (j.payload || {}) as Record<string, unknown>;
  } catch {
    return new Response(JSON.stringify({ error: "bad json" }), { status: 400, headers });
  }

  let out;
  switch (action) {
    case "health": {
      const key_set = !!Deno.env.get("HCP_API_KEY");
      let hcp_status: number | null = null;
      let company: string | null = null;
      if (key_set) {
        const r = await hcp("/company");
        hcp_status = r.status;
        const b = r.body as Record<string, unknown> | null;
        if (r.status === 200 && b) company = String(b.name || b.company_name || "");
      }
      out = { status: 200, body: { ok: key_set && hcp_status === 200, key_set, hcp_status, company } };
      break;
    }
    case "customer_search": {
      const q = String(payload.q || "").trim();
      if (q.length < 3) { out = { status: 200, body: { customers: [] } }; break; }
      out = await hcp(`/customers?q=${encodeURIComponent(q)}&page_size=8`);
      break;
    }
    case "customer_jobs":
      out = await hcp(`/jobs?customer_id=${id(payload.customer_id)}&page_size=10&sort_by=created_at&sort_direction=desc`);
      break;
    case "customer_create":
      out = await hcp("/customers", { method: "POST", body: JSON.stringify(payload.customer || {}) });
      break;
    case "customer_update":
      out = await hcp(`/customers/${id(payload.customer_id)}`, { method: "PUT", body: JSON.stringify(payload.patch || {}) });
      break;
    case "address_create":
      out = await hcp(`/customers/${id(payload.customer_id)}/addresses`, { method: "POST", body: JSON.stringify(payload.address || {}) });
      break;
    case "job_create":
      out = await makeJob((payload.job || {}) as Job);
      break;
    case "job_note":
      out = await hcp(`/jobs/${id(payload.job_id)}/notes`, { method: "POST", body: JSON.stringify({ content: String(payload.content || "") }) });
      break;
    case "job_get":
      out = await hcp(`/jobs/${id(payload.job_id)}`);
      break;
    case "job_line_items":
      out = await hcp(`/jobs/${id(payload.job_id)}/line_items`);
      break;
    case "line_items_bulk":
      out = await hcp(`/jobs/${id(payload.job_id)}/line_items/bulk_update`, { method: "PUT", body: JSON.stringify({ line_items: payload.line_items || [], append_line_items: !!payload.append }) });
      break;
    case "pricebook_search":
      out = await hcp(`/api/price_book/services?q=${encodeURIComponent(String(payload.q || ""))}&page_size=25`);
      break;
    case "job_tags_add":
      out = await jobTags(payload.job_id, payload.names, false);
      break;
    case "job_tags_remove":
      out = await jobTags(payload.job_id, payload.names, true);
      break;
    case "lead_create":
      out = await hcp("/leads", { method: "POST", body: JSON.stringify(payload.lead || {}) });
      break;
    default:
      out = { status: 400, body: { error: "unknown action: " + action } };
  }

  return new Response(JSON.stringify(out.body), { status: out.status >= 200 && out.status < 300 ? 200 : out.status, headers });
});
