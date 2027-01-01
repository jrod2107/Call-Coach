import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// eod-update: updates one job on an end-of-day report that was already sent.
//
// The sent report stays as it was sent. An update is added on top of it:
// 1. Checks the caller: a signed-in staff profile (tech, csr or admin) that entered the 6-digit code (aal2).
// 2. Reads the job line and its report WITH THE CALLER'S OWN SIGN-IN, so the database rules decide what they may
//    see. The report must be the caller's own, and already sent.
// 3. Saves the update in eod_job_updates (a history), which also changes the job line to the new result, payment and
//    office to-do, so the office summary shows where the job stands now.
// 4. Adds a new "Update" note to the job in Housecall Pro. The first note is not changed.
// 5. Posts the change to the Customer Watch team chat as a new message (job number and customer only: no phone
//    numbers, emails or addresses).
// Calling it with { update_id } retries whatever did not go through for that update. The page also sends its own
// "update_key" with a new update, so pressing twice, or again after a lost answer, is one update. Each outside step is
// claimed before it is sent, and a second try first looks whether the note is already on the job.
// States and moves: docs/state-machines.md.
//
// Secrets: HCP_API_KEY. The Customer Watch link is the CUSTOMER_WATCH_WEBHOOK_URL secret if set, otherwise the
// "customer_watch_webhook" row in collector_config. The service key only writes, after access was checked as the user.

const HCP_BASE = "https://api.housecallpro.com";
const ALLOWED_ORIGINS = ["https://jrod2107.github.io", "http://localhost:8000", "http://localhost:5173"];
const STAFF_ROLES = ["tech", "csr", "admin"];
const CODE_NEEDED = "You need your 6-digit sign-in code for this. Enter it on the Jobs page, then try again.";

const ANSWER_MS = 20_000;     // how long to wait for Housecall Pro or Customer Watch
const NO_ANSWER = "No answer from Housecall Pro. Trying again is safe: it checks for the note first.";

type Row = Record<string, unknown>;

const OUTCOME: Record<string, string> = {
  fixed: "Fixed", needs_part: "Needs a part", return_visit: "Needs a return visit", diagnosed: "Diagnostic only", quote_given: "Quote given, customer deciding",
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
// Adds the update once: the same key a second time adds nothing and returns nothing.
async function insertOnce(table: string, body: Row): Promise<Row | null> {
  const r = await fetch(`${URL_()}/rest/v1/${table}?on_conflict=id`, {
    method: "POST", headers: { ...svcHeaders(), Prefer: "resolution=ignore-duplicates,return=representation" }, body: JSON.stringify(body),
  });
  if (r.status >= 300) throw new Error(`save failed (${r.status})`);
  return ((await r.json()) as Row[])[0] ?? null;
}
// Takes a row before the outside step: only one caller gets it back, so two calls at once cannot both send.
async function claim(table: string, id: string, free: string, body: Row): Promise<Row | null> {
  const r = await fetch(`${URL_()}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}&${free}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${SERVICE()}`, apikey: SERVICE(), "Content-Type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify(body),
  });
  if (r.status >= 300) throw new Error(`save failed (${r.status})`);
  return ((await r.json()) as Row[])[0] ?? null;
}
// Free to take: the listed states, or "sending" by a call that must have died (it started more than two minutes ago).
const freeWhen = (col: string, at: string, states: string) =>
  "or=" + encodeURIComponent(`(${col}.in.(${states}),and(${col}.eq.sending,${at}.lt.${new Date(Date.now() - 120_000).toISOString()}))`);
const now = () => new Date().toISOString();

