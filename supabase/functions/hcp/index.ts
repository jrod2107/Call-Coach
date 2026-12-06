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
      out = await hcp("/jobs", { method: "POST", body: JSON.stringify(payload.job || {}) });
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
