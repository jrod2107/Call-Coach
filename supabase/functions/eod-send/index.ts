import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// eod-send: sends a technician's end-of-day report.
//
// 1. Checks the caller: a signed-in staff profile (tech, csr or admin) that entered the 6-digit code (aal2).
// 2. Reads the report, its job lines and the jobs WITH THE CALLER'S OWN SIGN-IN, so the database rules decide
//    what they may see. The report must be the caller's own.
// 3. Locks the report first (status "sent"), so nothing can change while it goes out, then adds each job line's note to that job in Housecall Pro (POST /jobs/{id}/notes). Each line is
//    claimed before its note is sent, so two calls at once send it once. Lines already sent are skipped, so calling
//    this again only retries what failed, and a retry first looks whether the note is already on the job. A job marked "Covered by" another technician gets no note
//    from this report: the other technician's report writes it, and names the helpers ("Worked with").
// 4. Posts the close-out items to the Customer Watch team chat through the
//    incoming webhook in the CUSTOMER_WATCH_WEBHOOK_URL secret. The post names the job number and customer only:
//    no phone numbers, emails or addresses.
//
// Secrets: HCP_API_KEY (already set for the hcp function). The Customer Watch webhook link is the
// CUSTOMER_WATCH_WEBHOOK_URL secret if set, otherwise the "customer_watch_webhook" row in collector_config.
// The service key writes the results (sent status, note results) and reads the job numbers of the caller's own report
// lines. It never decides access. States and moves: docs/state-machines.md.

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

// A REST call as the signed-in user (database rules apply).
async function asUser(jwt: string, path: string): Promise<Row[]> {
  const r = await fetch(`${URL_()}/rest/v1/${path}`, { headers: { Authorization: `Bearer ${jwt}`, apikey: ANON() } });
  if (r.status !== 200) throw new Error(`read failed (${r.status})`);
  return await r.json();
}
// A write with the service key: only for results, after access was checked as the user.
async function patch(table: string, id: string, body: Row) {
  const r = await fetch(`${URL_()}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${SERVICE()}`, apikey: SERVICE(), "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify(body),
  });
  if (r.status >= 300) throw new Error(`save failed (${r.status})`);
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
async function asService(path: string): Promise<Row[]> {
  const r = await fetch(`${URL_()}/rest/v1/${path}`, { headers: { Authorization: `Bearer ${SERVICE()}`, apikey: SERVICE() } });
  if (r.status !== 200) throw new Error(`read failed (${r.status})`);
  return await r.json();
}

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

// The Customer Watch link is kept in collector_config, which no signed-in user can read (service key only).
async function watchHook(): Promise<string> {
  const r = await fetch(`${URL_()}/rest/v1/collector_config?key=eq.customer_watch_webhook&select=value`, {
    headers: { Authorization: `Bearer ${SERVICE()}`, apikey: SERVICE() },
  });
  if (r.status !== 200) return "";
  const rows = (await r.json()) as Row[];
  return rows.length ? String(rows[0].value || "") : "";
}

const dayLabel = (d: string) =>
  new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

// A line needs the office when the tech wrote a close-out, payment was not collected, or the job is not finished.
// A job covered by another technician only needs the office if this tech wrote something for them.
const needsOffice = (e: Row) =>
  String(e.close_out || "").trim() !== "" ||
  (e.outcome !== "covered" && (e.paid === "no" || ["needs_part", "return_visit", "quote_given", "no_one_home"].includes(String(e.outcome))));

