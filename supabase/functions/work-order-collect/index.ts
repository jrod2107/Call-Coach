import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { googleToken, googleTokenForOneMailbox, listSince, oneMailOnly, readFull } from "./gmail.ts";

// Collects work-order emails from the office mailbox and saves each one as a DRAFT work order for a person to review.
// Runs every 10 minutes from the database scheduler (see the *work_order_mail_collector migration). An admin can also
// run it from the Work orders page ("Check the mailbox now").
//
// Known senders: collector_config "senders" (property manager platforms) plus the sender domains of every company on
// the Settings company list (work_order_source_processes) that has auto-import on. A company with auto-import off is
// never opened, even if its domain is also on the general list.
// Each new work order is matched to a company by its name or other names, takes that company's name and type, and is
// checked against the zone map (see zoneCheck). A company with auto-import off never becomes a draft.
// What it does with each new email from a known sender:
//   a new work order            -> draft work order, with the PDF attached        (work_order_mail outcome "draft")
//   one we already have         -> a note on the existing work order              ("duplicate")
//   a follow-up or status email -> a note on the work order it names, if we have it ("update"), otherwise "ignored"
//   could not be read 3 times   -> still saved as a draft with nothing filled in (the failsafe, see bareDraft);
//                                  only if that fails too is it an "error", shown on the Work orders page
// It only reads mail. It never sends, moves or deletes anything in the mailbox, and it never follows links.
//
// Where the mail is read from: Google Workspace (since December 2026) or, before that, Microsoft 365.
// Google is used as soon as its two secrets and collector_config "google_mailbox" are set; until then the old
// Microsoft connection is used, so deploying this changes nothing by itself.
//
// Secrets:
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN   the single-account way (preferred): read-only
//                                                  access to ONE mailbox, granted by that mailbox's owner
//   GOOGLE_SA_EMAIL, GOOGLE_SA_PRIVATE_KEY         the other way: a company-wide service account, read-only Gmail
// collector_config "google_mailbox": the inbox to read, a person who is a member of the service@ group (several
//   with commas). collector_config "google_start_at": how far back the first run looks (default: when it is set up).
//   MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET   the Microsoft 365 app registration (read access to one mailbox)
//   MS_MAILBOX                                     the mailbox address; several can be listed with commas
// The list of inboxes can also be kept in collector_config "mailboxes" (commas), which wins over MS_MAILBOX. That
// list is not a secret. Each inbox must also be inside the app's Exchange scope, or Microsoft refuses it.
// One inbox failing (not in scope, removed) does not stop the others; it is reported as a problem.
// Until those are set the function answers {configured:false} and does nothing.

// One run at a time (collector_config "run_lease"), and one work order per email (work_orders.mail_message_id).
// States and moves: docs/state-machines.md.

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-collector-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ANON = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const WHO = "Mail collector";
const PER_RUN = 5;        // emails read per run; the rest wait for the next run
const MAX_ATTEMPTS = 3;
const READABLE = ["application/pdf", "image/jpeg", "image/png", "image/webp"];

type Row = Record<string, unknown>;
async function db(path: string, init: RequestInit = {}): Promise<Row[]> {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${SERVICE}`, apikey: SERVICE, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`database ${r.status}: ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : [];
}
const enc = encodeURIComponent;
const same = (a: string, b: string) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const stripLinks = (s: string) => s.replace(/https?:\/\/\S+/gi, "[link removed]");
const clean = (v: unknown, max = 300) => String(v ?? "").trim().slice(0, max);
const orNull = (v: unknown, max = 300) => clean(v, max) || null;

async function config(): Promise<Record<string, string>> {
  const rows = await db("collector_config?select=key,value");
  return Object.fromEntries(rows.map((r) => [String(r.key), String(r.value)]));
}
const setConfig = (key: string, value: string) =>
  db("collector_config?on_conflict=key", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key, value, updated_at: new Date().toISOString() }) });

