// Reading a Google Workspace mailbox for the work-order collector. Read only: it lists and opens mail, and never
// sends, moves, labels or deletes anything.
//
// Two ways to sign in. The Hub uses the single-account way when its three secrets are set (see
// googleTokenForOneMailbox below). The other way: a Google "service account" that the Workspace admin has allowed to act for staff mailboxes with
// one permission only, reading Gmail (scope gmail.readonly). The collector asks Google for a short-lived pass to
// read ONE mailbox (the one named in the settings), valid for an hour.
//
// The service@ address is a Google group. A group has no inbox of its own, so the collector reads the inbox of a
// person who is a member of the group and receives its mail.
//
// Google groups sometimes rewrite who an email is "from" (to "'Rentvine' via Service <service@...>") when the real
// sender's domain forbids being passed along. The real sender is then kept in X-Original-From / X-Original-Sender
// or Reply-To, so the sender is worked out from those first.

export type GHeader = { name: string; value: string };
export type GPart = { mimeType?: string; filename?: string; headers?: GHeader[]; body?: { data?: string; attachmentId?: string; size?: number }; parts?: GPart[] };
export type GMeta = { id: string; messageId: string; from: string; fromName: string; subject: string; receivedAt: string; problem?: string };
export type GFile = { name: string; media_type: string; data: string };

const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const API = "https://gmail.googleapis.com/gmail/v1/users";
const enc = encodeURIComponent;

const b64url = (bytes: Uint8Array) => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const b64urlText = (s: string) => b64url(new TextEncoder().encode(s));
// Gmail hands data over in the web-safe alphabet; the reader wants the ordinary one.
export const toStdB64 = (s: string) => { const t = s.replace(/-/g, "+").replace(/_/g, "/"); return t + "=".repeat((4 - (t.length % 4)) % 4); };
export const decodeText = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(toStdB64(s)), (c) => c.charCodeAt(0)));

