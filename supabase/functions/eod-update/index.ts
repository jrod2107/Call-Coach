import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// eod-update: updates one job on an end-of-day report that was already sent.
//
// The sent report stays as it was sent. An update is added on top of it:
// 1. Checks the caller: a signed-in staff profile (tech, csr or admin) that entered the 6-digit code (aal2).
// 2. Reads the job line and its report WITH THE CALLER'S OWN SIGN-IN, so the database rules decide what they may
//    see. The report must be the caller's own, and already sent.
// 3. Saves the update in eod_job_updates (a history) and changes the job line to the new result, payment and
//    office to-do, so the office summary shows where the job stands now.
// 4. Adds a new "Update" note to the job in Housecall Pro. The first note is not changed.
// 5. Posts the change to the Customer Watch team chat as a new message (job number and customer only: no phone
//    numbers, emails or addresses).
// Calling it with { update_id } retries whatever did not go through for that update.
//
// Secrets: HCP_API_KEY. The Customer Watch link is the CUSTOMER_WATCH_WEBHOOK_URL secret if set, otherwise the
// "customer_watch_webhook" row in collector_config. The service key only writes, after access was checked as the user.

const HCP_BASE = "https://api.housecallpro.com";
const ALLOWED_ORIGINS = ["https://jrod2107.github.io", "http://localhost:8000", "http://localhost:5173"];
const STAFF_ROLES = ["tech", "csr", "admin"];
const CODE_NEEDED = "You need your 6-digit sign-in code for this. Enter it on the Jobs page, then try again.";

type Row = Record<string, unknown>;

const OUTCOME: Record<string, string> = {
  fixed: "Fixed", needs_part: "Needs a part", return_visit: "Needs a return visit", quote_given: "Quote given, customer deciding",
  no_one_home: "No one home", declined: "Customer declined the repair", other: "Other",
};
const PAID: Record<string, string> = { yes: "Payment collected", no: "Payment NOT collected", not_due: "No payment due today" };

function cors(origin: string | null) {
  const o = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": o,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}

function claims(jwt: string): Row {
  try {
    const b = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(b + "=".repeat((4 - b.length % 4) % 4)));
  } catch { return {}; }
}

const URL_ = () => Deno.env.get("SUPABASE_URL") || "";
const ANON = () => Deno.env.get("SUPABASE_ANON_KEY") || "";
const SERVICE = () => Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const svcHeaders = () => ({ Authorization: `Bearer ${SERVICE()}`, apikey: SERVICE(), "Content-Type": "application/json" });