// Only one run at a time. A run that dies frees the way after ten minutes, longer than a run can last.
async function takeLease(): Promise<string | null> {
  const id = crypto.randomUUID(), old = new Date(Date.now() - 10 * 60_000).toISOString();
  const got = await db(`collector_config?key=eq.run_lease&updated_at=lt.${enc(old)}`, {
    method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ value: id, updated_at: new Date().toISOString() }) });
  if (got.length) return id;
  return (await db("collector_config?key=eq.run_lease&select=key")).length ? null : id;
}
const freeLease = (id: string) => db(`collector_config?key=eq.run_lease&value=eq.${id}`, {
  method: "PATCH", body: JSON.stringify({ value: "", updated_at: new Date(0).toISOString() }) }).catch((e) => console.error("lease", (e as Error).message));

async function isAdmin(req: Request): Promise<boolean> {
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!jwt.startsWith("eyJ")) return false;
  const u = await fetch(`${SB_URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${jwt}`, apikey: ANON } });
  if (u.status !== 200) return false;
  const uid = String(((await u.json()) as Row)?.id || "");
  if (!uid) return false;
  const rows = await db(`profiles?id=eq.${enc(uid)}&select=role`);
  return rows.length === 1 && rows[0].role === "admin";
}

type Mail = {
  messageId: string; mailbox: string; from: string; fromName: string; subject: string; text: string; receivedAt: string;
  files: { name: string; media_type: string; data: string }[];
};
type Outcome = { outcome: string; detail?: string; work_order_id?: string | null; ref?: string };