// Has this note already reached the job? Asked before any second try, because a lost answer or a crash can leave a note
// in Housecall Pro that the Hub does not know about. Throws when Housecall Pro cannot say.
const squash = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();
async function hcpHasNote(hcpJobId: string, content: string): Promise<boolean> {
  const r = await fetch(`${HCP_BASE}/jobs/${encodeURIComponent(hcpJobId)}`, {
    headers: { Authorization: `Token ${Deno.env.get("HCP_API_KEY")}`, Accept: "application/json" }, signal: AbortSignal.timeout(ANSWER_MS),
  });
  if (r.status !== 200) throw new Error(`Housecall Pro said ${r.status}.`);
  const notes = ((await r.json()) as Row).notes;
  if (!Array.isArray(notes)) throw new Error("Housecall Pro did not list the notes.");
  return notes.some((n) => squash(n && typeof n === "object" ? (n as Row).content : n) === squash(content));
}
async function hcpNote(hcpJobId: string, content: string): Promise<string | null> {
  const key = Deno.env.get("HCP_API_KEY");
  if (!key) return "The Housecall Pro key is not set up.";
  const r = await fetch(`${HCP_BASE}/jobs/${encodeURIComponent(hcpJobId)}/notes`, {
    method: "POST",
    headers: { Authorization: `Token ${key}`, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ content }), signal: AbortSignal.timeout(ANSWER_MS),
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
      const key = isId(body.update_key) ? String(body.update_key).toLowerCase() : crypto.randomUUID();
      // The database shows the update on the job line in the same step (eod_update_applies). The first note stays as it was.
      const made = await insertOnce("eod_job_updates", {
        id: key, entry_id: ents[0].id, report_id: ents[0].report_id, job_id: ents[0].job_id, user_id: uid,
        outcome, paid, note, close_out: closeOut,
      });
      const had = made ? null : (await asUser(jwt, `eod_job_updates?id=eq.${key}&select=*`))[0];
      if (!made && (!had || had.user_id !== uid || had.entry_id !== ents[0].id)) return reply(400, { error: "This update could not be saved. Reload the page and try again." });
      upd = (made || had)!;
    }

    const rep = (await asUser(jwt, `eod_reports?id=eq.${upd.report_id}&select=user_name,work_date`))[0] || {};
    // The job was checked when its line was added. It may since have moved to another day, so it is read with the service key.
    const svc = async (path: string) => { const r = await fetch(`${URL_()}/rest/v1/${path}`, { headers: svcHeaders() }); if (r.status !== 200) throw new Error(`read failed (${r.status})`); return (await r.json()) as Row[]; };
    const job = (await svc(`jobs?id=eq.${upd.job_id}&select=hcp_job_id,job_number,customer_name`))[0];
    // Sent late, after a newer update? Then it must not read as where the job stands now.
    const late = (await svc(`eod_job_updates?entry_id=eq.${upd.entry_id}&id=neq.${upd.id}&created_at=gt.${encodeURIComponent(String(upd.created_at))}&select=id&limit=1`)).length > 0;
    const who = String(rep.user_name || prof[0].display_name || prof[0].email || "Technician");
    const day = dayLabel(String(rep.work_date));
    const res: Row = { update_id: upd.id };

    // ---- a new note in Housecall Pro
    const noteText = (isLate: boolean) => [
      `${isLate ? "Earlier update (sent late)" : "Update"} to end of day report: ${who}, ${day}`,
      `${isLate ? "Result at that time" : "Result now"}: ${OUTCOME[String(upd.outcome)]}`,
      PAID[String(upd.paid)],
      `What changed: ${upd.note}`,
      String(upd.close_out || "").trim() ? `Office to do: ${upd.close_out}` : "",
    ].filter(Boolean).join("\n");
    if (upd.hcp_note_status === "sent") res.hcp = "sent";
    else if (!(await claim("eod_job_updates", String(upd.id), freeWhen("hcp_note_status", "hcp_note_claimed_at", "not_sent,failed"), { hcp_note_status: "sending", hcp_note_claimed_at: now() }))) res.hcp = "sending";
    else {
      let err: string | null = null;
      try {
        const id = job && String(job.hcp_job_id);
        if (!id) err = "This job was not found.";
        else if (upd.hcp_note_status === "not_sent" || !((await hcpHasNote(id, noteText(false))) || (await hcpHasNote(id, noteText(true))))) err = await hcpNote(id, noteText(late));
      } catch { err = NO_ANSWER; }
      try {
        await patch("eod_job_updates", String(upd.id), err
          ? { hcp_note_status: "failed", hcp_note_error: err }
          : { hcp_note_status: "sent", hcp_note_at: now(), hcp_note_error: null });
      } catch { err = err || "The Hub could not save that this note went in. Try again in two minutes."; }
      res.hcp = err || "sent";
    }

    // ---- a new post in Customer Watch
    if (upd.watch_status === "posted") res.watch = "posted";
    else if (!(await claim("eod_job_updates", String(upd.id), freeWhen("watch_status", "watch_claimed_at", "not_sent,failed"), { watch_status: "sending", watch_claimed_at: now() }))) res.watch = "sending";
    else {
      const hook = await watchHook();
      let err: string | null = null;
      if (!hook) err = "Customer Watch is not set up yet.";
      else {
        const bits = [`${late ? "at that time" : "now"} ${OUTCOME[String(upd.outcome)]}`];
        if (upd.paid === "no") bits.push("payment not collected");
        bits.push(`what changed: ${upd.note}`);
        if (String(upd.close_out || "").trim()) bits.push(`office to do: ${upd.close_out}`);
        const text = `${late ? "Earlier update (sent late)" : "Update"} to ${who}'s end-of-day report for ${day}: Job #${(job && job.job_number) || "?"}, ` +
          `${(job && job.customer_name) || "customer"}: ${bits.join("; ")}`;
        // The chat cannot be asked whether a post arrived, so a lost answer is said out loud and a person decides.
        const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(ANSWER_MS) }).catch(() => null);
        if (!r) err = "No answer from Customer Watch. Look there before trying again, it may have posted.";
        else if (r.status >= 300) err = `Customer Watch said ${r.status}.`;
      }
      await patch("eod_job_updates", String(upd.id), err ? { watch_status: "failed", watch_error: err } : { watch_status: "posted", watch_error: null });
      res.watch = err || "posted";
    }

    res.ok = ["sent", "sending"].includes(String(res.hcp)) && ["posted", "sending"].includes(String(res.watch));
    return reply(200, res);
  } catch (e) {
    return reply(500, { error: String((e as Error).message || e) });
  }
});
