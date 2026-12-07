import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// office-eod-send: sends a CSR's office end-of-day report.
//
// 1. Checks the caller: a signed-in office profile (csr or admin) that entered the 6-digit code (aal2).
// 2. Reads the report, its lines, the intakes and the jobs WITH THE CALLER'S OWN SIGN-IN, so the database rules decide
//    what they may see. The report must be the caller's own, and every line must say New, Reschedule or Callback.
// 3. Locks the report (status "sent") and posts a short summary to the Customer Watch team chat through the same
//    incoming webhook the technicians' report uses: how many jobs were booked, how many were reschedules and
//    callbacks, the callbacks by job number and customer name, and the jobs that need more details. No phone
//    numbers, emails or addresses. Calling it again only retries a Customer Watch post that failed.
//
// The Customer Watch link is the CUSTOMER_WATCH_WEBHOOK_URL secret if set, otherwise the "customer_watch_webhook"
// row in collector_config. The service key is used only to write the results, never to decide access.

const ALLOWED_ORIGINS = ["https://jrod2107.github.io", "http://localhost:8000", "http://localhost:5173"];
const OFFICE_ROLES = ["csr", "admin"];
const CODE_NEEDED = "You need your 6-digit sign-in code for this. Enter it on the Jobs page, then try again.";
const KIND: Record<string, string> = { new: "New", reschedule: "Reschedule", callback: "Callback" };

type Row = Record<string, unknown>;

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

async function asUser(jwt: string, path: string): Promise<Row[]> {
  const r = await fetch(`${URL_()}/rest/v1/${path}`, { headers: { Authorization: `Bearer ${jwt}`, apikey: ANON() } });
  if (r.status !== 200) throw new Error(`read failed (${r.status})`);
  return await r.json();
}
async function patch(table: string, id: string, body: Row) {
  const r = await fetch(`${URL_()}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${SERVICE()}`, apikey: SERVICE(), "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify(body),
  });
  if (r.status >= 300) throw new Error(`save failed (${r.status})`);
}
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
const visitLabel = (iso: unknown) => iso
  ? new Date(String(iso)).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "America/Chicago" })
  : "not scheduled yet";
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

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
  if (prof.length !== 1 || !OFFICE_ROLES.includes(String(prof[0].role))) return reply(403, { error: "This account cannot send office reports." });
  if (claims(jwt).aal !== "aal2") return reply(403, { error: CODE_NEEDED });

  let reportId = "";
  try { reportId = String(((await req.json()) as Row).report_id || ""); } catch { /* handled below */ }
  if (!/^[0-9a-f-]{36}$/i.test(reportId)) return reply(400, { error: "No report was named." });

  try {
    const reps = await asUser(jwt, `office_eod_reports?id=eq.${reportId}&select=*`);
    if (reps.length !== 1 || reps[0].user_id !== uid) return reply(403, { error: "You can only send your own report." });
    const rep = reps[0];
    const entries = await asUser(jwt, `office_eod_entries?report_id=eq.${reportId}&select=*`);
    if (entries.some((e) => !KIND[String(e.kind)])) return reply(400, { error: "Pick New, Reschedule or Callback on every job first." });
    if (entries.some((e) => e.details_needed === null || e.details_needed === undefined)) return reply(400, { error: "Answer \"Any further details needed?\" on every job first." });
    if (entries.some((e) => e.details_needed && !String(e.details || "").trim())) return reply(400, { error: "Say what details are needed, or pick No." });

    // Job number, customer and visit date: from the job copy when there is one, otherwise from the intake.
    const jobIds = entries.map((e) => e.job_id).filter(Boolean);
    const intakeIds = entries.map((e) => e.intake_id).filter(Boolean);
    const intakes = intakeIds.length ? await asUser(jwt, `intakes?id=in.(${intakeIds.join(",")})&select=id,hcp_job_id,customer`) : [];
    const hcpIds = intakes.map((i) => i.hcp_job_id).filter(Boolean).map((h) => `"${String(h).replace(/"/g, "")}"`);
    const jobSel = "id,hcp_job_id,job_number,customer_name,scheduled_start";
    const jobs = [
      ...(jobIds.length ? await asUser(jwt, `jobs?id=in.(${jobIds.join(",")})&select=${jobSel}`) : []),
      ...(hcpIds.length ? await asUser(jwt, `jobs?hcp_job_id=in.(${hcpIds.join(",")})&select=${jobSel}`) : []),
    ];
    const byId = new Map(jobs.map((j) => [j.id, j]));
    const byHcp = new Map(jobs.map((j) => [j.hcp_job_id, j]));
    const intakeOf = new Map(intakes.map((i) => [i.id, i]));
    const describe = (e: Row) => {
      const i = intakeOf.get(e.intake_id) || {};
      const j = byId.get(e.job_id) || byHcp.get(i.hcp_job_id) || {};
      const c = (i.customer || {}) as Row;
      const name = String(j.customer_name || [c.first, c.last].filter(Boolean).join(" ") || "customer");
      return `Job #${j.job_number || "?"}, ${name} (visit ${visitLabel(j.scheduled_start)})`;
    };

    if (rep.status !== "sent") await patch("office_eod_reports", reportId, { status: "sent", sent_at: new Date().toISOString() });

    let watch = rep.watch_posted_at ? "already posted" : "";
    if (!rep.watch_posted_at) {
      const hook = Deno.env.get("CUSTOMER_WATCH_WEBHOOK_URL") || await watchHook();
      if (!hook) {
        watch = "Customer Watch is not set up yet.";
        await patch("office_eod_reports", reportId, { watch_error: watch });
      } else {
        const who = String(rep.user_name || prof[0].display_name || prof[0].email || "Office");
        const n = (k: string) => entries.filter((e) => e.kind === k).length;
        const callbacks = entries.filter((e) => e.kind === "callback");
        const details = entries.filter((e) => e.details_needed);
        const lines = [
          `Office end of day from ${who}, ${dayLabel(String(rep.work_date))}.`,
          `Booked ${plural(entries.length, "job", "jobs")}: ${n("new")} new, ${plural(n("reschedule"), "reschedule", "reschedules")}, ${plural(n("callback"), "callback", "callbacks")}.`,
        ];
        if (callbacks.length) lines.push("Callbacks (same problem within 30 days):", ...callbacks.map((e) => `- ${describe(e)}`));
        if (details.length) lines.push("Need more details:", ...details.map((e) => `- ${describe(e)}: ${String(e.details).trim()}`));
        if (String(rep.day_note || "").trim()) lines.push(`About the day: ${String(rep.day_note).trim()}`);
        const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: lines.join("\n") }) });
        if (r.status < 300) {
          watch = "posted";
          await patch("office_eod_reports", reportId, { watch_posted_at: new Date().toISOString(), watch_error: null });
        } else {
          watch = `Customer Watch said ${r.status}.`;
          await patch("office_eod_reports", reportId, { watch_error: watch });
        }
      }
    }
    return reply(200, { ok: watch === "posted" || watch === "already posted", watch });
  } catch (e) {
    return reply(500, { error: String((e as Error).message || e) });
  }
});
