/* Shipments on an invoice: the courier and tracking number, the two WhatsApp
 * updates about them, live status from ShipTrack, and the lookup the support
 * bot uses when a customer asks "where is my parcel?" on WhatsApp.
 *
 * Why this lives on the invoice: a customer who paid Aswin directly has no shop
 * order anywhere. The invoice is the order record, it already carries the
 * customer's phone, and it is what Aswin reopens to say "shipped".
 *
 * ── The security rule for the bot lookup ─────────────────────────────────────
 *
 * Same one as the shop's chat order lookup. The LLM supplies NEITHER the caller
 * nor the identity:
 *
 *   - THAT THE CALLER IS THE BOT: HMAC-SHA256 over the raw body with
 *     INVOICER_CHAT_SECRET, plus a timestamp, so a captured request is not a
 *     permanent read of someone's shipments.
 *   - WHICH CUSTOMER: the phone number Meta verified as the WhatsApp sender,
 *     read by the bot off the Chatwoot contact. Nobody types it.
 *
 * Invoicer has many accounts. Every query here is scoped to the ONE owner named
 * in INVOICE_OWNER_EMAIL, read from config and never from the request, so this
 * endpoint cannot be pointed at another user's invoices however it is called.
 */

import { json, bad, now, hmacHex, timingSafeEqualHex, baseUrl } from "./lib.js";
import { WA_ENV, toE164, waConfigured, sendTemplate } from "./wa.js";
import { balanceOf } from "./invoice-html.js";

/* ShipTrack's carriers. Ids are what its API and /track/ links take; names are
 * what goes into the customer's message. Kept in step with
 * https://shiptrack.aswincloud.com/api/carriers by hand — it changes rarely, and
 * a dropdown must not depend on a network call to render.
 *
 * linkOnly: ShipTrack has no live status for it, only a link. DTDC's tracking is
 * behind a captcha, so ShipTrack's /track/dtdc/<awb> forwards to DTDC's own
 * page. The customer still gets a working Track button; the delivery cron never
 * asks ShipTrack for its status (see checkDeliveries). */
export const CARRIERS = [
  { id: "bluedart",   name: "Blue Dart" },
  { id: "delhivery",  name: "Delhivery" },
  { id: "dtdc",       name: "DTDC", linkOnly: true },
  { id: "shiprocket", name: "Shiprocket" },
  { id: "stcourier",  name: "ST Courier" },
  { id: "tpc",        name: "The Professional Couriers" },
];

export const carrierName = (id) =>
  (CARRIERS.find((c) => c.id === String(id || "").toLowerCase()) || {}).name || "";

export const isCarrier = (id) => CARRIERS.some((c) => c.id === String(id || "").toLowerCase());

// A carrier with a tracking link but no live status (see CARRIERS).
export const isLinkOnly = (id) => CARRIERS.some((c) => c.id === String(id || "").toLowerCase() && c.linkOnly);
const LINK_ONLY_IDS = CARRIERS.filter((c) => c.linkOnly).map((c) => c.id);

/* The shop's courier is FREE TEXT ("Blue Dart", "DTDC", "local courier"); the
 * shipped template needs a display name for {{4}} and, for its Track button, a
 * ShipTrack carrier id. This maps what a person typed to both.
 *
 *   { id, name }   id is a ShipTrack carrier id or "" when ShipTrack cannot track
 *                  it; name is what the message says — the carrier's proper name
 *                  when known, otherwise the text as typed, trimmed.
 *
 * Letters only for the match, so "Blue Dart", "blue-dart" and "BLUEDART" all
 * resolve; "The Professional Couriers" and "TPC" both reach tpc. Anything else is
 * named but not tracked, and the caller decides what the button does. */
export function shopCourier(raw) {
  const text = String(raw ?? "").trim().slice(0, 60);
  const key = text.toLowerCase().replace(/[^a-z]/g, "");
  const id =
    /^bluedart/.test(key)                   ? "bluedart"  :
    /^delhivery/.test(key)                  ? "delhivery" :
    /^dtdc/.test(key)                       ? "dtdc"      :
    /^shiprocket/.test(key)                 ? "shiprocket" :
    /^stcourier/.test(key)                  ? "stcourier" :
    (key === "tpc" || /professional/.test(key)) ? "tpc" : "";
  return { id, name: id ? carrierName(id) : text };
}

/* A tracking number as typed by a person: spaces and stray punctuation gone,
 * upper-cased. Anything outside 4..40 chars of letters/digits/dash is refused
 * rather than sent to a courier as-is. */
export function normalizeAwb(raw) {
  const s = String(raw ?? "").trim().toUpperCase().replace(/[\s.]/g, "");
  if (!/^[A-Z0-9-]{4,40}$/.test(s)) return "";
  return s;
}

const shiptrackBase = (env) => baseUrl(env.SHIPTRACK_BASE_URL, "https://shiptrack.aswincloud.com");

