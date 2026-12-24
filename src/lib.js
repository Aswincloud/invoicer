// Shared helpers: JSON responses, ids, HMAC signing, cookies, Resend email.

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

export const bad = (msg, status = 400) => json({ error: msg }, status);

export const uid = () => crypto.randomUUID();

// short random token for magic links / session ids
export function randToken(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const now = () => Date.now();

// ── HMAC-SHA256 signing (for tamper-proof session cookie) ─────────
async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}
export async function sign(value, secret) {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${value}.${b64}`;
}
export async function unsign(signed, secret) {
  const i = signed.lastIndexOf(".");
  if (i < 0) return null;
  const value = signed.slice(0, i);
  const expected = await sign(value, secret);
  // constant-time-ish compare
  if (expected.length !== signed.length) return null;
  let diff = 0;
  for (let j = 0; j < expected.length; j++) diff |= expected.charCodeAt(j) ^ signed.charCodeAt(j);
  return diff === 0 ? value : null;
}

// Hex digest, for verifying signatures produced by another service.
//
// Separate from sign()/unsign() above, which are base64url and carry the signed
// value inline — a cookie format, not a webhook one. A caller signing a request
// body sends the digest in a header, so hex is what it needs, and the two must
// not be confused: verifying a body against sign() would silently never match.
//
// Same shape as the shop's src/lib.js, deliberately — the shop already signs its
// Razorpay webhooks and chat-coupon calls this way, and one scheme across both
// services is one thing to get right instead of two.
export async function hmacHex(message, secret) {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time compare of two hex digests. Length is compared first and is not
// secret (a SHA-256 digest is always 64 chars), so returning early there leaks
// nothing an attacker could not already work out.
export function timingSafeEqualHex(a, b) {
  const x = String(a || "");
  const y = String(b || "");
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

// ── cookies ───────────────────────────────────────────────────────
export function parseCookies(req) {
  const out = {};
  const h = req.headers.get("cookie") || "";
  h.split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i <= 0) return;
    const raw = p.slice(i + 1).trim();
    // A value that is not valid percent-encoding is kept as it came. The header
    // carries every cookie on the parent domain, not just ours, and one stray
    // "%" from another app used to throw here - a 500 on every /api/ call
    // until that cookie expired.
    let value = raw;
    try { value = decodeURIComponent(raw); } catch { /* keep raw */ }
    out[p.slice(0, i).trim()] = value;
  });
  return out;
}
export function cookie(name, value, { maxAge = 60 * 60 * 24 * 30, del = false } = {}) {
  const parts = [
    `${name}=${del ? "" : encodeURIComponent(value)}`,
    "Path=/", "HttpOnly", "Secure", "SameSite=Lax",
    `Max-Age=${del ? 0 : maxAge}`,
  ];
  return parts.join("; ");
}

// Build a Resend `from` header. The verified address is fixed (RESEND_FROM_EMAIL);
// only the display name varies. Strip characters that could break the header or
// smuggle a second address (quotes, angle brackets, commas, newlines).
function fromHeader(env, name) {
  const addr = env.RESEND_FROM_EMAIL || "notify@aswincloud.com";
  const clean = String(name || "").replace(/[<>",;\r\n]/g, " ").trim().slice(0, 78);
  return clean ? `${clean} <${addr}>` : addr;
}

// ── Resend email (NOTE: User-Agent header is REQUIRED or Resend 403s /1010) ──
// `fromName` is an optional display name; `attachments` is an optional array of
// { filename, content } where content is base64 (Resend's attachment format).
export async function sendEmail(env, { to, subject, html, text, fromName, attachments, bcc }) {
  const key = env.RESEND_API_KEY;
  if (!key) return { ok: false, error: "RESEND_API_KEY not set" };
  const payload = {
    from: fromHeader(env, fromName),
    to: Array.isArray(to) ? to : [to],
    subject, html, text,
  };
  // The owner's blind copy of what a client was sent. Dropped when malformed or
  // already a recipient — an owner emailing their own address must not get two.
  const lower = new Set(payload.to.map((a) => String(a).trim().toLowerCase()));
  const blind = (Array.isArray(bcc) ? bcc : [bcc])
    .map((a) => String(a || "").trim()).filter((a) => isEmail(a) && !lower.has(a.toLowerCase()));
  if (blind.length) payload.bcc = blind;
  if (Array.isArray(attachments) && attachments.length) payload.attachments = attachments;
  // Never throws, like every other sender here: callers branch on `ok`. A
  // network failure used to escape as an exception instead - a 500 from the
  // sign-in form with its link still counted against the address, and an
  // order ingest that failed after the invoice was stored, which the shop's
  // retry then saw as a duplicate and never emailed.
  let r;
  try {
    r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "User-Agent": "invoicer/1.0 (+cloudflare-worker)",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
    return { ok: false, status: 0, error: timedOut ? "the email service did not answer in time" : "could not reach the email service" };
  }
  if (r.ok) return { ok: true, id: (await r.json().catch(() => ({}))).id };
  return { ok: false, status: r.status, error: await r.text().catch(() => "") };
}

export const isEmail = (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s || "");

// A configured base URL with any trailing slashes removed, so `${base}/i/...`
// never doubles the slash. A loop rather than /\/+$/: CodeQL flags that regex
// as polynomial on a string of many slashes (js/polynomial-redos), and the same
// pattern sat in five files. Config strings are short, so the loop is a few steps.
export function baseUrl(value, fallback = "") {
  let out = String(value || fallback || "");
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

/* The calendar date, "YYYY-MM-DD", at the business - not in UTC.

   A Worker's clock is UTC, and a date taken from toISOString() is the UTC
   date: every payment between midnight and 05:30 in India was written onto its
   invoice as the day before, and one in the small hours of 1 April or
   1 January landed in the previous financial or calendar year - on a document
   whose date is what the tax return is filed from. The zone is the business's,
   whoever the customer is; BUSINESS_TIMEZONE overrides it for a deployment
   outside India. An unknown zone name falls back rather than throwing. */
const DEFAULT_TZ = "Asia/Kolkata";
export function businessDate(ms, tz) {
  const at = new Date(Number(ms) || Date.now());
  const read = (zone) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(at).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  };
  try { return read(String(tz || "").trim() || DEFAULT_TZ); }
  catch { return read(DEFAULT_TZ); }
}

/* Is this state-changing request coming from our own pages?

   The session cookie is SameSite=Lax, which stops a cross-SITE form post from
   carrying it - but "site" is the registrable domain, so every other
   *.aswincloud.com host is same-site, and SameSite does nothing between
   those. Checking the Origin header closes that: a browser always sends it on
   a cross-origin POST/PUT/DELETE and page script cannot forge it.

   Neither header present means not a browser (curl, a script with a copied
   cookie) - that is not the attack this guards against, so it passes. */
export function sameOrigin(request, env, url) {
  const origin = request.headers.get("origin");
  if (origin) {
    return origin === url.origin || origin === baseUrl(env.APP_BASE_URL);
  }
  const site = request.headers.get("sec-fetch-site");
  return !site || site === "same-origin" || site === "none";
}

/* JSON safe to embed inside a <script> block.

   JSON.stringify escapes quotes but NOT the two-character sequence `</`, so a
   value containing `</script>` closes the block early and everything after it
   is parsed as HTML — arbitrary script execution on this page.

   That is reachable by someone who is not the invoice owner: client_name on a
   shop-raised invoice is whatever the customer typed at checkout (ingest.js
   maps it straight from `customer.name`). Escaping `<` as < is the fix —
   JSON.parse and the JS parser both read it back as `<`, so the value is
   unchanged, but the HTML tokeniser never sees a tag.

   U+2028/U+2029 are legal in JSON strings and were illegal in JS string
   literals before ES2019; escaped too, since this is pasted into source. */
export function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/[\u2028\u2029]/g, (c) =>
      (c === "\u2028" ? "\\u2028" : "\\u2029"));
}