async function logMail(m: Mail, o: Outcome, attempts = 1) {
  await db("work_order_mail?on_conflict=message_id", {
    method: "POST", headers: { Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify({ message_id: m.messageId, mailbox: m.mailbox, received_at: m.receivedAt, sender: m.from, subject: clean(stripLinks(m.subject)),
      outcome: o.outcome, detail: orNull(o.detail, 500), attempts, work_order_id: o.work_order_id ?? null }),
  });
}

// Finds a work order we already hold for this sender's number. A company name can be worded differently between
// two emails, so an earlier email from the same sending domain also counts as a match. One that is still open comes
// before a cancelled one.
async function findWorkOrder(ref: string, name: string, domain: string): Promise<Row | null> {
  const rows = await db(`work_orders?source_ref=eq.${enc(ref)}&select=id,ref,source_name,status&order=created_at.asc&limit=20`);
  rows.sort((a, b) => Number(a.status === "cancelled") - Number(b.status === "cancelled"));
  if (!rows.length) return null;
  const byName = name && rows.find((w) => String(w.source_name).trim().toLowerCase() === name.toLowerCase());
  if (byName) return byName;
  const ids = rows.map((w) => `"${w.id}"`).join(",");
  const prior = await db(`work_order_mail?work_order_id=in.(${ids})&sender=ilike.${enc("*@" + domain)}&select=work_order_id`);
  if (prior.length) return rows.find((w) => prior.some((p) => p.work_order_id === w.id)) ?? null;
  return !name && rows.length === 1 ? rows[0] : null;
}
// ---------- Companies (Settings: companies that send work orders) ----------
type Company = { name: string; kind: string; other_names: string[]; senders: string[]; auto_import: boolean };
async function companies(): Promise<Company[]> {
  // Before the company columns exist this select fails; the collector then works as it did before.
  try { return (await db("work_order_source_processes?select=name,kind,other_names,senders,auto_import")) as unknown as Company[]; }
  catch { return []; }
}
const domainOf = (addr: string) => (addr.split("@")[1] || "").toLowerCase();
const fromDomain = (d: string, list: string[]) => !!d && list.some((s) => d === s || d.endsWith("." + s));
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The company an email is from: by name or other name in what the reader found and in the subject (longest name
// wins), otherwise by sending domain when only one company uses it.
function companyFor(list: Company[], sourceName: string, subject: string, from: string): Company | null {
  const hay = ` ${sourceName} ${subject} `.toLowerCase();
  const named = list.flatMap((c) => [c.name, ...(c.other_names || [])].map((n) => ({ c, n: String(n || "").trim().toLowerCase() })))
    .filter((x) => x.n.length >= 3 && new RegExp(`(^|[^a-z0-9])${escRe(x.n)}([^a-z0-9]|$)`).test(hay))
    .sort((a, b) => b.n.length - a.n.length)[0];
  if (named) return named.c;
  const d = domainOf(from), by = list.filter((c) => fromDomain(d, c.senders || []));
  return by.length === 1 ? by[0] : null;
}

// ---------- Zone check ----------
// Where the address falls on the zone map. Only the street, city, state and zip are sent to the US Census Bureau's
// free address lookup (the same one the Job pricing page uses): never a name or phone. Nothing is logged.
// The two overview outlines on the zone map, found by their kind (service_zones.kind) so a renamed map still works.
const SERVICE_AREA = "service_area", WARRANTY_AREA = "warranty_area";
function inside(pt: [number, number], poly: unknown): boolean {
  const ring = (Array.isArray(poly) ? poly : []) as number[][];
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i] || [], [xj, yj] = ring[j] || [];
    if (![xi, yi, xj, yj].every((v) => typeof v === "number")) continue;
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
async function zoneCheck(street: string | null, city: string | null, zip: string | null): Promise<string | null> {
  if (!street || !(city || zip)) return null;
  const zones = await db(`service_zones?kind=in.(${SERVICE_AREA},${WARRANTY_AREA})&select=kind,boundary`).catch(() => [] as Row[]);
  const area = zones.find((z) => z.kind === SERVICE_AREA), warranty = zones.find((z) => z.kind === WARRANTY_AREA);
  if (!area || !warranty) return null;
  const q = new URLSearchParams({ address: [street, city, "TX", zip].filter(Boolean).join(", "), benchmark: "Public_AR_Current", format: "json" });
  try {
    const r = await fetch(`https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?${q}`, { signal: AbortSignal.timeout(12000) });
    if (!r.ok) return null;
    const m = ((await r.json()) as Row)?.result as Row;
    const hit = ((m?.addressMatches as Row[]) || [])[0] as Row | undefined;
    const co = hit?.coordinates as Row | undefined, pt: [number, number] = [Number(co?.x), Number(co?.y)];
    if (!hit || !isFinite(pt[0]) || !isFinite(pt[1])) return "not_found";
    return inside(pt, warranty.boundary) ? "inside_warranty_area" : inside(pt, area.boundary) ? "inside_service_area" : "outside_service_area";
  } catch { return null; }
}
function zoneNote(z: string | null, kind: string): string {
  if (z === "not_found") return "Zone check: the address could not be found on the map. Check the area by hand.";
  if (z === "outside_service_area") return "Zone check: outside our service area.";
  if (z === "inside_service_area" && kind === "oem") return "Zone check: outside the manufacturer warranty area. Manufacturer warranty jobs are only taken inside it.";
  return "";
}

const addNote = (id: unknown, note: string) =>
  db("work_order_events", { method: "POST", body: JSON.stringify({ work_order_id: id, kind: "note", note: note.slice(0, 600), by_name: WHO }) });

async function ingest(m: Mail, token: string, list: Company[]): Promise<Outcome> {
  const text = stripLinks(m.text).slice(0, 55_000);
  const readable = m.files.filter((f) => READABLE.includes(f.media_type)).slice(0, 3);
  const r = await fetch(`${SB_URL}/functions/v1/work-order-read`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: ANON, Authorization: `Bearer ${ANON}`, "x-collector-token": token },
    body: JSON.stringify({ text, subject: m.subject, files: readable.map((f) => ({ media_type: f.media_type, data: f.data })) }),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j?.data) throw new Error(`reader ${r.status}: ${clean(j?.error, 160)}`);
  const d = j.data as Row;
  const domain = m.from.split("@")[1] || "";
  const ref = clean(d.source_ref, 80).replace(/^#/, "");
  const sender = m.fromName || domain;

  if (d.is_work_order === false) {
    const w = ref ? await findWorkOrder(ref, "", domain) : null;
    const summary = clean(d.summary, 400) || "Follow-up email";
    if (!w) return { outcome: "ignored", detail: summary };
    await addNote(w.id, `Email from ${sender}: ${summary}`);
    return { outcome: "update", detail: summary, work_order_id: String(w.id), ref: String(w.ref) };
  }

  const co = companyFor(list, clean(d.source_name, 120), m.subject, m.from);
  const name = co?.name || clean(d.source_name, 120) || sender || "Unknown sender";
  const existing = ref ? await findWorkOrder(ref, name, domain) : null;
  if (existing) {
    // The same work order sent to several inboxes at once is one arrival, not a repeat: no note for those.
    const got = await db(`work_order_mail?work_order_id=eq.${enc(String(existing.id))}&mailbox=neq.${enc(m.mailbox)}&select=received_at`);
    const at = new Date(m.receivedAt).getTime();
    const sameSend = got.some((g) => Math.abs(new Date(String(g.received_at)).getTime() - at) < 30 * 60_000);
    if (sameSend) return { outcome: "duplicate", detail: "Same work order, sent to another inbox as well", work_order_id: String(existing.id), ref: String(existing.ref) };
  }
  // Sent again after it was cancelled: they may want it after all, so a person looks at it as a new draft.
  const again = existing?.status === "cancelled" ? `${existing.ref} had the same work order number and was cancelled. Check before confirming.` : "";
  if (existing && !again) {
    await addNote(existing.id, `The same work order arrived by email again from ${sender}. Nothing was changed.`);
    return { outcome: "duplicate", work_order_id: String(existing.id), ref: String(existing.ref) };
  }

  if (co && !co.auto_import) return { outcome: "ignored", detail: `Auto-import is off for ${co.name}. Nothing was imported.` };

  const contacts = (Array.isArray(d.contacts) ? d.contacts : []) as Row[];
  const c1 = contacts[0] || {}, c2 = contacts[1] || {};
  const unsure = (Array.isArray(d.unsure) ? d.unsure : []).map((x) => clean(x, 40)).filter(Boolean);
  const notes = [
    ...contacts.slice(1).map((c) => "Also on the work order: " + [c.name, c.phone, c.email].map((x) => clean(x, 120)).filter(Boolean).join(", ")),
    clean(d.availability, 400) ? "Availability they gave: " + clean(d.availability, 400) : "",
    clean(d.entry_notes, 400) ? "Entry: " + clean(d.entry_notes, 400) : "",
    unsure.length ? "The reader was not sure about: " + unsure.join(", ") + "." : "",
  ].filter(Boolean).join("\n");
  const nte = d.nte === null || d.nte === "" || d.nte === undefined ? null : Number(d.nte);
  const KINDS = ["property_manager", "warranty", "oem", "other"];
  const kind = co && KINDS.includes(co.kind) ? co.kind : KINDS.includes(String(d.source_kind)) ? String(d.source_kind) : "property_manager";
  const zone = await zoneCheck(orNull(d.street, 160), orNull(d.city, 80), orNull(d.zip, 12));
  const zn = zoneNote(zone, kind);
  const portal = clean(d.portal, 60);
  const receivedOn = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(m.receivedAt));

  const [w] = await db("work_orders", {
    method: "POST", headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      status: "draft", source_kind: kind, source_name: name, source_ref: ref || null,
      received_via: readable.some((f) => f.media_type === "application/pdf") ? "pdf" : "email", received_on: receivedOn,
      portal_note: portal ? `${portal}: update the work order there to get paid` : null,
      contact_name: clean(c1.name, 120), contact_phone: orNull(c1.phone, 40), contact_phone2: orNull(c2.phone, 40), contact_email: orNull(c1.email, 160),
      street: orNull(d.street, 160), unit: orNull(d.unit, 40), city: orNull(d.city, 80), zip: orNull(d.zip, 12),
      appliance: orNull(d.appliance, 120), issue: orNull(d.issue, 4000),
      original_text: [m.subject ? "Subject: " + stripLinks(m.subject) : "", text].filter(Boolean).join("\n\n").slice(0, 20_000) || null,
      nte: nte !== null && isFinite(nte) && nte >= 0 ? nte : null, notes: [again, zn, notes].filter(Boolean).join("\n") || null, created_by_name: WHO, mail_message_id: m.messageId,
      ...(zone ? { zone_check: zone } : {}),
    }),
  });

  await saveFiles(w, m);
  return { outcome: "draft", work_order_id: String(w.id), ref: String(w.ref) };
}