// The private key as pasted into the secret: with real line breaks or with "\n" typed out.
function keyBytes(pem: string): Uint8Array {
  const body = pem.replace(/\\n/g, "\n").replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

export async function signedRequest(saEmail: string, pem: string, user: string, nowSec: number): Promise<string> {
  const head = b64urlText(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64urlText(JSON.stringify({ iss: saEmail, sub: user, scope: SCOPE, aud: "https://oauth2.googleapis.com/token", iat: nowSec, exp: nowSec + 3600 }));
  const key = await crypto.subtle.importKey("pkcs8", keyBytes(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${claim}`)));
  return `${head}.${claim}.${b64url(sig)}`;
}

export async function googleToken(saEmail: string, pem: string, user: string): Promise<string> {
  const assertion = await signedRequest(saEmail, pem, user, Math.floor(Date.now() / 1000));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  const j = await r.json().catch(() => ({}));
  // Never echo Google's reply in full: keep to its short error words.
  if (!r.ok || !j.access_token) throw new Error(`Google sign-in ${r.status}: ${String(j.error || "")} ${String(j.error_description || "").slice(0, 120)}`.trim());
  return String(j.access_token);
}

// The single-account way: a pass that the mailbox's own owner granted once, for reading that one mailbox only.
// If it ever leaked it could read that inbox and nothing else in the company.
export async function googleTokenForOneMailbox(clientId: string, clientSecret: string, refreshToken: string): Promise<string> {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Google sign-in ${r.status}: ${String(j.error || "")} ${String(j.error_description || "").slice(0, 120)}`.trim());
  if (j.scope && !String(j.scope).split(" ").every((x: string) => x === SCOPE)) throw new Error("Google sign-in: the permission is wider than read-only Gmail. Set it up again with read-only.");
  return String(j.access_token);
}

// Trouble with one email, not with the sign-in or with Gmail being too busy: those stop the run and cost the email nothing.
export const oneMailOnly = (e: unknown) => !/^Gmail (401|403|429):|^Google sign-in/.test((e as Error).message);
async function gmail(token: string, path: string): Promise<Record<string, unknown>> {
  const r = await fetch(`${API}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Gmail ${r.status}: ${String((j as { error?: { message?: string } })?.error?.message || "").slice(0, 160)}`);
  return j as Record<string, unknown>;
}

const header = (hs: GHeader[] | undefined, name: string) => (hs || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "";
// "Pat Sample <pat@example.com>" -> { name, address }
export function parseAddress(v: string): { name: string; address: string } {
  const m = v.match(/<([^<>\s]+@[^<>\s]+)>/) || v.match(/([^\s<>"',;]+@[^\s<>"',;]+)/);
  const address = (m ? m[1] : "").toLowerCase();
  const name = v.replace(/<[^>]*>/g, "").replace(/["']/g, "").replace(/\s+via\s+.*$/i, "").trim();
  return { name: name === address ? "" : name, address };
}
// Who really sent it, seeing through a group's rewritten From line.
export function realSender(hs: GHeader[], ownDomain: string): { name: string; address: string } {
  const from = parseAddress(header(hs, "From"));
  const own = (a: string) => !!ownDomain && a.endsWith("@" + ownDomain);
  for (const h of ["X-Original-From", "X-Original-Sender", "Reply-To"]) {
    const a = parseAddress(header(hs, h));
    if (a.address && !own(a.address) && (own(from.address) || !from.address)) return { name: a.name || from.name, address: a.address };
  }
  return from;
}

const MAX_PAGES = 100;   // of 100 emails each
// Mail that arrived after "since", oldest first. Only the envelope of each: who, when, subject.
export async function listSince(token: string, box: string, sinceIso: string, ownDomain: string, max = 60): Promise<{ msgs: GMeta[]; more: boolean }> {
  const after = Math.floor(new Date(sinceIso).getTime() / 1000);
  const ids: string[] = []; let page = ""; let more = false;
  // Gmail lists newest first, so walk every page to find the oldest. Stopping early would skip the oldest for good,
  // so a list too long to walk is a problem to report, never a reason to carry on.
  for (let i = 0; ; i++) {
    if (i === MAX_PAGES) throw new Error(`More than ${MAX_PAGES * 100} emails are waiting. Nothing was skipped. Set a later start date.`);
    const j = await gmail(token, `${enc(box)}/messages?q=${enc(`after:${after} -in:sent -in:draft -in:chats`)}&maxResults=100${page ? `&pageToken=${enc(page)}` : ""}`);
    for (const m of ((j.messages as { id: string }[]) || [])) ids.push(m.id);
    page = String(j.nextPageToken || ""); if (!page) break;
  }
  const oldest = ids.reverse().slice(0, max);          // the list came newest first
  if (ids.length > max) more = true;
  const msgs: GMeta[] = []; let bad = 0, at = sinceIso;
  for (const id of oldest) {
    // One email Gmail cannot show must not hold up the rest: it keeps its place in the line, marked with the problem.
    let j: Record<string, unknown>;
    try { j = await gmail(token, `${enc(box)}/messages/${enc(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=X-Original-From&metadataHeaders=X-Original-Sender&metadataHeaders=Reply-To`); }
    catch (e) {
      if (!oneMailOnly(e)) throw e;
      if (/^Gmail 404:/.test((e as Error).message)) continue;        // deleted since it was listed
      if (++bad === oldest.length && bad > 1) throw e;               // none could be shown: that is Gmail, not the emails
      msgs.push({ id, messageId: `gmail-${id}`, from: "", fromName: "", subject: "", receivedAt: at, problem: (e as Error).message });
      continue;
    }
    const hs = ((j.payload as GPart)?.headers) || [];
    const who = realSender(hs, ownDomain);
    at = new Date(Number(j.internalDate || 0)).toISOString();
    msgs.push({ id, messageId: header(hs, "Message-ID").trim().slice(0, 400) || `gmail-${id}`, from: who.address, fromName: who.name.slice(0, 120),
      subject: header(hs, "Subject").slice(0, 400), receivedAt: at });
  }
  msgs.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  return { msgs, more };
}

const htmlToText = (h: string) => h.replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n").replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, " ").split("\n").map((l) => l.trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();

// The words of the email (plain text when there is one, otherwise the web version with its markup removed) and
// the attachments worth reading, still to be fetched.
export function unpack(payload: GPart, readable: string[]): { text: string; wanted: { name: string; media_type: string; attachmentId?: string; data?: string; size: number }[] } {
  let plain = "", html = ""; const wanted: { name: string; media_type: string; attachmentId?: string; data?: string; size: number }[] = [];
  const walk = (p: GPart) => {
    const mt = String(p.mimeType || "").toLowerCase();
    const inline = /inline/i.test(header(p.headers, "Content-Disposition"));
    if (p.filename) {
      if (!inline && readable.includes(mt)) wanted.push({ name: p.filename.slice(0, 160), media_type: mt, attachmentId: p.body?.attachmentId, data: p.body?.data, size: Number(p.body?.size || 0) });
    } else if (mt === "text/plain" && p.body?.data) plain += decodeText(p.body.data) + "\n";
    else if (mt === "text/html" && p.body?.data) html += decodeText(p.body.data) + "\n";
    for (const c of p.parts || []) walk(c);
  };
  walk(payload);
  return { text: plain.trim() || htmlToText(html), wanted };
}

export async function readFull(token: string, box: string, id: string, readable: string[]): Promise<{ subject: string; text: string; receivedAt: string; files: GFile[] }> {
  const j = await gmail(token, `${enc(box)}/messages/${enc(id)}?format=full`);
  const payload = (j.payload as GPart) || {};
  const { text, wanted } = unpack(payload, readable);
  const files: GFile[] = [];
  for (const w of wanted) {
    if (files.length >= 4 || w.size > 9_000_000) continue;
    let data = w.data || "";
    if (!data && w.attachmentId) data = String((await gmail(token, `${enc(box)}/messages/${enc(id)}/attachments/${enc(w.attachmentId)}`)).data || "");
    if (data) files.push({ name: w.name || "attachment", media_type: w.media_type, data: toStdB64(data) });
  }
  return { subject: header(payload.headers, "Subject").slice(0, 400), text, receivedAt: new Date(Number(j.internalDate || 0)).toISOString(), files };
}