/* The link a customer can open. */
export const trackUrl = (env, carrier, awb) =>
  carrier && awb
    ? `${shiptrackBase(env)}/track/${encodeURIComponent(carrier)}/${encodeURIComponent(awb)}`
    : "";

/* Live status from ShipTrack's public API. Never throws. Returns
 *   { ok:true, status, eta, lastEvent:{description,location,timestamp}, fetchedAt }
 * or { ok:false, error } where error is ShipTrack's own code when it gave one
 * ("not_found", "rate_limited", "upstream_error", "invalid_input") so callers can
 * tell "the courier does not know this number" from "ShipTrack is down". */
export async function trackShipment(env, carrier, awb, { timeoutMs = 8000 } = {}) {
  if (!isCarrier(carrier) || !awb) return { ok: false, error: "invalid_input" };
  // No live status to fetch; ShipTrack would only redirect to the courier's page.
  if (isLinkOnly(carrier)) return { ok: false, error: "link_only" };
  const url = `${shiptrackBase(env)}/api/track/${encodeURIComponent(carrier)}/${encodeURIComponent(awb)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { "user-agent": "invoicer-shipment/1.0" }, signal: ctrl.signal });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: d.error || `http_${r.status}`, message: d.message || "" };
    const events = Array.isArray(d.events) ? d.events : [];
    const last = events.length
      ? events.reduce((a, b) => (String(a.timestamp) > String(b.timestamp) ? a : b))
      : null;
    return {
      ok: true,
      status: String(d.status || "unknown"),
      eta: d.estimatedDelivery || null,
      lastEvent: last ? { description: last.description || "", location: last.location || "", timestamp: last.timestamp || "" } : null,
      fetchedAt: d.fetchedAt || new Date().toISOString(),
    };
  } catch (e) {
    return { ok: false, error: e?.name === "AbortError" ? "timeout" : "network", message: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

export const isDelivered = (track) => !!(track && track.ok && track.status === "delivered");
// ShipTrack normalises every carrier's wording ("Out For Delivery", "OFD", …)
// to this one status.
export const isOutForDelivery = (track) => !!(track && track.ok && track.status === "out_for_delivery");

/* Epoch ms for "when was it delivered", from the courier's own event time when
 * there is one, else now. A date on the message should be the courier's. */
export function deliveredAtFrom(track) {
  const ts = track && track.lastEvent && track.lastEvent.timestamp;
  const t = ts ? Date.parse(ts) : NaN;
  return Number.isFinite(t) ? t : now();
}

// ── the two follow-up templates ───────────────────────────────────
//
// Both mirror templates that already exist on the WABA. The placeholder ORDER
// below is the template's, so the params here must stay in this order:
//
//   order_shipped_link   Hi {{1}}, good news! 🎉 Your order {{2}} from {{3}} has
//                        been shipped via {{4}}. 📦 Tracking ID: {{5}} You can
//                        track your package using the button below.
//                        + a dynamic URL button, see shippedButtonParam.
//   order_delivered_new  Hi {{1}}, your order {{2}} from {{3}} has been
//                        delivered successfully. 🎉 ...
//
// The shipped template carries the tracking LINK as its URL button; the
// delivered one has no button.

const tplShipped   = (env) => env.WA_TEMPLATE_SHIPPED   || "order_shipped_link";
const tplShippedTogether = (env) => env.WA_TEMPLATE_SHIPPED_TOGETHER || "orders_shipped_together";
const tplDelivered = (env) => env.WA_TEMPLATE_DELIVERED || "order_delivered_new";
const tplOutForDelivery = (env) => env.WA_TEMPLATE_OFD || "order_out_for_delivery";
const lang = (env) => env[WA_ENV.lang] || "en";

/* A Meta URL button is a FIXED prefix set on the template plus one dynamic
 * suffix sent per message. order_shipped_link's button is
 *
 *   https://shiptrack.aswincloud.com/track/{{1}}
 *
 * so the suffix is "<carrier>/<awb>" — NOT "track/<carrier>/<awb>", which
 * produced .../track/track/bluedart/... once. If the template is ever
 * recreated with a different prefix, set WA_SHIPPED_BUTTON_BASE to that
 * prefix (with its trailing slash) and the suffix follows. A prefix that is
 * not a prefix of the link at all sends the whole link, which Meta will show
 * doubled - that is the visible failure. */
const shippedButtonBase = (env) =>
  String(env.WA_SHIPPED_BUTTON_BASE || `${shiptrackBase(env)}/track/`);

export function shippedButtonParam(env, courier, awb) {
  const url = trackUrl(env, courier, awb);
  const base = shippedButtonBase(env);
  return url.startsWith(base) ? url.slice(base.length) : url;
}

const who = (inv) => String(inv.client_name || "").trim() || "there";
const biz = (inv) => String(inv.biz_name || "").trim() || "us";

export function shippedParams(inv, courier, awb, courierName = "") {
  return [who(inv), String(inv.number || ""), biz(inv),
          courierName || carrierName(courier) || String(courier || ""), String(awb || "")];
}
/* order_out_for_delivery (2026-10-21): {{1}} customer, {{2}} order number,
 * {{3}} business, {{4}} courier; Track button as on the shipped message. */
export function outForDeliveryParams(inv) {
  return [who(inv), String(inv.number || ""), biz(inv),
          carrierName(inv.courier) || String(inv.courier || "") || "the courier"];
}
export function buildOutForDeliveryMessage(env, { to, inv }) {
  return {
    messaging_product: "whatsapp", to, type: "template",
    template: { name: tplOutForDelivery(env), language: { code: lang(env) },
                components: [
                  bodyComponent(outForDeliveryParams(inv)),
                  { type: "button", sub_type: "url", index: "0",
                    parameters: [{ type: "text", text: shippedButtonParam(env, inv.courier || "other", inv.tracking_id) }] },
                ] },
  };
}

export function deliveredParams(inv) {
  return [who(inv), String(inv.number || ""), biz(inv)];
}

const bodyComponent = (params) => ({
  type: "body",
  parameters: params.map((text) => ({ type: "text", text })),
});

/* `courier` is a ShipTrack carrier id, or "" for one ShipTrack cannot track.
 * `courierName` is what the message calls it; when blank it is derived from the
 * id. The button's URL is a FIXED ShipTrack prefix plus this suffix, so it can
 * only ever open ShipTrack — for an unknown courier the suffix is `other/<awb>`,
 * which ShipTrack renders as "Unknown carrier" with the awb shown. Honest, and
 * the customer still has the tracking id in the body to use on the courier's own
 * site. (A generic "open the shop" button is not possible: Meta fixes the prefix
 * on the approved template.) */
export function buildShippedMessage(env, { to, inv, courier, awb, courierName = "" }) {
  const id = courier || "other";
  return {
    messaging_product: "whatsapp", to, type: "template",
    template: { name: tplShipped(env), language: { code: lang(env) },
                components: [
                  bodyComponent(shippedParams(inv, courier, awb, courierName)),
                  // The template's one URL button, index 0.
                  { type: "button", sub_type: "url", index: "0",
                    parameters: [{ type: "text", text: shippedButtonParam(env, id, awb) }] },
                ] },
  };
}

/* orders_shipped_together (submitted 2026-10-27): several shop orders in one
 * parcel. {{1}} customer, {{2}} how many orders, {{3}} business, {{4}} courier,
 * {{5}} the order numbers, {{6}} tracking id; the Track button as on the
 * single-order message. `invs` leads with the order the parcel went to. */
export function shippedTogetherParams(invs, courier, awb, courierName = "") {
  const lead = invs[0];
  const numbers = invs.map((i) => String(i.number || "")).filter(Boolean).join(", ").slice(0, 300);
  return [who(lead), String(invs.length), biz(lead),
          courierName || carrierName(courier) || String(courier || ""), numbers, String(awb || "")];
}
export function buildShippedTogetherMessage(env, { to, invs, courier, awb, courierName = "" }) {
  return {
    messaging_product: "whatsapp", to, type: "template",
    template: { name: tplShippedTogether(env), language: { code: lang(env) },
                components: [
                  bodyComponent(shippedTogetherParams(invs, courier, awb, courierName)),
                  { type: "button", sub_type: "url", index: "0",
                    parameters: [{ type: "text", text: shippedButtonParam(env, courier || "other", awb) }] },
                ] },
  };
}

/* order_delay_notice (approved 2026-10-20): {{1}} customer, {{2}} order number,
 * {{3}} business, {{4}} why — completes "Your order is delayed because …",
 * {{5}} when courier services are expected back. Both free-text fields are the
 * owner's, typed per send; cleaned to one line, since Meta refuses a parameter
 * with a newline, a tab or four spaces in a row. */
// Clamped first, so nothing after it scans more than `max` characters; and the
// trailing full stops are dropped with a plain loop, because an anchored
// /[.\s]+$/ backtracks quadratically on a long run of spaces (CodeQL
// js/polynomial-redos). Whitespace is already single spaces by then.
export function delayText(s, max) {
  let t = String(s || "").slice(0, max * 4).replace(/\s+/g, " ").trim().slice(0, max);
  let end = t.length;
  while (end > 0 && (t[end - 1] === "." || t[end - 1] === " ")) end--;
  return t.slice(0, end);
}
export function delayInput(b) {
  return { reason: delayText(b?.reason, 160), until: delayText(b?.until, 40) };
}
export function delayParams(inv, { reason, until }) {
  return [who(inv), String(inv.number || ""), biz(inv), reason, until];
}
export function buildDelayMessage(env, { to, inv, reason, until }) {
  return {
    messaging_product: "whatsapp", to, type: "template",
    template: { name: env.WA_TEMPLATE_DELAY || "order_delay_notice", language: { code: lang(env) },
                components: [bodyComponent(delayParams(inv, { reason, until }))] },
  };
}

export function buildDeliveredMessage(env, { to, inv }) {
  return {
    messaging_product: "whatsapp", to, type: "template",
    template: { name: tplDelivered(env), language: { code: lang(env) },
                components: [bodyComponent(deliveredParams(inv))] },
  };
}

/* The message as the customer will read it, for the confirmation preview.
 *
 * This is the template TEXT with the same params the send uses substituted in,
 * so what the preview shows is what goes out. If a template is edited in Meta
 * Business Manager, edit the matching string here too — Meta only ever sends
 * its own copy, so a drift shows in the preview, never in the message.
 *
 * Copied from Meta Business Manager on 20 Sep 2026, line breaks included (the
 * template LIST view flattens them; the editor shows them). None of the three
 * has a header or footer; `button` is the shipped template's URL button, shown
 * in the preview with the link it will open. */
const TEMPLATE_TEXT = {
  invoice: {
    // The template's DOCUMENT header: the invoice PDF, shown as a file card
    // above the text. Stated in the preview so the owner sees what is sent.
    header: "📄 (invoice PDF attached)",
    body: "Hi {{1}}, thank you for your order! 🎉\n" +
          "Your order {{2}} from {{3}} has been confirmed successfully.\n" +
          "We’ll let you know once your order has been shipped.\n" +
          "Thank you for shopping with us! ❤️",
  },
  request: {
    header: "📄 (invoice PDF attached)",
    body: "Hi {{1}}, your invoice {{2}} for {{3}} from {{4}} is ready. The invoice is attached. " +
          "You can pay securely online by card, UPI or net banking using the button below.",
    buttons: ["Pay online"],
  },
  ofd: {
    header: "Out for Delivery",
    body: "Hi {{1}}, your order {{2}} from {{3}} is out for delivery today! 🚚\n\n" +
          "It's with {{4}} and should reach you soon. Please keep your phone handy for the delivery partner.\n\n" +
          "You can follow it live using the button below.",
    buttons: ["Track Package"],
  },
  delay: {
    header: "Update on your order",
    body: "Hi {{1}}, a quick update on your order {{2}} from {{3}}.\n\n" +
          "Your order is delayed because {{4}}. We expect courier services to resume by {{5}}, " +
          "and your order will be on its way as soon as they do.\n\n" +
          "We're sorry for the wait, and thank you for your patience.",
    buttons: [],
  },
  // invoice_balance_due: the request for an invoice part-paid by hand.
  balance: {
    header: "📄 (invoice PDF attached)",
    body: "Hi {{1}}, here is your updated invoice {{2}} from {{3}}.\n\n" +
          "Invoice total: {{4}}\nReceived so far: {{5}}\nBalance due: *{{6}}*\n\n" +
          "The invoice is attached. You can pay the balance securely online by card, UPI or net banking using the button below.",
    buttons: ["Pay balance"],
  },
  shipped: {
    body: "Hi {{1}}, good news! 🎉\n" +
          "Your order {{2}} from {{3}} has been shipped via {{4}}.\n" +
          "📦 Tracking ID: {{5}}\n" +
          "You can track your package using the button below.",
    button: "Track your package",
  },
  delivered: {
    body: "Hi {{1}}, your order {{2}} from {{3}} has been delivered successfully. 🎉\n" +
          "We hope you enjoy your purchase!\n" +
          "Thank you for shopping with us. ❤️",
  },
};

export function previewText(kind, params, { buttonUrl = "", buttonUrls = [] } = {}) {
  const t = TEMPLATE_TEXT[kind];
  if (!t) return "";
  const body = t.body.replace(/\{\{(\d+)\}\}/g, (_, n) => String(params[Number(n) - 1] ?? ""));
  const head = t.header ? `${t.header}\n\n` : "";
  if (t.buttons) return `${head}${body}\n\n` + t.buttons.map((b, i) => `[ ${b} ] → ${buttonUrls[i] || ""}`).join("\n");
  return t.button ? `${head}${body}\n\n[ ${t.button} ] → ${buttonUrl}` : `${head}${body}`;
}

// ── the owner ─────────────────────────────────────────────────────

/* The one account whose invoices the bot may read, and whose parcels the cron
 * follows. From config, never from a request (see the header). */
export async function ownerUser(env) {
  const email = String(env.INVOICE_OWNER_EMAIL || "").trim().toLowerCase();
  if (!email) return null;
  return env.DB.prepare("SELECT * FROM users WHERE lower(email)=?").bind(email).first();
}

// ── bot lookup: POST /api/chat/shipments ──────────────────────────

const MAX_SHIPMENTS = 5;
const MAX_SKEW_MS = 5 * 60 * 1000;     // matches the shop's chat endpoints
const LOOKBACK_MS = 120 * 24 * 60 * 60 * 1000;

/* Verifying a quoted invoice when the phone does not match.
 *
 * The customer quoted a number, but the message came from a phone that is not
 * on that invoice (or the invoice has none). The number alone proves little —
 * they are guessable — so the customer is asked for something printed on the
 * document they hold: the name it is billed to, the amount, or the business
 * that billed them. Any one matching is enough. The comparison happens HERE,
 * on what the customer typed (`hints`), never in the model.
 *
 * Returns which field matched ("name" | "amount") or "".
 *
 * The biller was a third factor and is not any more. The business name is on
 * the public website and on every receipt - anyone can type "Aswin3DPrints" -
 * so it proved nothing about WHO was asking. Only facts the customer would know
 * from having the invoice count: their own name as billed, or the amount. */
const normText = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

export function amountsIn(text) {
  // "₹1,299.00", "1299", "Rs 350" -> [1299, 350]. Digits-with-separators only.
  return [...String(text || "").matchAll(/\d[\d,]*(?:\.\d+)?/g)]
    .map((m) => Number(m[0].replace(/,/g, "")))
    .filter((n) => Number.isFinite(n));
}

// More distinct figures than this in what the customer typed and the amount is
// not accepted at all: one message can otherwise carry hundreds of guesses, and
// "any one matching is enough" turns into "try them all". A real customer
// states one amount; the headroom is for the phone number, pincode or date that
// may sit in the same few messages.
const MAX_AMOUNT_CANDIDATES = 6;

const words = (s) => String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// The same ceiling for names as for amounts, and for the same reason: "any one
// matching is enough" must not become "list them all". A customer's few
// messages hold a few dozen different words; a list of names holds hundreds.
const MAX_NAME_WORDS = 40;

// Words that open a billed-to name without being the customer's name. The
// first-word rule skips them: "Mrs Lakshmi Narayanan" is matched on "lakshmi",
// not on a "mrs" that turns up in anybody's sentence.
const NOT_A_NAME = new Set(["mr", "mrs", "ms", "miss", "dr", "sri", "shri", "smt", "thiru",
  "sir", "madam", "the", "shop", "store", "new", "prof"]);

export function hintMatches(inv, hints) {
  const texts = (Array.isArray(hints) ? hints : []).map((h) => String(h || "")).filter(Boolean);
  if (!texts.length) return "";
  const joined = texts.join(" \n ");

  // Name: the full billed-to name, or its first word when that is 3+ letters
  // ("Vennila" for "Vennila R"), titles aside. Two letters would match half
  // the alphabet.
  // Compared word by word, not as a substring of everything typed: "Ram" must
  // not be found inside "program", nor a name assembled across two words.
  const typed = words(joined);
  const name = words(inv.client_name);
  const whole = name.join("");
  const nameAllowed = new Set(typed).size <= MAX_NAME_WORDS;
  if (nameAllowed && whole.length >= 3) {
    if (typed.includes(whole)) return "name";                       // "VennilaR"
    for (let i = 0; name.length > 1 && i + name.length <= typed.length; i++) {
      if (name.every((w, k) => typed[i + k] === w)) return "name";  // "vennila r"
    }
    // Billed "Senthilkumar", typed "Senthil Kumar": two real words side by
    // side. Each half must be 3+ letters, so "an and" is still not "Anand".
    for (let i = 0; i + 1 < typed.length; i++) {
      if (typed[i].length >= 3 && typed[i + 1].length >= 3 && typed[i] + typed[i + 1] === whole) return "name";
    }
  }
  // Skipped only when a usable word follows; "Sri R" is still matched on "sri".
  const first = name.find((w) => !NOT_A_NAME.has(w) && w.length >= 3) || name[0];
  if (nameAllowed && first && first.length >= 3 && typed.includes(first)) return "name";

  // Amount: the invoice total, to the rupee or exactly. "350" matches 350.00.
  // The invoice's own number is taken out first - it is what the customer
  // quoted to get here, so its digits ("INV-AC-2026-5732") prove nothing.
  const total = Number(inv.total);
  if (Number.isFinite(total) && total > 0) {
    // Only a number long enough to be one: a hand-typed "12" must not be cut
    // out of the middle of "1250".
    const number = String(inv.number || "").trim().toUpperCase();
    const text = number.length >= 6 ? joined.toUpperCase().split(number).join(" ") : joined;
    const candidates = [...new Set(amountsIn(text))];
    if (candidates.length <= MAX_AMOUNT_CANDIDATES) {
      for (const n of candidates) {
        if (Math.abs(n - total) < 0.005 || Math.round(n) === Math.round(total)) return "amount";
      }
    }
  }

  return "";
}

export async function chatShipmentsHandler(request, env) {
  // Fails CLOSED: without the secret nothing here can tell the bot from anyone.
  if (!env.INVOICER_CHAT_SECRET) {
    console.error("chat shipments lookup is not configured — refusing");
    return json({ error: "unavailable" }, 503);
  }
  const raw = await request.text();
  const signature = request.headers.get("x-chat-signature") || "";
  if (!signature) return bad("unauthorized", 401);
  const expected = await hmacHex(raw, env.INVOICER_CHAT_SECRET);
  if (!timingSafeEqualHex(expected, signature)) return bad("unauthorized", 401);

  let body;
  try { body = JSON.parse(raw); } catch { return bad("invalid json"); }
  if (!body || typeof body !== "object") return bad("invalid json");
  const ts = Number(body.ts);
  if (!Number.isFinite(ts) || Math.abs(now() - ts) > MAX_SKEW_MS) return bad("stale", 401);

  const phone = toE164(body.phone);
  // Invoice numbers the customer quoted in the chat, if any. Normalised the
  // way they are printed: upper-case, no spaces.
  const quoted = [...new Set((Array.isArray(body.numbers) ? body.numbers : [])
    .map((n) => String(n || "").toUpperCase().replace(/\s+/g, "").trim())
    .filter((n) => /^[A-Z0-9][A-Z0-9-]{3,39}$/.test(n)))].slice(0, 3);
  // What the customer has typed recently — compared against a quoted invoice
  // when the phone does not match it. Strings, capped, never interpreted.
  const hints = (Array.isArray(body.hints) ? body.hints : [])
    .map((h) => String(h || "").slice(0, 200)).filter(Boolean).slice(0, 8);
  if (!phone && !quoted.length) return json({ shipments: [], pending_verification: [] });

  const owner = await ownerUser(env);
  if (!owner) return json({ shipments: [], pending_verification: [] });

  // Two ways in, one rule about who may see what:
  //
  //   by phone   the sender's own invoices — Meta verified the phone, so this
  //              is the customer's own information. Shared at once.
  //   by number  an invoice the customer quoted from a phone that is not on it
  //              (or it has none). Shared only once something printed on the
  //              invoice has been confirmed — the billed-to name, the amount or
  //              see hintMatches. Until then the reply carries
  //              the number under pending_verification with what to ask for,
  //              and no details.
  const params = [owner.id];
  const where = [];
  if (phone) { where.push("client_phone = ?"); params.push(phone); }
  if (quoted.length) { where.push(`number IN (${quoted.map(() => "?").join(",")})`); params.push(...quoted); }

  // Unpaid invoices are included. This lookup began as "where is my parcel?",
  // where only paid orders have anything to track, but customers also ask
  // "my order status?" about an invoice they were just sent - and an unpaid
  // invoice quoted from another phone was filtered out BEFORE the name/amount
  // check could run, so the customer was refused instead of being asked to
  // verify. Each row already carries `status` (PAID / UNPAID / DUE), so the
  // bot can say "payment pending" rather than nothing. VOID stays out.
  // Placeholders bind in textual order: WHERE (owner, phone, numbers),
  // created_at, then the ORDER BY's copy of the numbers, then LIMIT.
  const { results } = await env.DB.prepare(
    `SELECT id, number, status, currency, total, courier, tracking_id, shipped_at, delivered_at,
            track_status, track_checked_at, paid_at, created_at, client_phone, client_name, business_id,
            amount_received
       FROM invoices
      WHERE user_id = ? AND (${where.join(" OR ")}) AND status <> 'VOID'
        AND created_at > ?
      ORDER BY (number IN (${quoted.length ? quoted.map(() => "?").join(",") : "''"})) DESC, created_at DESC LIMIT ?`
  ).bind(...params, now() - LOOKBACK_MS, ...quoted, MAX_SHIPMENTS + 3).all();

  // Business names, for the message (no longer a verification factor).
  const bizRows = (await env.DB.prepare(
    "SELECT id, biz_name, is_default FROM businesses WHERE user_id = ?"
  ).bind(owner.id).all().catch(() => ({ results: [] }))).results || [];
  const bizName = (id) => (bizRows.find((b) => b.id === id) || bizRows.find((b) => b.is_default) || {}).biz_name || "";

  const rows = [];
  const pending = [];
  for (const r of results || []) {
    r.biz_name = bizName(r.business_id);
    if (phone && r.client_phone === phone) { rows.push(r); continue; }
    // Quoted from another phone (or none on file): needs one printed detail.
    const how = hintMatches(r, hints);
    if (how) {
      console.log(JSON.stringify({ msg: "chat shipments: quoted invoice verified", number: r.number, by: how }));
      rows.push(r);
    } else {
      const needs = [];
      if (normText(r.client_name).length >= 3) needs.push("name");
      if (Number(r.total) > 0) needs.push("amount");
      pending.push({ number: r.number, needs });
    }
  }
  rows.splice(MAX_SHIPMENTS);
  let items = {};
  if (rows.length) {
    const ph = rows.map(() => "?").join(",");
    const li = await env.DB.prepare(
      `SELECT invoice_id, description FROM line_items WHERE invoice_id IN (${ph}) ORDER BY pos`
    ).bind(...rows.map((r) => r.id)).all();
    for (const l of li.results || []) (items[l.invoice_id] ||= []).push(l.description);
  }

  return json({
    pending_verification: pending,
    shipments: rows.map((r) => {
      // Part-payments: an UNPAID/DUE invoice may carry money received by hand.
      // balanceOf() is the one rule (PAID/VOID owe nothing; clamped to total),
      // so the bot never tells a customer "no payment" on a part-paid invoice.
      const bal = balanceOf(r, Number(r.total) || 0);
      return {
      number: r.number,
      status: r.status,
      total: r.total,
      currency: r.currency,
      biz_name: r.biz_name || null,
      amount_received: bal.received,
      balance: bal.balance,
      items: (items[r.id] || []).slice(0, 4),
      courier: r.courier || null,
      courier_name: carrierName(r.courier) || null,
      tracking_id: r.tracking_id || null,
      shipped_at: r.shipped_at || null,
      delivered_at: r.delivered_at || null,
      track_status: r.track_status || null,
      track_checked_at: r.track_checked_at || null,
      track_url: trackUrl(env, r.courier, r.tracking_id) || null,
      };
    }),
  });
}

// ── cron: notice deliveries and say so ────────────────────────────

const CRON_BATCH = 25;
// How long after the cron saw a parcel delivered it keeps retrying a delivered
// message that did not go out. Long enough to outlast an outage at Meta or the
// relay; short enough that a number Meta will never accept is given up on.
const DELIVERED_RETRY_MS = 6 * 60 * 60 * 1000;
// ...and how long a row must have been left alone first. The dashboard and the
// shop mark an order delivered and only THEN send, so a row touched a moment
// ago may have its message in flight; retrying it now would send a second one.
const DELIVERED_RETRY_GRACE_MS = 5 * 60 * 1000;
const IN_TRANSIT_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;

/* Every run: for each invoice shipped but not yet delivered, ask ShipTrack.
 * Record what it said. When it first says out_for_delivery, send the customer
 * the out-for-delivery template — once, guarded by wa_ofd_at. When it says
 * delivered, stamp the invoice and send the delivered template — once,
 * guarded by wa_delivered_at.
 *
 * Never throws. A courier site being down must not take the cron with it; the
 * next run tries again. One row failing (a D1 error, a malformed value) is
 * counted and skipped, not allowed to end the run for the rows behind it. */
// biz_name for {{3}}; the raw invoice row does not carry it. The column is
// biz_name, not name - this once read `SELECT name`, which throws "no such
// column", was swallowed, and sent every automatic message as "from us". Falls
// back to the account default business for rows raised before business_id.
async function bizNameFor(env, inv) {
  const b = await env.DB.prepare(
    inv.business_id
      ? "SELECT biz_name FROM businesses WHERE id=?"
      : "SELECT biz_name FROM businesses WHERE user_id=? ORDER BY is_default DESC, created_at ASC LIMIT 1"
  ).bind(inv.business_id || inv.user_id).first().catch((e) => {
    console.error("business lookup failed", inv.number, String(e?.message || e));
    return null;
  });
  return b?.biz_name || inv.biz_name || "";
}

export async function checkDeliveries(env) {
  const summary = { checked: 0, outForDelivery: 0, delivered: 0, notified: 0, errors: 0 };
  const owner = await ownerUser(env);
  if (!owner) return summary;

  // Link-only couriers (DTDC) have no status to fetch. Leave them out of the
  // batch: rows are taken oldest-checked first and a failed check never stamps
  // track_checked_at, so one would sit at the head of every run. LOWER() because
  // the shop stores the courier as typed ("DTDC").
  const { results } = await env.DB.prepare(
    `SELECT * FROM invoices
      WHERE user_id = ? AND shipped_at IS NOT NULL AND delivered_at IS NULL
        AND courier <> '' AND tracking_id <> '' AND shipped_at > ?
        -- A cancelled order is not tracked: a parcel returned to the sender
        -- (e.g. damaged in transit) is "delivered" back to us, and the
        -- customer must not be told their order arrived.
        AND UPPER(TRIM(COALESCE(status, ''), ' ' || char(9) || char(10) || char(13))) <> 'VOID'
        AND LOWER(courier) NOT IN (${LINK_ONLY_IDS.map(() => "?").join(",") || "''"})
      ORDER BY track_checked_at ASC NULLS FIRST LIMIT ?`
  ).bind(owner.id, now() - IN_TRANSIT_WINDOW_MS, ...LINK_ONLY_IDS, CRON_BATCH).all();

  // Delivered on an earlier run, but the message did not go out (Meta or the
  // relay refused or timed out). Those rows have left the batch above - it
  // takes delivered_at IS NULL only - so without this they were never tried
  // again and the customer was never told. Only rows this cron checked within
  // DELIVERED_RETRY_MS; track_checked_at is not touched here, so the window
  // closes on its own.
  if (waConfigured(env)) {
    try {
      const { results: unsent } = await env.DB.prepare(
        `SELECT * FROM invoices
          WHERE user_id = ? AND delivered_at IS NOT NULL AND wa_delivered_at IS NULL
            AND track_status = 'delivered' AND track_checked_at > ? AND updated_at < ?
            AND client_phone IS NOT NULL AND client_phone <> ''
            AND UPPER(TRIM(COALESCE(status, ''), ' ' || char(9) || char(10) || char(13))) <> 'VOID'
          ORDER BY track_checked_at ASC LIMIT ?`
      ).bind(owner.id, now() - DELIVERED_RETRY_MS, now() - DELIVERED_RETRY_GRACE_MS, CRON_BATCH).all();
      for (const inv of unsent || []) {
        try { await sendDelivered(env, inv, summary); }
        catch (e) { summary.errors++; console.error("delivered retry failed", inv.number, String(e?.message || e)); }
      }
    } catch (e) {
      summary.errors++;
      console.error("delivered retry query failed", String(e?.message || e));
    }
  }

  for (const inv of results || []) {
    try { await checkOne(env, inv, summary); }
    catch (e) {
      summary.errors++;
      console.error("delivery check failed", inv.number, String(e?.message || e));
    }
  }
  console.log(JSON.stringify({ msg: "checkDeliveries", ...summary }));
  return summary;
}

// The delivered template for a parcel the cron found delivered: sent once,
// guarded by wa_delivered_at, which is only written when Meta accepted it.
async function sendDelivered(env, inv, summary) {
  // biz_name is needed for {{3}}; see bizNameFor.
  const msg = buildDeliveredMessage(env, { to: inv.client_phone, inv: { ...inv, biz_name: await bizNameFor(env, inv) } });
  const res = await sendTemplate(env, msg);
  if (!res.ok) {
    summary.errors++;
    console.error("delivered message failed", inv.number, res.status, res.error);
    return;
  }
  summary.notified++;
  await env.DB.prepare(
    "UPDATE invoices SET wa_delivered_message_id=?, wa_delivered_at=?, updated_at=? WHERE id=?"
  ).bind(res.id, now(), now(), inv.id).run();
}

async function checkOne(env, inv, summary) {
  {
    summary.checked++;
    const track = await trackShipment(env, inv.courier, inv.tracking_id);
    const t = now();
    if (!track.ok) {
      summary.errors++;
      // Not-found and invalid-input are facts about the number, worth keeping;
      // network and rate limits are not, and must not overwrite a good status.
      // Either way the row is stamped as checked: the batch takes the
      // longest-unchecked rows first, and a number that fails every time
      // would otherwise sit at the head of every run, crowding out the rest.
      if (track.error === "not_found" || track.error === "invalid_input") {
        await env.DB.prepare("UPDATE invoices SET track_status=?, track_checked_at=? WHERE id=?")
          .bind(track.error, t, inv.id).run();
      } else {
        await env.DB.prepare("UPDATE invoices SET track_checked_at=? WHERE id=?").bind(t, inv.id).run();
      }
      return;
    }
    if (!isDelivered(track)) {
      await env.DB.prepare("UPDATE invoices SET track_status=?, track_checked_at=? WHERE id=?")
        .bind(track.status, t, inv.id).run();
      // Out for delivery: tell the customer once, the first time ShipTrack says
      // so. Guarded by wa_ofd_at, so a parcel that sits "out for delivery" for
      // several runs (or goes out twice after a failed attempt) gets one message.
      if (isOutForDelivery(track) && !inv.wa_ofd_at && inv.client_phone && waConfigured(env)) {
        const bn = await bizNameFor(env, inv);
        const res = await sendTemplate(env, buildOutForDeliveryMessage(env, { to: inv.client_phone, inv: { ...inv, biz_name: bn } }));
        if (!res.ok) {
          summary.errors++;
          console.error("out-for-delivery message failed", inv.number, res.status, res.error);
        } else {
          summary.outForDelivery++;
          await env.DB.prepare("UPDATE invoices SET wa_ofd_message_id=?, wa_ofd_at=?, updated_at=? WHERE id=?")
            .bind(res.id, now(), now(), inv.id).run();
        }
      }
      return;
    }

    summary.delivered++;
    const deliveredAt = deliveredAtFrom(track);
    await env.DB.prepare(
      "UPDATE invoices SET delivered_at=?, track_status='delivered', track_checked_at=?, updated_at=? WHERE id=?"
    ).bind(deliveredAt, t, t, inv.id).run();

    if (inv.wa_delivered_at || !inv.client_phone || !waConfigured(env)) return;
    await sendDelivered(env, inv, summary);
  }
}