// Keep the original documents with the work order. A failed upload must not lose the work order itself.
async function saveFiles(w: Row, m: Mail) {
  for (const f of m.files.slice(0, 4)) {
    try {
      const bytes = Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0));
      const safe = f.name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80) || "attachment";
      const path = `${w.id}/${Date.now()}-${safe}`;
      const up = await fetch(`${SB_URL}/storage/v1/object/work-orders/${path}`, {
        method: "POST", headers: { Authorization: `Bearer ${SERVICE}`, apikey: SERVICE, "Content-Type": f.media_type }, body: bytes,
      });
      if (!up.ok) throw new Error(`storage ${up.status}`);
      await db("work_order_files", { method: "POST", body: JSON.stringify({ work_order_id: w.id, path, name: f.name.slice(0, 160), size_bytes: bytes.length, uploaded_by_name: WHO }) });
    } catch (e) {
      console.error("attachment", (e as Error).message);
      await addNote(w.id, `An attachment (${f.name.slice(0, 80)}) could not be saved. Attach it by hand from the email.`);
    }
  }
}

// The failsafe. When an email cannot be read automatically (the AI reader is down, or it failed on this email),
// the email is still saved as a draft with nothing filled in: who sent it, the subject, the full text and the
// attachments. A person fills in the rest from the original. Nothing is lost, with or without the reader.
async function bareDraft(m: Mail, list: Company[], why: string): Promise<Outcome> {
  const domain = domainOf(m.from);
  const co = companyFor(list, "", m.subject, m.from);
  if (co && !co.auto_import) return { outcome: "ignored", detail: `Auto-import is off for ${co.name}. Nothing was imported.` };
  const KINDS = ["property_manager", "warranty", "oem", "other"];
  const text = stripLinks(m.text).slice(0, 55_000);
  const receivedOn = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(m.receivedAt));
  const [w] = await db("work_orders", {
    method: "POST", headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      status: "draft", source_kind: co && KINDS.includes(co.kind) ? co.kind : "property_manager",
      source_name: co?.name || m.fromName || domain || "Unknown sender",
      received_via: m.files.some((f) => f.media_type === "application/pdf") ? "pdf" : "email", received_on: receivedOn,
      contact_name: "", issue: orNull(stripLinks(m.subject), 400),
      original_text: [m.subject ? "Subject: " + stripLinks(m.subject) : "", text].filter(Boolean).join("\n\n").slice(0, 20_000) || null,
      notes: `${BARE_NOTE} Read the original and fill in the contact, address, appliance and problem. It may also be a follow-up or a repeat of one already here: check before confirming. (${why.slice(0, 120)})`,
      created_by_name: WHO, mail_message_id: m.messageId,
    }),
  });
  await saveFiles(w, m);
  return { outcome: "draft", detail: `${BARE_NOTE} ${why}`.slice(0, 300), work_order_id: String(w.id), ref: String(w.ref) };
}
const BARE_NOTE = "Not read automatically.";

