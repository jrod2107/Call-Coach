import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// eod-send: sends a technician's end-of-day report.
//
// 1. Checks the caller: a signed-in staff profile (tech, csr or admin) that entered the 6-digit code (aal2).
// 2. Reads the report, its job lines and the jobs WITH THE CALLER'S OWN SIGN-IN, so the database rules decide
//    what they may see. The report must be the caller's own.
// 3. Adds each job line's note to that job in Housecall Pro (POST /jobs/{id}/notes). Lines already sent are skipped,
//    so calling this again only retries what failed. A job marked "Covered by" another technician gets no note
//    from this report: the other technician's report writes it, and names the helpers ("Worked with").
// 4. Locks the report (status "sent") and posts the close-out items to the Customer Watch team chat through the
//    incoming webhook in the CUSTOMER_WATCH_WEBHOOK_URL secret. The post names the job number and customer only:
//    no phone numbers, emails or addresses.
//
// Secrets: HCP_API_KEY (already set for the hcp function). The Customer Watch webhook link is the
// CUSTOMER_WATCH_WEBHOOK_URL secret if set, otherwise the "customer_watch_webhook" row in collector_config.
// The service key is used only to write the results (sent status, note results), never to decide access.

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
    const entries = await asUser(jwt, `eod_job_entries?report_id=eq.${reportId}&select=*`);
    if (!entries.length) return reply(400, { error: "Add at least one job before sending." });
    const ids = entries.map((e) => e.job_id).join(",");
    const jobs = await asUser(jwt, `jobs?id=in.(${ids})&select=id,hcp_job_id,job_number,customer_name`);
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
      if (e.outcome === "covered") { results.push({ job_id: e.job_id, ok: true, covered: true }); continue; }
      if (!j) {
        await patch("eod_job_entries", String(e.id), { hcp_note_status: "failed", hcp_note_error: "You cannot see this job." });
        results.push({ job_id: e.job_id, ok: false, error: "You cannot see this job." });
        continue;
      }
      const helpers = co.filter((c) => c.job_id === e.job_id && c.outcome === "covered" && c.covered_by === uid).map((c) => String(c.name));
      const lines = [
        `End of day report: ${who}, ${day}`,
        helpers.length ? `Worked with: ${helpers.join(", ")}` : "",
        `Result: ${OUTCOME[String(e.outcome)] || e.outcome}`,
        PAID[String(e.paid)] || "",
        String(e.note || "").trim() ? `Note: ${String(e.note).trim()}` : "",
        String(e.close_out || "").trim() ? `Office to do: ${String(e.close_out).trim()}` : "",
      ].filter(Boolean);
      const err = await hcpNote(String(j.hcp_job_id), lines.join("\n"));
      await patch("eod_job_entries", String(e.id), err
        ? { hcp_note_status: "failed", hcp_note_error: err }
        : { hcp_note_status: "sent", hcp_note_at: new Date().toISOString(), hcp_note_error: null });
      results.push({ job_id: e.job_id, ok: !err, error: err });
    }

    // ---- lock the report
    if (rep.status !== "sent") await patch("eod_reports", reportId, { status: "sent", sent_at: new Date().toISOString() });

    // ---- Customer Watch
    let watch = rep.watch_posted_at ? "already posted" : "";
    if (!rep.watch_posted_at) {
      const open = entries.filter(needsOffice);
      const hook = Deno.env.get("CUSTOMER_WATCH_WEBHOOK_URL") || await watchHook();
      if (!open.length) {
        watch = "nothing to close out";
        await patch("eod_reports", reportId, { watch_posted_at: new Date().toISOString(), watch_error: null });
      } else if (!hook) {
        watch = "Customer Watch is not set up yet.";
        await patch("eod_reports", reportId, { watch_error: watch });
      } else {
        const items = open.map((e) => {
          const j = jobOf.get(e.job_id) || {};
          const bits = [e.outcome === "covered" ? `Covered by ${nameOf.get(e.covered_by) || "another technician"}` : (OUTCOME[String(e.outcome)] || String(e.outcome))];
          if (e.paid === "no") bits.push("payment not collected");
          if (String(e.close_out || "").trim()) bits.push("office to do: " + String(e.close_out).trim());
          return `- Job #${j.job_number || "?"}, ${j.customer_name || "customer"}: ${bits.join("; ")}`;
        });
        const text = `End-of-day report from ${who}, ${day}. Needs closing out:\n${items.join("\n")}`;
        const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
        if (r.status < 300) {
          watch = "posted";
          await patch("eod_reports", reportId, { watch_posted_at: new Date().toISOString(), watch_error: null });
        } else {
          watch = `Customer Watch said ${r.status}.`;
          await patch("eod_reports", reportId, { watch_error: watch });
        }
      }
    }
    return reply(200, { ok: results.every((r) => r.ok), notes: results, watch });
  } catch (e) {
    return reply(500, { error: String((e as Error).message || e) });
  }
});