// A REST read as the signed-in user (database rules apply).
async function asUser(jwt: string, path: string): Promise<Row[]> {
  const r = await fetch(`${URL_()}/rest/v1/${path}`, { headers: { Authorization: `Bearer ${jwt}`, apikey: ANON() } });
  if (r.status !== 200) throw new Error(`read failed (${r.status})`);
  return await r.json();
}
// Writes with the service key: only after access was checked as the user.
async function patch(table: string, id: string, body: Row) {
  const r = await fetch(`${URL_()}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH", headers: { ...svcHeaders(), Prefer: "return=minimal" }, body: JSON.stringify(body),
  });
  if (r.status >= 300) throw new Error(`save failed (${r.status})`);
}
async function insert(table: string, body: Row): Promise<Row> {
  const r = await fetch(`${URL_()}/rest/v1/${table}`, {
    method: "POST", headers: { ...svcHeaders(), Prefer: "return=representation" }, body: JSON.stringify(body),
  });
  if (r.status >= 300) throw new Error(`save failed (${r.status})`);
  return ((await r.json()) as Row[])[0];
}

async function hcpNote(hcpJobId: string, content: string): Promise<string | null> {
  const key = Deno.env.get("HCP_API_KEY");
  if (!key) return "The Housecall Pro key is not set up.";
  const r = await fetch(`${HCP_BASE}/jobs/${encodeURIComponent(hcpJobId)}/notes`, {
    method: "POST",
    headers: { Authorization: `Token ${key}`, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
  if (r.status >= 300) return `Housecall Pro said ${r.status}.`;
  return null;
}

async function watchHook(): Promise<string> {
  const env = Deno.env.get("CUSTOMER_WATCH_WEBHOOK_URL");
  if (env) return env;
  const r = await fetch(`${URL_()}/rest/v1/collector_config?key=eq.customer_watch_webhook&select=value`, { headers: svcHeaders() });
  if (r.status !== 200) return "";
  const rows = (await r.json()) as Row[];
  return rows.length ? String(rows[0].value || "") : "";
}

const dayLabel = (d: string) =>
  new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const clean = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  const headers = { ...cors(origin), "Content-Type": "application/json" };
  const reply = (status: number, body: Row) => new Response(JSON.stringify(body), { status, headers });
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(origin) });
  if (req.method !== "POST") return reply(405, { error: "POST only" });

  // ---- who is calling
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!jwt.startsWith("eyJ")) return reply(401, { error: "Sign in with a City Appliance staff account." });
  const u = await fetch(`${URL_()}/auth/v1/user`, { headers: { Authorization: `Bearer ${jwt}`, apikey: ANON() } });
  if (u.status !== 200) return reply(401, { error: "Sign in with a City Appliance staff account." });
  const uid = String(((await u.json()) as Row).id || "");
  const prof = uid ? await asUser(jwt, `profiles?id=eq.${encodeURIComponent(uid)}&select=role,display_name,email`) : [];
  if (prof.length !== 1 || !STAFF_ROLES.includes(String(prof[0].role))) return reply(403, { error: "This account cannot update reports." });
  if (claims(jwt).aal !== "aal2") return reply(403, { error: CODE_NEEDED });

  let body: Row = {};
  try { body = (await req.json()) as Row; } catch { /* handled below */ }
  const isId = (v: unknown) => /^[0-9a-f-]{36}$/i.test(String(v || ""));

  try {
    // ---- a new update, or a retry of one that did not fully go through
    let upd: Row;
    if (isId(body.update_id)) {
      const ups = await asUser(jwt, `eod_job_updates?id=eq.${body.update_id}&select=*`);
      if (ups.length !== 1 || ups[0].user_id !== uid) return reply(403, { error: "You can only retry your own update." });
      upd = ups[0];
    } else {
      if (!isId(body.entry_id)) return reply(400, { error: "No job was named." });
      const outcome = String(body.outcome || ""), paid = String(body.paid || "");
      const note = clean(body.note, 4000), closeOut = clean(body.close_out, 1000);
      if (!OUTCOME[outcome]) return reply(400, { error: "Pick what happened." });
      if (!PAID[paid]) return reply(400, { error: "Pick the payment." });
      if (!note) return reply(400, { error: "Say what changed, so the office knows." });
      const ents = await asUser(jwt, `eod_job_entries?id=eq.${body.entry_id}&select=id,report_id,job_id`);
      if (ents.length !== 1) return reply(403, { error: "You cannot see this job line." });
      const reps = await asUser(jwt, `eod_reports?id=eq.${ents[0].report_id}&select=id,user_id,status`);
      if (reps.length !== 1 || reps[0].user_id !== uid) return reply(403, { error: "You can only update your own report." });
      if (reps[0].status !== "sent") return reply(400, { error: "This report is not sent yet. Change the job on the report itself." });
      upd = await insert("eod_job_updates", {
        entry_id: ents[0].id, report_id: ents[0].report_id, job_id: ents[0].job_id, user_id: uid,
        outcome, paid, note, close_out: closeOut,
      });
      // The job line now shows where the job stands. Its first Housecall Pro note stays as it was.
      await patch("eod_job_entries", String(ents[0].id), { outcome, paid, close_out: closeOut, covered_by: null });
    }

    const rep = (await asUser(jwt, `eod_reports?id=eq.${upd.report_id}&select=user_name,work_date`))[0] || {};
    const job = (await asUser(jwt, `jobs?id=eq.${upd.job_id}&select=hcp_job_id,job_number,customer_name`))[0];
    const who = String(rep.user_name || prof[0].display_name || prof[0].email || "Technician");
    const day = dayLabel(String(rep.work_date));
    const res: Row = { update_id: upd.id };

    // ---- a new note in Housecall Pro
    if (upd.hcp_note_status !== "sent") {
      const err = !job ? "You cannot see this job." : await hcpNote(String(job.hcp_job_id), [
        `Update to end of day report: ${who}, ${day}`,
        `Result now: ${OUTCOME[String(upd.outcome)]}`,
        PAID[String(upd.paid)],
        `What changed: ${upd.note}`,
        String(upd.close_out || "").trim() ? `Office to do: ${upd.close_out}` : "",
      ].filter(Boolean).join("\n"));
      await patch("eod_job_updates", String(upd.id), err
        ? { hcp_note_status: "failed", hcp_note_error: err }
        : { hcp_note_status: "sent", hcp_note_at: new Date().toISOString(), hcp_note_error: null });
      res.hcp = err || "sent";
    } else res.hcp = "sent";

    // ---- a new post in Customer Watch
    if (upd.watch_status !== "posted") {
      const hook = await watchHook();
      let err: string | null = null;
      if (!hook) err = "Customer Watch is not set up yet.";
      else {
        const bits = [`now ${OUTCOME[String(upd.outcome)]}`];
        if (upd.paid === "no") bits.push("payment not collected");
        bits.push(`what changed: ${upd.note}`);
        if (String(upd.close_out || "").trim()) bits.push(`office to do: ${upd.close_out}`);
        const text = `Update to ${who}'s end-of-day report for ${day}: Job #${(job && job.job_number) || "?"}, ` +
          `${(job && job.customer_name) || "customer"}: ${bits.join("; ")}`;
        const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
        if (r.status >= 300) err = `Customer Watch said ${r.status}.`;
      }
      await patch("eod_job_updates", String(upd.id), err ? { watch_status: "failed", watch_error: err } : { watch_status: "posted", watch_error: null });
      res.watch = err || "posted";
    } else res.watch = "posted";

    res.ok = res.hcp === "sent" && res.watch === "posted";
    return reply(200, res);
  } catch (e) {
    return reply(500, { error: String((e as Error).message || e) });
  }
});