// The other technicians on these jobs and what they put (eod_co_techs, read as the user).
async function coTechs(jwt: string, day: string, jobIds: unknown[]): Promise<Row[]> {
  const r = await fetch(`${URL_()}/rest/v1/rpc/eod_co_techs`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}`, apikey: ANON(), "Content-Type": "application/json" },
    body: JSON.stringify({ p_date: day, p_jobs: jobIds }),
  });
  if (r.status !== 200) return [];
  return await r.json();
}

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
  if (prof.length !== 1 || !STAFF_ROLES.includes(String(prof[0].role))) return reply(403, { error: "This account cannot send reports." });
  if (claims(jwt).aal !== "aal2") return reply(403, { error: CODE_NEEDED });

  let reportId = "";
  try { reportId = String(((await req.json()) as Row).report_id || ""); } catch { /* handled below */ }
  if (!/^[0-9a-f-]{36}$/i.test(reportId)) return reply(400, { error: "No report was named." });

  try {
    // ---- read as the user: the database rules decide
    const reps = await asUser(jwt, `eod_reports?id=eq.${reportId}&select=*`);
    if (reps.length !== 1 || reps[0].user_id !== uid) return reply(403, { error: "You can only send your own report." });
    const rep = reps[0];
    const lines = `eod_job_entries?report_id=eq.${reportId}&select=*`;
    if (!(await asUser(jwt, lines)).length) return reply(400, { error: "Add at least one job before sending." });

    // ---- lock the report, then read the lines: from here on they cannot change
    if (rep.status !== "sent") await claim("eod_reports", reportId, "status=eq.draft", { status: "sent", sent_at: now() });
    const entries = await asUser(jwt, lines);
    // The lines are the caller's own and were checked when they were added. A job may since have moved to another day
    // or technician, which must not strand its note, so its number is read with the service key.
    const jobs = await asService(`jobs?id=in.(${entries.map((e) => e.job_id).join(",")})&select=id,hcp_job_id,job_number,customer_name`);
    const jobOf = new Map(jobs.map((j) => [j.id, j]));
    const who = String(rep.user_name || prof[0].display_name || prof[0].email || "Technician");
    const day = dayLabel(String(rep.work_date));
    const co = await coTechs(jwt, String(rep.work_date), entries.map((e) => e.job_id));
    const nameOf = new Map(co.map((c) => [c.profile_id, String(c.name || "another technician")]));

    // ---- notes into Housecall Pro
    const results: Row[] = [];
    for (const e of entries) {
      const j = jobOf.get(e.job_id);
      if (e.hcp_note_status === "sent") { results.push({ job_id: e.job_id, ok: true }); continue; }
      // Covered by another technician: their report writes the note, so nothing goes to Housecall Pro from this one.
      // It stays "not_needed" also when the line is updated later: the update adds its own note.
      if (e.hcp_note_status === "not_needed" || e.outcome === "covered") {
        if (e.hcp_note_status === "not_sent") await patch("eod_job_entries", String(e.id), { hcp_note_status: "not_needed" });
        results.push({ job_id: e.job_id, ok: true, covered: true }); continue;
      }
      if (!j) { results.push({ job_id: e.job_id, ok: false, error: "This job was not found." }); continue; }
      const helpers = co.filter((c) => c.job_id === e.job_id && c.outcome === "covered" && c.covered_by === uid).map((c) => String(c.name));
      const text = [
        `End of day report: ${who}, ${day}`,
        helpers.length ? `Worked with: ${helpers.join(", ")}` : "",
        `Result: ${OUTCOME[String(e.outcome)] || e.outcome}`,
        PAID[String(e.paid)] || "",
        String(e.note || "").trim() ? `Note: ${String(e.note).trim()}` : "",
        String(e.close_out || "").trim() ? `Office to do: ${String(e.close_out).trim()}` : "",
      ].filter(Boolean);
      const mine = await claim("eod_job_entries", String(e.id), freeWhen("hcp_note_status", "hcp_note_claimed_at", "not_sent,failed"),
        { hcp_note_status: "sending", hcp_note_claimed_at: now(), hcp_note_text: e.hcp_note_text || text.join("\n") });
      if (!mine) { results.push({ job_id: e.job_id, ok: true, sending: true }); continue; }   // another call has it
      let err: string | null = null;
      try {
        const there = e.hcp_note_status !== "not_sent" && await hcpHasNote(String(j.hcp_job_id), String(mine.hcp_note_text));
        if (!there) err = await hcpNote(String(j.hcp_job_id), String(mine.hcp_note_text));
      } catch { err = NO_ANSWER; }
      try {
        await patch("eod_job_entries", String(e.id), err
          ? { hcp_note_status: "failed", hcp_note_error: err }
          : { hcp_note_status: "sent", hcp_note_at: now(), hcp_note_error: null });
      } catch { err = err || "The Hub could not save that this note went in. Try again in two minutes."; }
      results.push({ job_id: e.job_id, ok: !err, error: err });
    }

    // ---- Customer Watch
    let watch = rep.watch_posted_at ? "already posted" : "";
    const stale = new Date(Date.now() - 120_000).toISOString();
    if (!rep.watch_posted_at && !(await claim("eod_reports", reportId,
      `watch_posted_at=is.null&or=${encodeURIComponent(`(watch_claimed_at.is.null,watch_claimed_at.lt.${stale})`)}`, { watch_claimed_at: now() }))) {
      watch = "already posted";       // another call is posting it, or just did
    } else if (!rep.watch_posted_at) {
      const failed = async (why: string) => { watch = why; await patch("eod_reports", reportId, { watch_error: why, watch_claimed_at: null }); };
      const open = entries.filter(needsOffice);
      const hook = Deno.env.get("CUSTOMER_WATCH_WEBHOOK_URL") || await watchHook();
      if (!open.length) {
        watch = "nothing to close out";
        await patch("eod_reports", reportId, { watch_posted_at: new Date().toISOString(), watch_error: null });
      } else if (!hook) {
        await failed("Customer Watch is not set up yet.");
      } else {
        const items = open.map((e) => {
          const j = jobOf.get(e.job_id) || {};
          const bits = [e.outcome === "covered" ? `Covered by ${nameOf.get(e.covered_by) || "another technician"}` : (OUTCOME[String(e.outcome)] || String(e.outcome))];
          if (e.paid === "no") bits.push("payment not collected");
          if (String(e.close_out || "").trim()) bits.push("office to do: " + String(e.close_out).trim());
          return `- Job #${j.job_number || "?"}, ${j.customer_name || "customer"}: ${bits.join("; ")}`;
        });
        const text = `End-of-day report from ${who}, ${day}. Needs closing out:\n${items.join("\n")}`;
        // The chat cannot be asked whether a post arrived, so a lost answer is said out loud and a person decides.
        const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(ANSWER_MS) }).catch(() => null);
        if (!r) await failed("No answer from Customer Watch. Look there before trying again, it may have posted.");
        else if (r.status < 300) {
          watch = "posted";
          await patch("eod_reports", reportId, { watch_posted_at: new Date().toISOString(), watch_error: null });
        } else {
          await failed(`Customer Watch said ${r.status}.`);
        }
      }
    }
    return reply(200, { ok: results.every((r) => r.ok), notes: results, watch });
  } catch (e) {
    return reply(500, { error: String((e as Error).message || e) });
  }
});