const READER_DOWN = /^reader (402|429)\b|Claude request failed \((401|403|429|5\d\d)\)|ANTHROPIC_API_KEY/;
let readerDown = "";   // set when the AI reader is not answering; the run says so

// Reads one email, with retries counted in work_order_mail. Returns false when the run should stop and try again later.
// "cannotOpen" is why the mailbox would not give the email itself; that counts as a failed try too.
async function handle(m: Mail, token: string, tally: Record<string, number>, list: Company[], cannotOpen = ""): Promise<boolean> {
  const prior = await db(`work_order_mail?message_id=eq.${enc(m.messageId)}&select=attempts`);
  const attempts = (prior.length ? Number(prior[0].attempts) : 0) + 1;
  try {
    // A draft already made from this email, by a run that stopped before it could log it.
    const [made] = await db(`work_orders?mail_message_id=eq.${enc(m.messageId)}&select=id,ref`);
    if (made) {
      if (m.files.length && !(await db(`work_order_files?work_order_id=eq.${made.id}&select=id&limit=1`)).length) await saveFiles(made, m);
      await logMail(m, { outcome: "draft", work_order_id: String(made.id), ref: String(made.ref) }, attempts);
      return true;
    }
    if (cannotOpen) throw new Error(cannotOpen);
    const o = await ingest(m, token, list);
    await logMail(m, o, attempts);
    tally[o.outcome] = (tally[o.outcome] || 0) + 1;
    return true;
  } catch (e) {
    const msg = (e as Error).message;
    console.error("ingest", msg);
    // Is it the AI reader itself (out of credit, key refused, busy, its service failing)? Then say so in the run's
    // report, so someone fixes it, and stop this run: the next emails would fail the same way.
    if (READER_DOWN.test(msg)) readerDown = msg.replace(/^reader \d+: /, "");
    if (attempts < MAX_ATTEMPTS) { await logMail(m, { outcome: "error", detail: msg }, attempts); return false; }
    // Third failed try (about 30 minutes): save it without the reader, so it is not lost.
    try {
      const o = await bareDraft(m, list, msg);
      await logMail(m, o, attempts);
      tally[o.outcome] = (tally[o.outcome] || 0) + 1;
    } catch (e2) {
      console.error("bare draft", (e2 as Error).message);
      await logMail(m, { outcome: "error", detail: msg }, attempts);
      tally.error = (tally.error || 0) + 1;
    }
    return true;
  }
}

