// Print a receipt on the thermal printer at the office.
//
// The printer is Bluetooth and sits on a LAN this Worker cannot reach, so the
// job goes: browser -> here -> cloudflared tunnel -> a small relay on that LAN
// -> ESP32 BLE bridge -> printer. This module is only the middle hop.
//
// ── Auth ─────────────────────────────────────────────────────────────────────
//
// Inbound is session-authenticated: the route sits below the cookie gate in
// index.js, so `user` is already known.
//
// Outbound carries its own HMAC, the same scheme the shop uses to call
// /api/ingest/order (see ingest.js). The relay's hostname is public — anyone
// who finds it could otherwise print anything they liked on Aswin's printer,
// which is at best a paper-waster and at worst someone printing a fake receipt.

import { maySend } from "./access.js";
import { json, bad, hmacHex } from "./lib.js";

// Measured over three days of real jobs: a successful print takes 16.3–24.1s,
// and the relay serialises them, so a second job waits behind the first.
//
// The bridge also drops off WiFi intermittently, which the printer script now
// retries (up to ~11s of extra attempts) rather than failing the job outright.
// A recovered print therefore lands around 27–35s. At the old 45s the slowest
// of those would abort here while the relay kept printing — reporting failure
// on a receipt that physically came out, which is worse than waiting. 60s
// keeps the honest-but-slow case honest, and still well under the relay's 180s.
const RELAY_TIMEOUT_MS = 60_000;

// Matches the client-side cap in index.js for emailed PDFs. A 57mm receipt is
// ~11KB of base64; this is generous while still bounding what we forward.
const MAX_PDF_B64 = 8_000_000;

// Send the signed job to the relay. Shaped like sendEmail() in lib.js:
// { ok: true } or { ok: false, status, error }, so the caller decides the HTTP
// status rather than this function throwing.
async function sendToRelay(env, raw) {
  const signature = await hmacHex(raw, env.PRINT_RELAY_SECRET);
  try {
    const r = await fetch(env.PRINT_RELAY_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-print-signature": signature,
      },
      body: raw,                       // the exact bytes that were signed
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.ok === false) {
      return { ok: false, status: r.status, error: d.error || `relay ${r.status}` };
    }
    return { ok: true };
  } catch (e) {
    // TimeoutError from AbortSignal, or a network failure reaching the tunnel.
    const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
    return {
      ok: false,
      status: timedOut ? 504 : 502,
      error: timedOut
        ? "the printer did not respond in time"
        : `could not reach the printer: ${e?.message || e}`,
    };
  }
}

// Who is allowed to make paper come out of a machine in someone's house.
//
// Being signed in is NOT sufficient: magic-link signup is open (authRequest in
// index.js applies no allowlist, unlike the OAuth path), so anyone who can
// receive email could otherwise print here as often as they liked. This is a
// physical side effect in a private space, so it gets an explicit allowlist
// read from config — never from the request.
//
// Defaults to INVOICE_OWNER_EMAIL, which is already the "whose business is
// this" var, so a single-user deploy needs no extra configuration.
// The same rule as every other outward action - see src/access.js. Kept under
// this name for the callers below; PRINT_ALLOWED_EMAILS still honoured.
const mayPrint = maySend;

export async function printReceipt(env, user, b) {
  // Kill switch first, so a disabled feature does no work and reaches nothing.
  if (String(env.PRINT_ENABLED ?? "").toLowerCase() !== "true") {
    return json({ error: "printing is disabled" }, 503);
  }

  if (!mayPrint(env, user.email)) {
    return json({ error: "this account cannot print" }, 403);
  }

  // Fail CLOSED, and with the same message as the kill switch: without the
  // secret or the URL there is nothing to sign or nowhere to send, and an
  // outsider should not be able to tell a misconfigured deploy from a
  // deliberately disabled one.
  if (!env.PRINT_RELAY_SECRET || !env.PRINT_RELAY_URL) {
    console.error("PRINT_RELAY_SECRET or PRINT_RELAY_URL is not set — refusing");
    return json({ error: "printing is disabled" }, 503);
  }

  const pdf = typeof b.pdfBase64 === "string" ? b.pdfBase64.trim() : "";
  if (!pdf || pdf.length > MAX_PDF_B64 || !/^[A-Za-z0-9+/=]+$/.test(pdf)) {
    return bad("a base64 PDF is required");
  }

  // Serialise ONCE. hmacHex signs a string, and the relay verifies the raw
  // bytes it receives — re-stringifying would produce different bytes and the
  // signature would never match. `ts` rides inside the signed body so it is
  // covered by the same signature and cannot be replayed with a fresh clock.
  const raw = JSON.stringify({
    pdfBase64: pdf,
    ts: Date.now(),
    by: user.email || "",
  });

  const res = await sendToRelay(env, raw);
  if (!res.ok) return json({ error: res.error }, res.status || 502);
  return json({ ok: true });
}

// ── POST /api/print/label — a 4x6 shipping label ─────────────────────────────
//
// The browser draws the label at the label printer's own resolution (203 dpi,
// 812 x 1218 dots) and sends it as a 1-bit bitmap; see public/js/label.js. It
// rides the same signed relay as receipts, with kind "label", and the relay
// wraps it in TSPL for the Helett on the Pi (tejprint-relay.py). Same gates as
// printReceipt: kill switch, allow-list, fail closed without the secret.
const LABEL_MAX_W_BYTES = 104;     // 832 dots, the head's full width
const LABEL_MAX_H = 1240;          // a little over 6 in

export async function printLabel(env, user, b) {
  if (String(env.PRINT_ENABLED ?? "").toLowerCase() !== "true") {
    return json({ error: "printing is disabled" }, 503);
  }
  if (!mayPrint(env, user.email)) return json({ error: "this account cannot print" }, 403);
  if (!env.PRINT_RELAY_SECRET || !env.PRINT_RELAY_URL) {
    console.error("PRINT_RELAY_SECRET or PRINT_RELAY_URL is not set — refusing");
    return json({ error: "printing is disabled" }, 503);
  }
  const wb = Number(b.widthBytes), h = Number(b.height);
  if (!Number.isInteger(wb) || !Number.isInteger(h) || wb < 1 || wb > LABEL_MAX_W_BYTES || h < 1 || h > LABEL_MAX_H) {
    return bad("bad label size");
  }
  const bm = typeof b.bitmapBase64 === "string" ? b.bitmapBase64.trim() : "";
  // Exact decoded length: wb*h bytes, no more, no fewer. (Comparing base64
  // lengths alone is not enough: n and n-1 bytes can encode to the same
  // length.) Anything else is not this label and is not sent to a printer.
  const pad = bm.endsWith("==") ? 2 : bm.endsWith("=") ? 1 : 0;
  if (bm.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(bm) || (bm.length / 4) * 3 - pad !== wb * h) {
    return bad("a 1-bit label bitmap is required");
  }
  const name = String(b.name || "").replace(/[^\w .#/-]/g, "").slice(0, 40);
  const raw = JSON.stringify({ kind: "label", bitmapBase64: bm, widthBytes: wb, height: h, name, ts: Date.now(), by: user.email || "" });
  const res = await sendToRelay(env, raw);
  if (!res.ok) return json({ error: res.error }, res.status || 502);
  return json({ ok: true });
}
