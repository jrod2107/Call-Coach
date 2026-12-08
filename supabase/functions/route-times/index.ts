import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// Drive times between a technician's stops, from Google Maps (Routes API, Compute Route Matrix).
// Used by the Route view's "Suggest a better order" button.
//   { points: [{ lat, lng }, ...] }  (2 to 15 points; the first is usually the shop)
//   -> { minutes: number[][], miles: number[][], source: "google" }   minutes[i][j] = drive from point i to point j
// Only map positions go to Google: never a name, address, phone or note. Nothing is saved or logged here.
// Plain driving times without live traffic, which Google bills at its lowest Routes rate.
// The Google key stays on the server; the page never sees it.
// Callers: signed-in office accounts (csr or admin) with the 6-digit code, the same rule as the Route view's feed.
//
// Secrets:
//   GOOGLE_MAPS_API_KEY   required (shared with address-suggest). "Routes API" must be enabled for it in Google Cloud.
//                         Until then this answers { error: "not_enabled" } and the page falls back to its own estimate.

const ALLOWED_ORIGINS = ["https://jrod2107.github.io", "http://localhost:8000", "http://localhost:5173"];
function cors(origin: string | null) {
  const o = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": o,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}

type Obj = Record<string, unknown>;

/* Office staff with the two-step code. verify_jwt alone lets the public key through, so the caller's
   own profile row decides (users can read their own profile but cannot change their role). */
const STAFF_ROLES = ["csr", "admin"];
function hasCode(jwt: string): boolean {
  try {
    const b = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(b + "=".repeat((4 - b.length % 4) % 4))).aal === "aal2";
  } catch { return false; }
}
async function isOffice(req: Request): Promise<"ok" | "nocode" | false> {
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!jwt.startsWith("eyJ")) return false;
  const url = Deno.env.get("SUPABASE_URL"), anon = Deno.env.get("SUPABASE_ANON_KEY");
  if (!url || !anon) return false;
  const h = { Authorization: `Bearer ${jwt}`, apikey: anon };
  const u = await fetch(`${url}/auth/v1/user`, { headers: h });
  if (u.status !== 200) return false;
  const uid = String(((await u.json()) as Obj)?.id || "");
  if (!uid) return false;
  const p = await fetch(`${url}/rest/v1/profiles?id=eq.${encodeURIComponent(uid)}&select=role`, { headers: h });
  if (p.status !== 200) return false;
  const rows = (await p.json()) as Obj[];
  if (!(Array.isArray(rows) && rows.length === 1 && STAFF_ROLES.includes(String(rows[0].role)))) return false;
  return hasCode(jwt) ? "ok" : "nocode";
}

// Points must sit in and around the service area (central Texas), so the function can't be used for anything else.
const BOX = { latMin: 28.5, latMax: 31.5, lngMin: -99.5, lngMax: -96.5 };
const MAX_POINTS = 15; // 15 x 15 = 225 pairs, well inside Google's 625 limit

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  const headers = { ...cors(origin), "Content-Type": "application/json" };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(origin) });
  if (req.method !== "POST") return reply(405, { error: "POST only" });

  const who = await isOffice(req);
  if (!who) return reply(401, { error: "Drive times are limited to signed-in office staff." });
  if (who === "nocode") return reply(403, { error: "You need your 6-digit sign-in code for this." });

  const key = Deno.env.get("GOOGLE_MAPS_API_KEY");
  if (!key) return reply(503, { error: "not_configured" });

  let body: Obj = {};
  try { body = (await req.json()) as Obj; } catch { return reply(400, { error: "bad json" }); }
  const raw = Array.isArray(body.points) ? body.points : [];
  if (raw.length < 2 || raw.length > MAX_POINTS) return reply(400, { error: `send 2 to ${MAX_POINTS} points` });
  const pts: { lat: number; lng: number }[] = [];
  for (const p of raw) {
    const lat = Number((p as Obj)?.lat), lng = Number((p as Obj)?.lng);
    if (!isFinite(lat) || !isFinite(lng) || lat < BOX.latMin || lat > BOX.latMax || lng < BOX.lngMin || lng > BOX.lngMax) {
      return reply(400, { error: "a point is outside the service area" });
    }
    pts.push({ lat: Math.round(lat * 1e5) / 1e5, lng: Math.round(lng * 1e5) / 1e5 });
  }

  const wp = pts.map((p) => ({ waypoint: { location: { latLng: { latitude: p.lat, longitude: p.lng } } } }));
  try {
    const r = await fetch("https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix", {
      method: "POST",
      headers: {
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": "originIndex,destinationIndex,duration,distanceMeters,condition",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ origins: wp, destinations: wp, travelMode: "DRIVE", routingPreference: "TRAFFIC_UNAWARE" }),
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) {
      const e = await r.json().catch(() => null) as { error?: { status?: string; message?: string } } | null;
      // Log Google's reason (about the key or request, never a location) so the cause can be found.
      console.log(`google refused: http ${r.status} ${e?.error?.status || ""} ${String(e?.error?.message || "").slice(0, 200)}`);
      if (r.status === 403) return reply(503, { error: "not_enabled" });
      return reply(502, { error: "Google did not answer.", google_status: r.status });
    }
    const rows = (await r.json()) as Obj[];
    const n = pts.length;
    const minutes: (number | null)[][] = Array.from({ length: n }, () => Array(n).fill(null));
    const miles: (number | null)[][] = Array.from({ length: n }, () => Array(n).fill(null));
    for (const x of Array.isArray(rows) ? rows : []) {
      const i = Number(x.originIndex ?? 0), j = Number(x.destinationIndex ?? 0);
      if (!(i >= 0 && i < n && j >= 0 && j < n)) continue;
      if (i === j) { minutes[i][j] = 0; miles[i][j] = 0; continue; }
      if (x.condition && x.condition !== "ROUTE_EXISTS") continue;
      const sec = parseFloat(String(x.duration || "").replace(/s$/, ""));
      if (isFinite(sec)) minutes[i][j] = Math.round(sec / 6) / 10;
      const m = Number(x.distanceMeters);
      if (isFinite(m)) miles[i][j] = Math.round(m / 160.934) / 10;
    }
    return reply(200, { minutes, miles, source: "google" });
  } catch {
    return reply(502, { error: "Google did not answer." });
  }
});