// ---------- Microsoft Graph (read only) ----------
async function graphToken(tenant: string, client: string, secret: string): Promise<string> {
  const r = await fetch(`https://login.microsoftonline.com/${enc(tenant)}/oauth2/v2.0/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: client, client_secret: secret, grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j?.access_token) throw new Error(`Microsoft sign-in failed (${r.status}): ${clean(j?.error_description || j?.error, 200)}`);
  return j.access_token;
}
async function graph(token: string, path: string): Promise<Row> {
  const r = await fetch(`https://graph.microsoft.com/v1.0/${path}`, { headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.body-content-type="text"' } });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`Microsoft Graph ${r.status}: ${clean((j?.error as Row)?.message || (j?.error as Row)?.code, 200)}`);
  return j as Row;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!SB_URL || !SERVICE) return json({ error: "Not configured" }, 500);

  let cfg: Record<string, string>;
  try { cfg = await config(); } catch (e) { return json({ error: (e as Error).message }, 500); }
  const sent = req.headers.get("x-collector-token") || "";
  const scheduled = !!sent && !!cfg.token && same(sent, cfg.token);
  const admin = !scheduled && (await isAdmin(req));
  if (!scheduled && !admin) return json({ error: "Not allowed." }, 401);

  const list = await companies();
  const senders = [...(cfg.senders || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    ...list.filter((c) => c.auto_import).flatMap((c) => c.senders || [])];
  const blocked = list.filter((c) => !c.auto_import).flatMap((c) => c.senders || []);
  const known = (addr: string) => { const d = domainOf(addr); return fromDomain(d, senders) && !fromDomain(d, blocked); };
  const body = await req.json().catch(() => ({})) as Row;
  const tally: Record<string, number> = {};

  // An admin can push one made-up email through the same path to test it, without touching the mailbox.
  if (admin && body.test) {
    const t = body.test as Row;
    const m: Mail = { messageId: `test-${crypto.randomUUID()}`, mailbox: "test", from: clean(t.from, 200).toLowerCase(), fromName: clean(t.fromName, 120),
      subject: clean(t.subject, 400), text: String(t.text || ""), receivedAt: new Date().toISOString(),
      files: (Array.isArray(t.files) ? t.files : []).map((f: Row) => ({ name: clean(f.name, 160) || "attachment.pdf", media_type: clean(f.media_type, 80), data: String(f.data || "") })) };
    if (!known(m.from)) return json({ test: true, skipped: "That sender is not on the list of work-order senders." });
    await handle(m, cfg.token, tally, list);
    return json({ test: true, tally });
  }

  const lease = await takeLease().catch((e) => { console.error("lease", (e as Error).message); return null; });
  if (!lease) return json({ configured: true, busy: true, message: "The mailbox is being checked right now. Look again in a minute." });
  try { cfg = await config(); return await collect(); } finally { await freeLease(lease); }

  async function collect(): Promise<Response> {
  // ---- Google Workspace ----
  const saEmail = Deno.env.get("GOOGLE_SA_EMAIL"), saKey = Deno.env.get("GOOGLE_SA_PRIVATE_KEY");
  const gBoxes = (cfg.google_mailbox || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const gId = Deno.env.get("GOOGLE_CLIENT_ID"), gSecret = Deno.env.get("GOOGLE_CLIENT_SECRET"), gRefresh = Deno.env.get("GOOGLE_REFRESH_TOKEN");
  const oneBox = !!(gId && gSecret && gRefresh);
  if (oneBox) gBoxes.splice(1);                       // that pass opens one mailbox only
  if ((oneBox || (saEmail && saKey)) && gBoxes.length) {
    let read = 0, seen = 0, more = false;
    const problems: string[] = [];
    readerDown = "";
    for (const box of gBoxes) {
      if (readerDown) break;
      try {
        const wmKey = `watermark:google:${box}`;
        let since = cfg[wmKey] || cfg.google_start_at || "";
        if (!since) { since = new Date().toISOString(); await setConfig(wmKey, since); }
        const token = oneBox ? await googleTokenForOneMailbox(gId!, gSecret!, gRefresh!) : await googleToken(saEmail!, saKey!, box);
        const who = oneBox ? "me" : box;                // "me" is the mailbox the pass belongs to
        const page = await listSince(token, who, since, domainOf(box));
        if (page.more) more = true;
        let wm = since, stopped = false;
        for (const g of page.msgs) {
          seen++;
          if (g.problem) {
            // Who sent it is unknown, so it never becomes a draft. After three tries it is reported and the rest goes on.
            const [prior] = await db(`work_order_mail?message_id=eq.${enc(g.messageId)}&select=attempts`);
            const tries = Number(prior?.attempts || 0) + 1;
            if (tries > MAX_ATTEMPTS) continue;
            await logMail({ ...g, mailbox: box, text: "", files: [] }, { outcome: "error", detail: `This email could not be opened. Look for it in the mailbox. ${g.problem}` }, tries);
            if (tries < MAX_ATTEMPTS) { stopped = true; more = true; break; }
            tally.error = (tally.error || 0) + 1;
            continue;
          }
          if (g.from && known(g.from)) {
            const prior = await db(`work_order_mail?message_id=eq.${enc(g.messageId)}&select=outcome,attempts`);
            const done = prior.length && (prior[0].outcome !== "error" || Number(prior[0].attempts) >= MAX_ATTEMPTS);
            if (!done) {
              if (read >= PER_RUN) { stopped = true; more = true; break; }
              let cannotOpen = "";
              const full = await readFull(token, who, g.id, READABLE).catch((e) => {
                if (!oneMailOnly(e)) throw e;
                cannotOpen = (e as Error).message;
                return { subject: g.subject, text: "", receivedAt: g.receivedAt, files: [] };
              });
              read++;
              const ok = await handle({ messageId: g.messageId, mailbox: box, from: g.from, fromName: g.fromName, subject: clean(full.subject || g.subject, 400),
                text: full.text, receivedAt: full.receivedAt || g.receivedAt, files: full.files }, cfg.token, tally, list, cannotOpen);
              if (!ok) { stopped = true; more = true; break; }
            }
          }
          if (g.receivedAt > wm) wm = g.receivedAt;
        }
        if (wm !== since) await setConfig(wmKey, wm);
        void stopped;
      } catch (e) {
        console.error("mailbox", box, (e as Error).message);
        problems.push(`${box}: ${(e as Error).message.slice(0, 160)}`);
      }
    }
    if (readerDown) problems.push(`AI reader: ${readerDown.slice(0, 120)}. Emails are saved as drafts without it after three tries.`);
    await setConfig("last_run", JSON.stringify({ at: new Date().toISOString(), ok: !problems.length, inboxes: gBoxes.length, problems, source: "google", watched: gBoxes }));
    return json({ configured: true, source: "google", looked_at: seen, read, tally, more, inboxes: gBoxes.length, problems });
  }

  // ---- Microsoft 365 (the old mail, kept until Google is set up) ----
  const tenant = Deno.env.get("MS_TENANT_ID"), client = Deno.env.get("MS_CLIENT_ID"), secret = Deno.env.get("MS_CLIENT_SECRET");
  const boxes = (cfg.mailboxes || Deno.env.get("MS_MAILBOX") || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!tenant || !client || !secret || !boxes.length) return json({ configured: false, message: "The mailbox connection is not set up yet." });

  try {
    const token = await graphToken(tenant, client, secret);
    let read = 0, seen = 0, more = false;
    const problems: string[] = [];
    readerDown = "";
    for (const box of boxes) {
     if (readerDown) break;
     try {
      const wmKey = `watermark:${box}`;
      const since = cfg[wmKey] || cfg.start_at || new Date().toISOString();
      const page = await graph(token, `users/${enc(box)}/messages?$select=id,internetMessageId,from,subject,receivedDateTime,hasAttachments,isDraft` +
        `&$filter=${enc(`receivedDateTime ge ${since}`)}&$orderby=${enc("receivedDateTime asc")}&$top=50`);
      const msgs = (page.value as Row[]) || [];
      let wm = since, stopped = false;
      for (const g of msgs) {
        seen++;
        const from = clean(((g.from as Row)?.emailAddress as Row)?.address, 200).toLowerCase();
        const mid = clean(g.internetMessageId, 400) || `graph-${g.id}`;
        if (!g.isDraft && known(from)) {
          const prior = await db(`work_order_mail?message_id=eq.${enc(mid)}&select=outcome,attempts`);
          const done = prior.length && (prior[0].outcome !== "error" || Number(prior[0].attempts) >= MAX_ATTEMPTS);
          if (!done) {
            if (read >= PER_RUN) { stopped = true; more = true; break; }
            const full = await graph(token, `users/${enc(box)}/messages/${enc(String(g.id))}?$select=subject,body,receivedDateTime`);
            const files: Mail["files"] = [];
            if (g.hasAttachments) {
              const att = await graph(token, `users/${enc(box)}/messages/${enc(String(g.id))}/attachments`);
              for (const a of ((att.value as Row[]) || [])) {
                const mt = clean(a.contentType, 80).toLowerCase();
                if (a["@odata.type"] !== "#microsoft.graph.fileAttachment" || a.isInline || !READABLE.includes(mt)) continue;
                if (!a.contentBytes || Number(a.size) > 9_000_000 || files.length >= 4) continue;
                files.push({ name: clean(a.name, 160) || "attachment", media_type: mt, data: String(a.contentBytes) });
              }
            }
            read++;
            const ok = await handle({ messageId: mid, mailbox: box, from, fromName: clean(((g.from as Row)?.emailAddress as Row)?.name, 120),
              subject: clean(full.subject, 400), text: String((full.body as Row)?.content || ""), receivedAt: String(full.receivedDateTime || g.receivedDateTime), files }, cfg.token, tally, list);
            if (!ok) { stopped = true; more = true; break; }
          }
        }
        wm = String(g.receivedDateTime);
      }
      if (wm !== since) await setConfig(wmKey, wm);
      if (!stopped && msgs.length === 50) more = true;
     } catch (e) {
      console.error("mailbox", box, (e as Error).message);
      problems.push(`${box}: ${(e as Error).message.slice(0, 160)}`);
     }
    }
    if (readerDown) problems.push(`AI reader: ${readerDown.slice(0, 120)}. Emails are saved as drafts without it after three tries.`);
    await setConfig("last_run", JSON.stringify({ at: new Date().toISOString(), ok: !problems.length, inboxes: boxes.length, problems }));
    return json({ configured: true, looked_at: seen, read, tally, more, inboxes: boxes.length, problems });
  } catch (e) {
    console.error("collect", (e as Error).message);
    await setConfig("last_run", JSON.stringify({ at: new Date().toISOString(), ok: false, error: (e as Error).message.slice(0, 300) })).catch(() => {});
    return json({ configured: true, error: (e as Error).message }, 502);
  }
  }
});
