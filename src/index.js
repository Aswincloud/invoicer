// Invoicer Worker — static assets (via ASSETS binding) + /api/* backend.
import {
  json, bad, uid, randToken, now, sign, unsign, parseCookies, cookie,
  sendEmail, isEmail, baseUrl, sameOrigin } from "./lib.js";
import { renderInvoiceEmail, computeTotals, balanceOf, esc, logoAttachment, qrAttachment,
         signAttachment, payQrAttachment } from "./invoice-html.js";
import { providersResponse, oauthStart, oauthCallback, signInAllowed } from "./oauth-routes.js";
import { ingestOrder, ingestShipment, ingestShipmentCombined, ingestPaymentReminder, ingestComeback } from "./ingest.js";
import { printReceipt, printLabel } from "./print.js";
import { renderInvoicePdf, toBase64 } from "./invoice-pdf.js";
import {
  attachBusiness, businessById, defaultBusiness, publicBusiness,
  businessValues, businessPatch, BIZ_WRITE_COLUMNS,
} from "./business.js";
import {
  sharePage, shareLogo, createPayOrder, verifyPayCallback, razorpayWebhook,
  shareInvoice, shareUrl,
} from "./pay.js";
import { notifyShopShipment } from "./shopsync.js";
import { sharePdf, sweepPayLinks, payLinkReceipt, upiPage, shareQr, shareStatus } from "./pay.js";
import { freeInvoiceNumber } from "./numbering.js";
import { cleanUpiRef, setUpiRef } from "./upiref.js";
import { waConfigured, toE164, prettyE164, buildPaidMessage, sendTemplate, canSendWhatsApp, canSendShipment, confirmedParams, receiptParams, templateKindFor, balanceParams, canRequestPayment, requestParams, buildPaymentRequestMessage } from "./wa.js";
import { maySend } from "./access.js";
import { rememberCustomer, searchCustomers, deleteCustomer } from "./customers.js";
import { payLinkPage, startPayLink } from "./paylink.js";
import {
  CARRIERS, carrierName, isCarrier, normalizeAwb, trackUrl,
  shippedParams, deliveredParams, buildShippedMessage, buildDeliveredMessage, previewText,
  delayInput, delayParams, buildDelayMessage,
  chatShipmentsHandler, checkDeliveries,
} from "./shipment.js";

const SESSION_COOKIE = "inv_session";
const TOKEN_TTL = 15 * 60 * 1000;          // magic link valid 15 min
// Sign-in links are emails this deployment pays for and sends under its own
// domain to whatever address the caller types. Without a ceiling the form is a
// free way to flood a stranger's inbox and burn the Resend quota that invoice
// emails share. Per address: 3 live links is already more than a person needs.
// Across all addresses: far above real use (a handful of sign-ins a day), and
// low enough that a script cannot empty the quota. OAuth sign-in is unaffected.
const LINKS_PER_EMAIL = 3;                  // per TOKEN_TTL window
const LINKS_GLOBAL = 40;                    // per hour, all addresses
const SESSION_TTL = 30 * 24 * 60 * 60 * 1000; // 30 days

export default {
  // Cron (see [triggers] in wrangler.toml): look up every shipped-not-delivered
  // parcel on ShipTrack, and when one has arrived, stamp the invoice and tell
  // the customer on WhatsApp. Never throws — see checkDeliveries.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(checkDeliveries(env).catch((e) => console.error("checkDeliveries crashed", String(e?.message || e))));
    // Also raise any /pay payment whose Razorpay webhook never arrived. See
    // sweepPayLinks in src/pay.js; it never throws.
    ctx.waitUntil(sweepPayLinks(env));
    ctx.waitUntil(sweepAuth(env));
  },

  // `ctx` is threaded through for the Razorpay webhook: Razorpay times out at
  // ~5s, so the "payment received" emails go out via ctx.waitUntil after the
  // response rather than inside it.
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const res = await route(request, env, ctx, url);
    // Static files carry their headers from public/_headers; only what this
    // Worker produced itself is dressed here.
    return res === ASSET ? env.ASSETS.fetch(request) : withSecurityHeaders(res, url.pathname.startsWith("/api/"));
  },
};

// Returned by route() for "not mine": the request goes to the static assets
// untouched, so their caching, ETags and 304s behave exactly as before.
const ASSET = Symbol("asset");

async function route(request, env, ctx, url) {
  if (url.pathname.startsWith("/api/")) {
    try { return await api(request, env, url, ctx); }
    catch (e) { return serverError(e, url.pathname); }
  }

  // The public "pay me" page. No token: anyone with the link may open it, and
  // nothing is written until Razorpay confirms a payment - see src/paylink.js.
  // HEAD is answered like GET (the runtime drops the body): link-preview and
  // uptime checkers probe with it, and it used to fall through to the static
  // assets and come back 404 for a page that exists.
  const reading = request.method === "GET" || request.method === "HEAD";
  if ((url.pathname === "/pay" || url.pathname === "/pay/") && reading) {
    try { return await payLinkPage(env); }
    catch (e) { return serverError(e, url.pathname); }
  }

  // Pay by UPI: the second button on a WhatsApp payment request. Same token as
  // /i/<token>; see upiPage in src/pay.js.
  const upi = url.pathname.match(/^\/u\/([0-9a-f]{32})\/?$/);
  if (upi && request.method === "GET") {
    try { return await upiPage(env, upi[1], request); }
    catch (e) { return serverError(e, url.pathname); }
  }

  // Public invoice link. Above the assets fallback, which would 404 it — there
  // is no /i/<token> file, the page is rendered from the database.
  const share = url.pathname.match(/^\/i\/([^/]+?)(\/logo|\.pdf)?\/?$/);
  if (share && reading) {
    try {
      if (share[2] === "/logo") return await shareLogo(env, share[1]);
      if (share[2] === ".pdf")  return await sharePdf(env, share[1]);
      return await sharePage(env, share[1]);
    } catch (e) { return serverError(e, url.pathname); }
  }

  // everything else → static assets
  return ASSET;
}

/* Headers every response this Worker builds should carry, added in one place
   so a new route cannot forget them. Nothing a handler set is overwritten.

   - nosniff: a response is only ever what its content-type says.
   - Referrer-Policy: /i/<token> and /u/<token> have their credential in the
     URL; other sites get the origin at most, never the path.
   - Framing: these pages take payments and the API acts on a session, so
     neither may be drawn inside another site's page.
   - base-uri / object-src: cheap closures of two injection routes. There is
     deliberately no script-src here: the pay pages run inline scripts with
     the invoice baked in, and Razorpay Checkout and Turnstile load their own.
   - API answers are per-account and must never be stored by a cache or
     replayed from one; a handler that wants caching (auth/providers) says so
     itself and is left alone. */
function withSecurityHeaders(res, isApi) {
  let out = res;
  // A Response that came back from fetch() has immutable headers; copy it.
  try { out.headers.set("x-content-type-options", "nosniff"); }
  catch { out = new Response(res.body, res); out.headers.set("x-content-type-options", "nosniff"); }
  const h = out.headers;
  const add = (k, v) => { if (!h.has(k)) h.set(k, v); };
  add("referrer-policy", "strict-origin-when-cross-origin");
  add("x-frame-options", "SAMEORIGIN");
  add("content-security-policy", "frame-ancestors 'self'; base-uri 'self'; object-src 'none'");
  if (isApi) add("cache-control", "no-store");
  return out;
}

/* An unexpected throw. The detail goes to the Worker log (observability is on,
   see wrangler.toml) and NOT to the caller: these messages are D1 and runtime
   internals - table and column names, constraint text - and several of the
   routes that can throw are public. The path is logged without its query, and
   with any share token masked, so the log holds no credentials either. */
function serverError(e, path) {
  const where = String(path || "").replace(/[0-9a-f]{32}/g, "<token>");
  console.error("unhandled error", where, e?.stack || String(e?.message || e));
  return bad("server error", 500);
}

// ── auth helpers ─────────────────────────────────────────────────
// One session-signing key for BOTH magic-link and broker OAuth, so a session
// validates no matter how it was created. Prefer the broker-provisioned
// SESSION_SECRET; fall back to AUTH_SIGNING_KEY where the broker isn't wired.
const sessionKey = (env) => env.SESSION_SECRET || env.AUTH_SIGNING_KEY;

async function currentUser(request, env) {
  const secret = sessionKey(env);
  if (!secret) return null;
  const raw = parseCookies(request)[SESSION_COOKIE];
  if (!raw) return null;
  const sid = await unsign(raw, secret);
  if (!sid) return null;
  const s = await env.DB.prepare(
    "SELECT s.user_id, s.expires_at FROM sessions s WHERE s.id=?"
  ).bind(sid).first();
  if (!s || s.expires_at < now()) return null;
  return env.DB.prepare("SELECT * FROM users WHERE id=?").bind(s.user_id).first();
}

// ── router ───────────────────────────────────────────────────────
async function api(request, env, url, ctx) {
  const p = url.pathname;
  const m = request.method;

  // Dispatched BEFORE the body is parsed: these routes verify an HMAC over the
  // exact bytes sent, and re-serialising a parsed object produces different ones,
  // so the signature would never match.
  //
  // Both are service-to-service and carry their own auth, so they sit above the
  // session gate below — there is no cookie on a Worker-to-Worker call, and none
  // on a webhook from Razorpay either.
  if (p === "/api/ingest/order" && m === "POST") return ingestOrder(request, env);
  // The shop marking an order shipped or delivered. Same signature scheme as
  // ingest, same position above the parse — see ingestShipment in src/ingest.js.
  if (p === "/api/ingest/shipment" && m === "POST") return ingestShipment(request, env);
  if (p === "/api/ingest/shipment-combined" && m === "POST") return ingestShipmentCombined(request, env);
  // The shop asking for the "payment pending" WhatsApp on an unpaid order.
  if (p === "/api/ingest/payment-reminder" && m === "POST") return ingestPaymentReminder(request, env);
  if (p === "/api/ingest/comeback" && m === "POST") return ingestComeback(request, env);
  if (p === "/api/webhook/razorpay" && m === "POST") return razorpayWebhook(request, env, ctx);
  // The support bot asking for a WhatsApp customer's shipments. Signed with
  // INVOICER_CHAT_SECRET over the raw body and scoped to the owner account —
  // see src/shipment.js. Reads the body itself, so it stays above the parse.
  if (p === "/api/chat/shipments" && m === "POST") return chatShipmentsHandler(request, env);

  // Always a plain object: valid JSON that is not one (null, a number, a list)
  // used to reach handlers that read fields off it and surface as a 500.
  // JSON everywhere - except the one plain HTML form this Worker serves, the
  // "Sign in" confirmation (authVerifyPage), which posts a token and nothing
  // else. It is read as a form for that path only, so no other route starts
  // accepting a body a cross-site <form> could produce.
  const isForm = p === "/api/auth/verify" && m === "POST" &&
    (request.headers.get("content-type") || "").toLowerCase().startsWith("application/x-www-form-urlencoded");
  const parsed = isForm
    ? { token: new URLSearchParams(await request.text().catch(() => "")).get("token") || "" }
    : (m === "POST" || m === "PUT" || m === "PATCH")
    ? await request.json().catch(() => null) : null;
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};

  // --- public pay endpoints ---
  //
  // Above the session gate: the person paying an invoice is the client, who has
  // no account here. The share token in the path is what authorises them, and
  // the amount is recomputed server-side regardless of what they send.
  // The pay-me form. Creates a Razorpay order and nothing else; the invoice is
  // born in the webhook when the order is paid (or in the half-hourly sweep,
  // should a delivery never arrive). /receipt is the page asking, with Razorpay's
  // signed checkout result, where that invoice's PDF is once the webhook made it.
  if (p === "/api/pay/start" && m === "POST") return startPayLink(request, env, body);
  if (p === "/api/pay/receipt" && m === "POST") return payLinkReceipt(env, body);

  let pm;
  if ((pm = p.match(/^\/api\/pay\/([^/]+)\/order$/)) && m === "POST")
    return createPayOrder(env, pm[1]);
  // The UPI QR on the invoice page, and the status it polls; see shareQr.
  if ((pm = p.match(/^\/api\/pay\/([0-9a-f]{32})\/qr$/)) && m === "POST")
    return shareQr(env, pm[1]);
  if ((pm = p.match(/^\/api\/pay\/([0-9a-f]{32})\/status$/)) && m === "GET")
    return shareStatus(env, pm[1]);
  if ((pm = p.match(/^\/api\/pay\/([^/]+)\/verify$/)) && m === "POST")
    return verifyPayCallback(env, pm[1], body);

  // Everything from here down either reads the session cookie or (auth/request)
  // sends an email on the caller's say-so, so a write must come from our own
  // origin. The routes above are exempt on purpose: they are authorised by a
  // signature or a share token, never by a cookie. See sameOrigin.
  if (m !== "GET" && m !== "HEAD" && !sameOrigin(request, env, url))
    return bad("cross-origin request refused", 403);

  // --- public auth endpoints ---
  if (p === "/api/auth/request" && m === "POST") return authRequest(env, body);
  if (p === "/api/auth/verify"  && m === "GET")  return authVerifyPage(env, url);
  if (p === "/api/auth/verify"  && m === "POST") return authVerify(env, body);
  if (p === "/api/auth/logout"  && m === "POST") return authLogout(request, env);
  if (p === "/api/auth/providers" && m === "GET") return providersResponse(env);

  // OAuth SSO (Google / GitHub / Microsoft) via @aswincloud/auth
  let om;
  if ((om = p.match(/^\/api\/auth\/oauth\/(google|github|microsoft)$/)) && m === "GET")
    return oauthStart(env, om[1]);
  if ((om = p.match(/^\/api\/auth\/oauth\/(google|github|microsoft)\/callback$/)) && m === "GET")
    return oauthCallback(env, om[1], request);

  // --- everything below requires a session ---
  const user = await currentUser(request, env);
  if (p === "/api/me" && m === "GET")
    return json({ user: user ? await publicUser(env, user) : null });
  if (!user) return bad("unauthorized", 401);

  let match;
  if (p === "/api/profile" && m === "PUT")   return saveProfile(env, user, body);
  if (p === "/api/businesses" && m === "GET")  return listBusinesses(env, user);
  if (p === "/api/businesses" && m === "POST") return createBusiness(env, user, body);
  if ((match = p.match(/^\/api\/businesses\/([^/]+)$/))) {
    if (m === "PUT")    return updateBusiness(env, user, match[1], body);
    if (m === "DELETE") return deleteBusiness(env, user, match[1]);
  }
  if (p === "/api/invoices" && m === "GET")  return listInvoices(env, user, url);
  // Saved customers, for the client-name search; see src/customers.js.
  if (p === "/api/customers" && m === "GET") return searchCustomers(env, user, url);
  if ((match = p.match(/^\/api\/customers\/([^/]+)$/)) && m === "DELETE") return deleteCustomer(env, user, match[1]);
  if (p === "/api/invoices" && m === "POST") return createInvoice(env, user, body);
  if (p === "/api/print"    && m === "POST") return printReceipt(env, user, body);
  if (p === "/api/print/label" && m === "POST") return printLabel(env, user, body);

  // Above the /:id route below, or "next-number" is parsed as an invoice id.
  if (p === "/api/invoices/next-number" && m === "GET")
    return nextInvoiceNumber(env, user, url);

  if ((match = p.match(/^\/api\/invoices\/([^/]+)$/))) {
    if (m === "GET")    return getInvoice(env, user, match[1]);
    if (m === "PUT")    return updateInvoice(env, user, match[1], body);
    if (m === "DELETE") return deleteInvoice(env, user, match[1]);
  }
  if ((match = p.match(/^\/api\/invoices\/([^/]+)\/email$/)) && m === "POST")
    return emailInvoice(env, user, match[1], body);
  if ((match = p.match(/^\/api\/invoices\/([^/]+)\/upi-ref$/)) && m === "POST")
    return setUpiRef(env, user, match[1], body);
  if ((match = p.match(/^\/api\/invoices\/([^/]+)\/share$/)) && m === "POST")
    return shareInvoice(env, user, match[1], request.url);
  if ((match = p.match(/^\/api\/invoices\/([^/]+)\/whatsapp\/preview$/)) && m === "GET")
    return whatsappPreview(env, user, match[1], url);
  if ((match = p.match(/^\/api\/invoices\/([^/]+)\/whatsapp$/)) && m === "POST")
    return whatsappSend(env, user, match[1], body, ctx);

  return bad("not found", 404);
}

/* The three WhatsApp messages about an invoice, previewed and sent.

   kind = "invoice"   order confirmed, no PDF (order_confirmed_new)
   kind = "shipped"   courier + tracking number + a tracking-link button
                      (order_shipped_link); also RECORDS the shipment on the
                      invoice, before sending, so the row is right even if Meta
                      refuses the message
   kind = "delivered" order_delivered_new; also stamps delivered_at

   Preview and send build the SAME params, so the text Aswin confirms is the
   text that goes out. PAID only for all three: every template speaks of a
   confirmed, paid order. */
const WA_KINDS = new Set(["invoice", "shipped", "delivered", "delay"]);

function shipmentInput(inv, src) {
  // What the request says wins over what the row has, so the preview follows
  // the dropdown and the field as they are typed; blank falls back to the row.
  const courier = String(src.courier ?? "").trim().toLowerCase() || String(inv.courier || "");
  const awb = normalizeAwb(src.tracking ?? "") || normalizeAwb(inv.tracking_id || "");
  return { courier, awb };
}

async function whatsappPreview(env, user, id, url) {
  // The preview reveals nothing beyond the caller's own invoice, but a 403 here
  // keeps the modal honest for an account that could never press Send.
  if (!maySend(env, user.email)) return bad("this account cannot send messages", 403);
  const kind = String(url.searchParams.get("kind") || "invoice");
  if (!WA_KINDS.has(kind)) return bad("unknown kind");
  const r = await loadInvoice(env, user, id);
  if (!r) return bad("not found", 404);
  const inv = r.inv;

  const to = toE164(url.searchParams.get("to") || inv.client_phone);
  const { courier, awb } = shipmentInput(inv, {
    courier: url.searchParams.get("courier"), tracking: url.searchParams.get("tracking"),
  });

  let canSend = waConfigured(env), why = canSend ? "" : "WhatsApp sending is not set up on this deployment.";
  // An unpaid invoice's "Send invoice" is a payment request with a Pay online
  // button; a paid one keeps its confirmation or receipt.
  // What is still owed: a part-payment collected by hand is not asked for again,
  // and an invoice with one is sent the balance template (see whatsappInvoice).
  const full = computeTotals(inv, r.items).total;
  const bal = balanceOf(inv, full);
  const totalPaise = Math.round(bal.balance * 100);
  const part = bal.received ? { totalPaise: Math.round(full * 100), receivedPaise: Math.round(bal.received * 100), balancePaise: totalPaise } : null;
  const isRequest = kind === "invoice" && String(inv.status || "").toUpperCase() !== "PAID";
  // Shipping updates go out whether or not the invoice is paid (pay on
  // delivery); the invoice message itself is a payment request or a paid
  // confirmation.
  const gate = isRequest ? canRequestPayment(inv, totalPaise)
             : (kind === "shipped" || kind === "delivered") ? canSendShipment(inv) : canSendWhatsApp(inv);
  if (canSend && !gate.ok) { canSend = false; why = gate.why; }
  if (canSend && !to) { canSend = false; why = "Add the customer's mobile number to the invoice first."; }
  if (canSend && kind === "shipped" && (!isCarrier(courier) || !awb)) {
    canSend = false; why = "Choose the courier and enter the tracking number.";
  }
  // A delay notice is about an order still on its way to the customer, paid or
  // not — anything but a cancelled or already-delivered one.
  const delay = kind === "delay" ? delayInput({ reason: url.searchParams.get("reason"), until: url.searchParams.get("until") }) : null;
  if (kind === "delay") {
    const st = String(inv.status || "").toUpperCase();
    canSend = waConfigured(env); why = canSend ? "" : "WhatsApp sending is not set up on this deployment.";
    if (canSend && st === "VOID") { canSend = false; why = "This invoice is cancelled."; }
    if (canSend && inv.delivered_at) { canSend = false; why = "This order has already been delivered."; }
    if (canSend && !to) { canSend = false; why = "Add the customer's mobile number to the invoice first."; }
    if (canSend && (!delay.reason || !delay.until)) { canSend = false; why = "Fill in the reason and when couriers are expected back."; }
  }
  if (canSend && kind === "delivered" && !inv.shipped_at) {
    canSend = false; why = "Mark it shipped first, so the customer has had the tracking details.";
  }

  const tokenUrl = (p) => inv.share_token ? `${baseUrl(env.APP_BASE_URL)}/${p}/${inv.share_token}` : `(link made on send)`;
  const params = isRequest ? (part ? balanceParams(inv, part) : requestParams(inv, totalPaise))
               : kind === "shipped" ? shippedParams(inv, courier, awb)
               : kind === "delivered" ? deliveredParams(inv)
               : kind === "delay" ? delayParams(inv, { reason: delay.reason || "…", until: delay.until || "…" })
               : templateKindFor(inv) === "receipt" ? receiptParams(inv, r.items?.[0]?.description)
               : confirmedParams(inv);

  return json({
    kind, canSend, why,
    to: to ? prettyE164(to) : "", toRaw: to,
    text: previewText(isRequest ? (part ? "balance" : "request") : kind, params, {
      buttonUrl: kind === "shipped" ? trackUrl(env, courier, awb) : "",
      buttonUrls: isRequest ? [tokenUrl("i")] : [],
    }),
    request: isRequest,
    // The invoice message carries the PDF as its document header.
    pdf: kind === "invoice",
    carriers: CARRIERS,
    courier, courierName: carrierName(courier), tracking: awb,
    trackUrl: trackUrl(env, courier, awb),
    shipment: {
      courier: inv.courier || "", tracking_id: inv.tracking_id || "",
      shipped_at: inv.shipped_at || null, delivered_at: inv.delivered_at || null,
      track_status: inv.track_status || "", track_checked_at: inv.track_checked_at || null,
      wa_sent_at: inv.wa_sent_at || null, wa_shipped_at: inv.wa_shipped_at || null,
      wa_delivered_at: inv.wa_delivered_at || null,
      wa_delay_at: inv.wa_delay_at || null,
      wa_request_at: inv.wa_request_at || null,
    },
  });
}

/* The delay notice: any open order — paid or not — that is neither cancelled
   nor delivered. Records when it went out; changes nothing else about the
   order, and can be sent again (a second delay is a second notice). */
async function whatsappDelay(env, inv, id, b) {
  const st = String(inv.status || "").toUpperCase();
  if (st === "VOID") return bad("This invoice is cancelled.", 409);
  if (inv.delivered_at) return bad("This order has already been delivered.", 409);
  const to = toE164(b.to || inv.client_phone);
  if (!to) return bad("A valid mobile number is required (e.g. +91 98765 43210).");
  const d = delayInput(b);
  if (!d.reason || !d.until) return bad("Fill in the reason and when couriers are expected back.");
  const res = await sendTemplate(env, buildDelayMessage(env, { to, inv, ...d }));
  if (!res.ok) {
    console.error("whatsapp delay failed", inv.number, res.status, res.error);
    return bad("WhatsApp failed: " + res.error, 502);
  }
  await env.DB.prepare(
    `UPDATE invoices SET wa_delay_message_id=?, wa_delay_at=?, updated_at=?,
       client_phone = CASE WHEN client_phone='' OR client_phone IS NULL THEN ? ELSE client_phone END
     WHERE id=?`
  ).bind(res.id, now(), now(), to, id).run();
  return json({ ok: true, id: res.id, to: prettyE164(to) });
}

async function whatsappSend(env, user, id, b, ctx = null) {
  if (!maySend(env, user.email)) return bad("this account cannot send messages", 403);
  const kind = String((b && b.kind) || "invoice");
  if (!WA_KINDS.has(kind)) return bad("unknown kind");
  if (kind === "invoice") return whatsappInvoice(env, user, id, b);

  if (!waConfigured(env)) return bad("WhatsApp sending is not set up on this deployment.", 503);
  const r = await loadInvoice(env, user, id);
  if (!r) return bad("not found", 404);
  const inv = r.inv;
  if (kind === "delay") return whatsappDelay(env, inv, id, b);
  // shipped / delivered: paid or not (pay on delivery), never cancelled.
  const gate = canSendShipment(inv);
  if (!gate.ok) return bad(gate.why, 409);
  const to = toE164(b.to || inv.client_phone);
  if (!to) return bad("A valid mobile number is required (e.g. +91 98765 43210).");

  if (kind === "shipped") {
    const { courier, awb } = shipmentInput(inv, b);
    if (!isCarrier(courier)) return bad("Choose a courier from the list.");
    if (!awb) return bad("A tracking number is required (letters and digits, 4-40 characters).");
    // Record first. The shipment is a fact about the order whether or not the
    // message goes through; shipped_at is set once and kept on a resend.
    await env.DB.prepare(
      `UPDATE invoices SET courier=?, tracking_id=?, shipped_at=COALESCE(shipped_at, ?), updated_at=?,
         client_phone = CASE WHEN client_phone='' OR client_phone IS NULL THEN ? ELSE client_phone END
       WHERE id=?`
    ).bind(courier, awb, now(), now(), to, id).run();

    // Tell the shop, whatever WhatsApp does next: the shipment is a fact now.
    // Awaited, not waitUntil: the result goes back to the dashboard, so a shop
    // that could not be reached is SAID, not silently left at "ready". It is
    // one signed request with a single quick retry, well inside a click.
    const sync = await notifyShopShipment(env, { ...inv, courier, tracking_id: awb }, "shipped");
    const shopSync = shopSyncNote(sync);

    const res = await sendTemplate(env, buildShippedMessage(env, { to, inv, courier, awb }));
    if (!res.ok) {
      console.error("whatsapp shipped failed", inv.number, res.status, res.error);
      return bad("Shipment saved, but WhatsApp failed: " + res.error + (shopSync ? ` ${shopSync}` : ""), 502);
    }
    await env.DB.prepare(
      "UPDATE invoices SET wa_shipped_message_id=?, wa_shipped_at=?, updated_at=? WHERE id=?"
    ).bind(res.id, now(), now(), id).run();
    return json({ ok: true, id: res.id, to: prettyE164(to), courier, tracking: awb, trackUrl: trackUrl(env, courier, awb), shopSync });
  }

  // delivered
  if (!inv.shipped_at) return bad("Mark it shipped first.", 409);
  await env.DB.prepare(
    "UPDATE invoices SET delivered_at=COALESCE(delivered_at, ?), track_status='delivered', updated_at=? WHERE id=?"
  ).bind(now(), now(), id).run();
  const shopSyncD = shopSyncNote(await notifyShopShipment(env, inv, "delivered"));
  const res = await sendTemplate(env, buildDeliveredMessage(env, { to, inv }));
  if (!res.ok) {
    console.error("whatsapp delivered failed", inv.number, res.status, res.error);
    return bad("Marked delivered, but WhatsApp failed: " + res.error + (shopSyncD ? ` ${shopSyncD}` : ""), 502);
  }
  await env.DB.prepare(
    "UPDATE invoices SET wa_delivered_message_id=?, wa_delivered_at=?, updated_at=? WHERE id=?"
  ).bind(res.id, now(), now(), id).run();
  return json({ ok: true, id: res.id, to: prettyE164(to), shopSync: shopSyncD });
}

// "" when the shop was told (or this is not a shop invoice); otherwise one line
// for the owner, so a shop order left behind is visible at the moment it happens.
function shopSyncNote(r) {
  if (!r || r.ok || r.skipped) return "";
  return `The shop order was NOT updated (${r.error || "unreachable"}) — mark it in the shop dashboard; it will not re-send the WhatsApp.`;
}

/* What the browser gets about the signed-in account.

   `businesses` is the real answer now. `biz` and `defaults` are kept beside it,
   mirroring whichever business is default, because they are what an older cached
   copy of the client scripts reads — a deploy where the Worker updates before a browser
   picks up the new script must not blank somebody's letterhead mid-invoice. */
async function publicUser(env, u) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM businesses WHERE user_id=? ORDER BY is_default DESC, created_at ASC"
  ).bind(u.id).all();

  const list = (results || []).map(publicBusiness);
  const active = list.find((x) => x.isDefault) || list[0] || null;

  return {
    id: u.id, email: u.email,
    businesses: list,
    defaultBusinessId: active ? active.id : null,
    biz: active ? active.biz : {},
    defaults: active ? active.defaults : {},
    // What this deployment can do, so the client shows only buttons that work.
    // whatsapp/email: whether THIS account may send them, not merely whether
    // the deployment can. The buttons follow this; the server enforces it too.
    features: { whatsapp: waConfigured(env) && maySend(env, u.email), email: maySend(env, u.email) },
  };
}

/* Send the order confirmation over WhatsApp.

   Load with the issuing business attached, then hand Meta the confirmation
   template with the customer, order number and business as its body params.
   The template has no document header, so unlike emailInvoice nothing is
   fetched from /i/<token>.pdf. A PAID invoice gets its confirmation or receipt
   (canSendWhatsApp); an unpaid one goes out as a payment request with a Pay
   online button (canRequestPayment).

   `b.to` overrides the stored number for a one-off send; either way the number
   used is normalised and refused if ambiguous - see toE164. */
async function whatsappInvoice(env, user, id, b) {
  if (!maySend(env, user.email)) return bad("this account cannot send messages", 403);
  if (!waConfigured(env)) return bad("WhatsApp sending is not set up on this deployment.", 503);
  const r = await loadInvoice(env, user, id);
  if (!r) return bad("not found", 404);

  const full = computeTotals(r.inv, r.items).total;
  const bal = balanceOf(r.inv, full);
  const totalPaise = Math.round(bal.balance * 100);
  // Part-paid by hand: the balance template, which states total, received and
  // balance, instead of a request that reads as if the balance were the bill.
  const part = bal.received ? { totalPaise: Math.round(full * 100), receivedPaise: Math.round(bal.received * 100), balancePaise: totalPaise } : null;
  const isRequest = String(r.inv.status || "").toUpperCase() !== "PAID";
  const gate = isRequest ? canRequestPayment(r.inv, totalPaise) : canSendWhatsApp(r.inv);
  if (!gate.ok) return bad(gate.why, 409);

  const to = toE164(b && b.to ? b.to : r.inv.client_phone);
  if (!to) return bad("A valid mobile number is required (e.g. +91 98765 43210).");

  // The template's document header is the invoice PDF, fetched by Meta from
  // /i/<token>.pdf - the same share token as the pay page, minted here if the
  // invoice has none yet, kept if it has.
  let token = r.inv.share_token;
  if (!token) {
    token = randToken(16);
    await env.DB.prepare("UPDATE invoices SET share_token=?, updated_at=? WHERE id=?")
      .bind(token, now(), id).run();
  }
  const pdfUrl = `${baseUrl(env.APP_BASE_URL)}/i/${token}.pdf`;

  const msg = isRequest
    ? buildPaymentRequestMessage(env, { to, inv: r.inv, pdfUrl, token, totalPaise, part })
    : buildPaidMessage(env, { to, inv: r.inv, pdfUrl, what: r.items?.[0]?.description });
  const res = await sendTemplate(env, msg);
  if (!res.ok) {
    console.error("whatsapp send failed", r.inv.number, res.status, res.error);
    return bad("WhatsApp failed: " + res.error, 502);
  }
  if (isRequest) {
    // Recorded apart from wa_message_id: that column means "the paid
    // confirmation went out", and setting it here would stop the receipt being
    // sent automatically when this invoice is paid.
    await env.DB.prepare(
      `UPDATE invoices SET wa_request_message_id=?, wa_request_at=?, updated_at=?,
         client_phone = CASE WHEN client_phone='' OR client_phone IS NULL THEN ? ELSE client_phone END
       WHERE id=?`
    ).bind(res.id, now(), now(), to, id).run();
    return json({ ok: true, id: res.id, to: prettyE164(to), request: true });
  }
  // Record the send - and, when the row had no number, the number it went to.
  // A paid invoice cannot be edited through the normal path (that lock is
  // deliberate), so this is the only way the mobile typed at send time gets
  // kept, and "where did this go?" stays answerable from the row. Never
  // overwrites a stored number: the override is for this send, not forever.
  await env.DB.prepare(
    `UPDATE invoices SET wa_message_id=?, wa_sent_at=?, updated_at=?,
       client_phone = CASE WHEN client_phone='' OR client_phone IS NULL THEN ? ELSE client_phone END
     WHERE id=?`
  ).bind(res.id, now(), now(), to, id).run();
  return json({ ok: true, id: res.id, to: prettyE164(to) });
}

// ── magic-link auth ──────────────────────────────────────────────
async function authRequest(env, body) {
  const email = String(body.email ?? "").trim().toLowerCase();
  if (!isEmail(email)) return bad("valid email required");
  // The same ACCESS_MODE policy the OAuth callback applies. Without it a
  // deployment restricted to its owners (or a domain) was restricted for
  // Google/GitHub/Microsoft only: a magic link still created an account for
  // any address. No-op in "public" mode.
  if (!signInAllowed(env, email)) return bad("Sign-in is restricted on this site.", 403);

  const t = now();
  const recent = await env.DB.prepare(
    `SELECT COALESCE(SUM(email = ? AND created_at > ?), 0) AS mine, COUNT(*) AS everyone
       FROM login_tokens WHERE created_at > ?`
  ).bind(email, t - TOKEN_TTL, t - 60 * 60 * 1000).first();
  if (recent && (recent.mine >= LINKS_PER_EMAIL || recent.everyone >= LINKS_GLOBAL)) {
    return json({ error: "Too many sign-in links requested. Use the one already in your inbox, or try again in a few minutes." },
                429, { "retry-after": "900" });
  }

  const token = randToken(32);
  await env.DB.prepare(
    "INSERT INTO login_tokens (token,email,created_at,expires_at) VALUES (?,?,?,?)"
  ).bind(token, email, t, t + TOKEN_TTL).run();

  const link = `${env.APP_BASE_URL}/api/auth/verify?token=${token}`;
  const res = await sendEmail(env, {
    to: email,
    fromName: "Invoicer",
    subject: "Your Invoicer sign-in link",
    text: `Sign in to Invoicer:\n${link}\n\nThis link expires in 15 minutes. If you didn't request it, ignore this email.`,
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px">
      <h2 style="color:#4f46e5">Sign in to Invoicer</h2>
      <p>Click the button below, then confirm on the page that opens. This link expires in 15 minutes.</p>
      <p style="margin:24px 0"><a href="${link}" style="background:#4f46e5;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:bold">Sign in</a></p>
      <p style="color:#6b7280;font-size:12px">If the button doesn't work, paste this URL:<br>${link}</p>
      <p style="color:#9ca3af;font-size:11px">Didn't request this? You can safely ignore it.</p></div>`,
  });
  if (!res.ok) {
    // No email went out, so this attempt must not count against the address:
    // three failed sends would otherwise lock it out for 15 minutes with a
    // message pointing at a link that was never delivered.
    await env.DB.prepare("DELETE FROM login_tokens WHERE token=?").bind(token).run().catch(() => {});
    return bad("could not send email: " + (res.error || res.status), 502);
  }
  return json({ ok: true, message: "Check your email for the sign-in link." });
}

/* GET /api/auth/verify?token= - what the emailed link opens.

   It signs nobody in. It shows which address the link is for and a button;
   pressing it POSTs the token to authVerify below, and that is the sign-in.
   Opening the link used to be the sign-in, which went wrong two ways:

   - Mail scanners and link previewers fetch every URL in a message. One GET
     spent the single-use token, and the person who then clicked was told the
     link was invalid.
   - A link is something one person can send another. Whoever opened one made
     for somebody else's address was silently signed in to THAT account, and
     anything they then saved - business details, invoices - landed in it.
     Now the page names the account first, and the POST is covered by the
     same-origin check, so no other site can press the button for them.

   Nothing is written here: a link that is opened and abandoned stays usable. */
async function authVerifyPage(env, url) {
  const token = String(url.searchParams.get("token") || "").slice(0, 200);
  const row = token
    ? await env.DB.prepare("SELECT email, used_at, expires_at FROM login_tokens WHERE token=?").bind(token).first()
    : null;
  if (!row || row.used_at || row.expires_at < now())
    return new Response(null, { status: 302, headers: { Location: "/?auth=invalid" } });

  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Sign in to Invoicer</title>
<style>
  :root{color-scheme:light dark}
  body{margin:0;background:#f4f4f5;color:#18181b;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif}
  main{max-width:400px;margin:12vh auto 0;padding:0 18px;text-align:center}
  h1{font-size:21px;margin:0 0 10px}
  p{margin:0 0 20px;color:#52525b;font-size:15px}
  b{color:#18181b;word-break:break-all}
  button{width:100%;padding:14px 20px;font:inherit;font-weight:700;color:#fff;background:#4f46e5;border:0;border-radius:11px;cursor:pointer}
  button:hover{background:#4338ca}
  button:focus-visible{outline:3px solid #a5b4fc;outline-offset:2px}
  .fine{margin-top:18px;font-size:13px;color:#71717a}
  @media (prefers-color-scheme: dark){
    body{background:#18181b;color:#fafafa} p{color:#a1a1aa} b{color:#fafafa} .fine{color:#a1a1aa}
  }
</style></head><body><main>
  <h1>Sign in to Invoicer</h1>
  <p>You are signing in as <b>${esc(row.email)}</b>.</p>
  <form method="post" action="/api/auth/verify">
    <input type="hidden" name="token" value="${esc(token)}">
    <button type="submit" autofocus>Sign in</button>
  </form>
  <p class="fine">Not your address, or didn't ask for this? Close this page - nothing happens until you press the button.</p>
</main></body></html>`;
  return new Response(html, { status: 200, headers: {
    "content-type": "text/html; charset=utf-8",
    "x-robots-tag": "noindex, nofollow",
    // The token is in this page's URL; it must not travel in a Referer to any
    // other site. "same-origin", not "no-referrer": under no-referrer a browser
    // sends the form's POST with "Origin: null", which the same-origin check
    // in api() rightly refuses - the button would never work.
    "referrer-policy": "same-origin",
  } });
}

/* POST /api/auth/verify - the button on that page. Spends the token and mints
   the session. Below the same-origin check in api(). */
async function authVerify(env, body) {
  const token = String(body.token ?? "").slice(0, 200);
  const row = token ? await env.DB.prepare("SELECT * FROM login_tokens WHERE token=?")
    .bind(token).first() : null;
  // 303: the browser follows with a GET, whatever it sent to get here.
  const redirect = (to) => new Response(null, { status: 303, headers: { Location: to } });

  if (!row || row.used_at || row.expires_at < now())
    return redirect("/?auth=invalid");

  // Claimed in one statement, and only the request that actually flipped the
  // row goes on. Read-then-write let two requests racing on the same link both
  // pass the check above and each mint a session from a "single-use" token.
  const claim = await env.DB.prepare(
    "UPDATE login_tokens SET used_at=? WHERE token=? AND used_at IS NULL"
  ).bind(now(), token).run();
  if (!claim.meta?.changes) return redirect("/?auth=invalid");

  // find or create user (case-insensitive match; row.email is already lowercased
  // at request time, and OAuth lowercases too — so both methods share one row).
  const email = (row.email || "").trim().toLowerCase();
  // Checked again here: the policy may have been tightened after the link was sent.
  if (!signInAllowed(env, email)) return redirect("/?auth=denied");
  let user = await env.DB.prepare("SELECT * FROM users WHERE lower(email)=?")
    .bind(email).first();
  if (!user) {
    const id = uid();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)")
      .bind(id, email, now()).run();
    user = { id };
  }

  // create session
  const sid = randToken(32);
  await env.DB.prepare(
    "INSERT INTO sessions (id,user_id,created_at,expires_at) VALUES (?,?,?,?)"
  ).bind(sid, user.id, now(), now() + SESSION_TTL).run();
  const signed = await sign(sid, sessionKey(env));

  return new Response(null, {
    status: 303,
    headers: {
      Location: "/?auth=ok",
      "Set-Cookie": cookie(SESSION_COOKIE, signed, { maxAge: SESSION_TTL / 1000 }),
    },
  });
}

/* Drop sign-in rows that can never be used again. Nothing else removes them:
   an expired session only stops validating, and a spent or lapsed magic link
   just sits there. Links are kept a day past expiry so the request ceilings in
   authRequest still see the hour they count over. Never throws. */
async function sweepAuth(env) {
  try {
    const t = now();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(t),
      env.DB.prepare("DELETE FROM login_tokens WHERE expires_at < ?").bind(t - 24 * 60 * 60 * 1000),
    ]);
  } catch (e) {
    console.error("sweepAuth failed", String(e?.message || e));
  }
}

async function authLogout(request, env) {
  const secret = sessionKey(env);
  const raw = parseCookies(request)[SESSION_COOKIE];
  if (raw && secret) {
    const sid = await unsign(raw, secret);
    if (sid) await env.DB.prepare("DELETE FROM sessions WHERE id=?").bind(sid).run();
  }
  return json({ ok: true }, 200, { "Set-Cookie": cookie(SESSION_COOKIE, "", { del: true }) });
}

// ── businesses ───────────────────────────────────────────────────
//
// One account, several trading names. Each carries its own identity, its own
// invoice-number prefix and its own tax defaults, and each may carry a shop link
// that gets printed as a QR. See src/business.js.

const WRITE_PLACEHOLDERS = BIZ_WRITE_COLUMNS.split(",").map(() => "?").join(",");

/* PUT /api/profile — edit a business in place.

   Still called "profile" because that is what the form is, but it now writes to
   a row in `businesses` rather than to the user. Without an explicit id it edits
   the default, which is exactly what the single-business case wants and keeps
   an older cached client working. */
async function saveProfile(env, user, b) {
  const target = b.businessId
    ? await businessById(env, user.id, b.businessId)
    : await defaultBusiness(env, user.id);
  if (!target) return bad("no such business", 404);

  // Only what the payload carries. The Settings modal sends a subset, and
  // blanking the rest is how the signature and the shop link used to vanish.
  const { cols, vals } = businessPatch(b);
  if (cols.length) {
    await env.DB.prepare(
      `UPDATE businesses SET ${cols.map((c) => `${c}=?`).join(",")} WHERE id=? AND user_id=?`
    ).bind(...vals, target.id, user.id).run();
  }

  return json({ ok: true, id: target.id });
}

async function listBusinesses(env, user) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM businesses WHERE user_id=? ORDER BY is_default DESC, created_at ASC"
  ).bind(user.id).all();
  return json({ businesses: (results || []).map(publicBusiness) });
}

async function createBusiness(env, user, b) {
  const name = String(b.bizName || "").trim();
  if (!name) return bad("a business needs a name");

  const id = uid();
  const first = !(await defaultBusiness(env, user.id));
  await env.DB.prepare(
    `INSERT INTO businesses (id,user_id,${BIZ_WRITE_COLUMNS},is_default,created_at)
     VALUES (?,?,${WRITE_PLACEHOLDERS},?,?)`
  ).bind(id, user.id, ...businessValues(b), first ? 1 : 0, now()).run();

  return json({ ok: true, id });
}

/* PUT /api/businesses/:id — edit, and optionally make it the default. */
async function updateBusiness(env, user, id, b) {
  const target = await businessById(env, user.id, id);
  if (!target) return bad("no such business", 404);

  const { cols, vals } = businessPatch(b);
  const batch = cols.length ? [
    env.DB.prepare(
      `UPDATE businesses SET ${cols.map((c) => `${c}=?`).join(",")} WHERE id=? AND user_id=?`
    ).bind(...vals, id, user.id),
  ] : [];
  if (b.makeDefault) {
    batch.unshift(env.DB.prepare("UPDATE businesses SET is_default=0 WHERE user_id=?").bind(user.id));
    batch.push(env.DB.prepare("UPDATE businesses SET is_default=1 WHERE id=? AND user_id=?")
      .bind(id, user.id));
  }
  await env.DB.batch(batch);
  return json({ ok: true, id });
}

/* DELETE /api/businesses/:id

   Refused while any invoice was issued under it. Deleting would either orphan
   those invoices or, worse, silently re-point them at another business — which
   would rewrite the trading name and GSTIN on documents already sent to
   customers and to the tax authority. Archiving is a feature for another day;
   refusing is the honest answer today. */
async function deleteBusiness(env, user, id) {
  const target = await businessById(env, user.id, id);
  if (!target) return bad("no such business", 404);

  const used = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM invoices WHERE business_id=? AND user_id=?"
  ).bind(id, user.id).first();
  if (used && used.n > 0) {
    return bad(`This business has ${used.n} invoice${used.n === 1 ? "" : "s"} issued under it `
             + `and cannot be deleted — their name, GSTIN and payment details come from it.`, 409);
  }

  const { results } = await env.DB.prepare(
    "SELECT id FROM businesses WHERE user_id=? AND id<>? ORDER BY created_at ASC"
  ).bind(user.id, id).all();
  if (!results || !results.length) return bad("an account needs at least one business", 409);

  const batch = [env.DB.prepare("DELETE FROM businesses WHERE id=? AND user_id=?").bind(id, user.id)];
  // Never leave the account without a default.
  if (target.is_default) {
    batch.push(env.DB.prepare("UPDATE businesses SET is_default=1 WHERE id=?").bind(results[0].id));
  }
  await env.DB.batch(batch);
  return json({ ok: true });
}

// ── invoices ─────────────────────────────────────────────────────
/* GET /api/invoices[?q=&limit=&before=&beforeId=] - newest first.

   The list used to be the newest 200 and nothing else: once an account passed
   200 invoices (the shop raises one per order) everything older could not be
   reached from the dashboard at all. Now it can be searched and paged.

   q       matches the invoice number, the client's name or email, the shop
           order reference, or (3+ digits) the client's mobile
   limit   rows per page, 1-200; 200 when absent, which is what a cached copy
           of the old client expects
   before, beforeId   created_at and id of the last row already shown

   `more` says whether another page exists. */
async function listInvoices(env, user, url) {
  const qp = url ? url.searchParams : new URLSearchParams();
  const raw = String(qp.get("q") || "").trim().slice(0, 60);
  // Matched with instr(), not LIKE: D1 refuses a LIKE pattern over 50 bytes,
  // so a pasted email address or a longer name in Tamil made the search fail
  // outright. instr has no such limit and no wildcards to escape.
  const needle = raw.toLowerCase();
  const digits = raw.replace(/\D/g, "");
  const asked = Math.floor(Number(qp.get("limit")));
  const limit = Number.isFinite(asked) && asked >= 1 ? Math.min(asked, 200) : 200;
  const before = Number(qp.get("before"));
  const paged = qp.has("before") && Number.isFinite(before);
  const beforeId = String(qp.get("beforeId") || "").slice(0, 64);

  const { results } = await env.DB.prepare(
    `SELECT id,number,client_name,issue_date,due_date,status,currency,total,created_at FROM invoices
      WHERE user_id = ?
        AND (? = '' OR instr(lower(COALESCE(number,'')), ?) > 0 OR instr(lower(COALESCE(client_name,'')), ?) > 0
             OR instr(lower(COALESCE(client_email,'')), ?) > 0 OR instr(lower(COALESCE(source_ref,'')), ?) > 0
             OR (? <> '' AND instr(COALESCE(client_phone,''), ?) > 0))
        AND (? = 0 OR created_at < ? OR (created_at = ? AND id < ?))
      ORDER BY created_at DESC, id DESC LIMIT ?`
  ).bind(user.id, raw, needle, needle, needle, needle, digits.length >= 3 ? digits : "", digits,
         paged ? 1 : 0, paged ? before : 0, paged ? before : 0, beforeId, limit + 1).all();
  const rows = results || [];
  return json({ invoices: rows.slice(0, limit), more: rows.length > limit });
}

/* The editable half of an invoice, read off a request body.

   Shared by create and update so the two cannot drift on what a field is called
   or how it is clamped. Everything NOT in here — share_token, the rzp_* columns,
   paid_at, source, source_ref, created_at — is owned by the server and survives
   an edit untouched. */
/* The five statuses an invoice can have. Saved trimmed and upper-cased, so
   every check elsewhere (the edit lock, payability, the delivery cron's "not
   VOID") compares against exactly these; anything else is refused on save
   rather than stored as a status nothing recognises. Blank means UNPAID. */
const STATUSES = new Set(["UNPAID", "PAID", "DUE", "DRAFT", "VOID"]);
const cleanStatus = (s) => String(s ?? "").trim().toUpperCase() || "UNPAID";

// Free text off a request body: always a string (a number or an object where
// text was expected used to throw, or reach D1 as something it cannot bind),
// and bounded, so one save cannot park megabytes in a row every list reads.
// The ceilings are far above anything a real invoice carries.
const text = (v, max) => (v == null || typeof v === "object" ? "" : String(v)).slice(0, max);
// A finite number or 0. JSON happily carries 1e999, which parses to Infinity.
const num = (v) => { const n = +v; return Number.isFinite(n) ? n : 0; };
const MAX_LINE_ITEMS = 200;

function invoiceFields(b) {
  return {
    number: text(b.number, 60), issue_date: text(b.issueDate, 20), due_date: text(b.dueDate, 20),
    // A symbol or a short code. Rendering escapes it; the clamp just keeps a
    // pasted paragraph out of every money column.
    currency: text(b.currency || "₹", 40).trim().slice(0, 8) || "₹", tax_mode: text(b.taxMode, 20) || "gst",
    tax_rate: num(b.taxRate), discount_pct: num(b.discount),
    shipping: num(b.shipping), shipping_mode: text(b.shippingMode, 60),
    // A fee, like shipping, not a line item. Snapshot with its label so a later
    // change to the business default cannot reword an invoice already sent.
    packaging: num(b.packaging), packaging_label: text(b.packagingLabel, 60),
    // Stored as 0/1 so SQLite keeps it an INTEGER, and snapshot per invoice: the
    // total column is computed with it, so a later toggle must not change what
    // an already-sent invoice re-renders as.
    round_off: b.roundOff ? 1 : 0,
    // Per-invoice pay-QR switch, snapshotted for the same reason. ABSENT means
    // on: an older client or the shop ingest sends nothing and must not lose it.
    show_pay_qr: (b.showPayQr === false || b.showPayQr === 0) ? 0 : 1,
    status: cleanStatus(b.status), notes: text(b.notes, 5000),
    client_name: text(b.clName, 200), client_email: text(b.clEmail, 200),
    // Normalised to E.164 digits on the way in, or "" - never a raw string a
    // later send would have to guess at. See toE164.
    client_phone: toE164(b.clPhone),
    client_addr: text(b.clAddr, 1000), client_gst: text(b.clGst, 40),
    // A thank-you, not a charge. Deliberately NOT read by computeTotals, so it
    // cannot move the amount due or the taxable value in either direction.
    gift_code: text(b.giftCode, 200).trim().slice(0, 60),
    gift_amount: num(b.giftAmount),
    // Part-payment collected by hand; see balanceOf in invoice-html.js. Rupees,
    // never negative, rounded to paise. Meaningless once PAID, so not kept then.
    amount_received: cleanStatus(b.status) === "PAID" ? 0
      : Math.max(0, Math.round(num(b.amountReceived) * 100) / 100),
  };
}

// The rows of a save, cleaned once so the total that is computed and the rows
// that are stored come from the same values.
function lineItems(raw) {
  return (Array.isArray(raw) ? raw : []).map((it) => ({
    description: text(it?.description ?? it?.desc, 1000), qty: num(it?.qty), rate: num(it?.rate),
  }));
}

// Line items are replaced wholesale rather than diffed: they have no stable
// identity in the form (a row is a position, not a thing), so "which row is
// this?" has no answer to diff against.
//
// Returned as statements rather than run here, so the caller can put them in
// ONE batch with whatever else must land together. A D1 batch is a
// transaction: the old rows are never deleted without the new ones arriving
// (a failure between the two used to leave an invoice whose stored total had
// no rows behind it).
//
// `editOf` (the user id) is passed on an edit: each statement then applies only
// while the invoice is still this user's and still open - see STILL_OPEN.
const STILL_OPEN = "upper(COALESCE(status,'')) <> 'PAID' AND COALESCE(rzp_payment_id,'') = ''";
function lineItemStatements(env, invoiceId, items, editOf = null) {
  if (!editOf) {
    const stmt = env.DB.prepare(
      "INSERT INTO line_items (id,invoice_id,pos,description,qty,rate) VALUES (?,?,?,?,?,?)"
    );
    return items.map((it, i) => stmt.bind(uid(), invoiceId, i, it.description, it.qty, it.rate));
  }
  const open = `EXISTS (SELECT 1 FROM invoices WHERE id=? AND user_id=? AND ${STILL_OPEN})`;
  const stmt = env.DB.prepare(
    `INSERT INTO line_items (id,invoice_id,pos,description,qty,rate) SELECT ?,?,?,?,?,? WHERE ${open}`
  );
  return [
    env.DB.prepare(`DELETE FROM line_items WHERE invoice_id=? AND ${open}`).bind(invoiceId, invoiceId, editOf),
    ...items.map((it, i) => stmt.bind(uid(), invoiceId, i, it.description, it.qty, it.rate, invoiceId, editOf)),
  ];
}

// The unique index on (user_id, number) refusing a write. numberTaken() checks
// first, but two saves racing on one number both pass that check; the loser
// used to surface as a bare 500.
const isNumberClash = (e) => /UNIQUE constraint failed/i.test(String(e?.message || e));

/* Is this number already spoken for by another of this user's invoices?

   The number field is typed by a human, so a clash is refused rather than
   silently rewritten — quietly renumbering someone's invoice is how you end up
   with a document whose number nobody can find again.

   VOID rows are ignored, matching the partial unique index in migration 0009:
   a cancelled invoice keeps its number for the record, and reusing that number
   for its replacement is normal practice. */
async function numberTaken(env, user, number, exceptId = null) {
  if (!number) return false;
  const row = await env.DB.prepare(
    `SELECT id FROM invoices
      WHERE user_id=? AND number=? AND status <> 'VOID' AND id <> ?`
  ).bind(user.id, number, exceptId || "").first();
  return Boolean(row);
}

async function createInvoice(env, user, b) {
  const id = uid(); const t = now();
  const items = lineItems(b.items);
  if (items.length > MAX_LINE_ITEMS) return bad(`An invoice can carry at most ${MAX_LINE_ITEMS} line items.`, 400);
  const inv = invoiceFields(b);
  if (!STATUSES.has(inv.status)) return bad("Status must be UNPAID, PAID, DUE, DRAFT or VOID.", 400);
  const upi = cleanUpiRef(b.upiRef);
  if (!upi.ok) return bad(upi.error, 400);

  if (await numberTaken(env, user, inv.number))
    return bad(`Invoice number ${inv.number} is already in use.`, 409);

  const { total } = computeTotals(inv, items);

  // Which business is issuing this. Validated against the account rather than
  // trusted, and pinned now rather than looked up at render time — this is the
  // column that stops a reprint two months from now carrying whichever trading
  // name happens to be selected then.
  const biz = (b.businessId && await businessById(env, user.id, b.businessId))
           || await defaultBusiness(env, user.id);

  // The invoice and its rows in one batch: both are stored or neither is.
  const insert = env.DB.prepare(
    `INSERT INTO invoices (id,user_id,business_id,number,issue_date,due_date,currency,tax_mode,tax_rate,
       discount_pct,shipping,shipping_mode,packaging,packaging_label,round_off,show_pay_qr,status,notes,client_name,client_email,client_phone,client_addr,client_gst,total,gift_code,gift_amount,amount_received,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(id, user.id, biz ? biz.id : null,
         inv.number, inv.issue_date, inv.due_date, inv.currency, inv.tax_mode,
         inv.tax_rate, inv.discount_pct, inv.shipping, inv.shipping_mode,
         inv.packaging, inv.packaging_label, inv.round_off, inv.show_pay_qr,
         inv.status, inv.notes,
         inv.client_name, inv.client_email, inv.client_phone, inv.client_addr, inv.client_gst, total,
         inv.gift_code, inv.gift_amount, inv.amount_received, t, t);
  try {
    await env.DB.batch([insert, ...lineItemStatements(env, id, items)]);
  } catch (e) {
    if (isNumberClash(e)) return bad(`Invoice number ${inv.number} is already in use.`, 409);
    throw e;
  }
  await recordUpiRef(env, id, inv.status, upi.ref);
  await rememberCustomer(env, user.id, inv);

  return json({ ok: true, id, total });
}

/* The UPI reference, written beside the form fields rather than among them: it
   belongs to the payment, not the document, and is only meaningful on a PAID
   invoice. On anything else it is ignored rather than stored, so an invoice
   flipped back to UNPAID before saving does not keep a stale ref. */
async function recordUpiRef(env, id, status, ref) {
  if (!ref || String(status || "").toUpperCase() !== "PAID") return;
  await env.DB.prepare(
    "UPDATE invoices SET upi_ref=?, paid_via=COALESCE(paid_via,'upi_manual'), updated_at=? WHERE id=?"
  ).bind(ref, now(), id).run();
}


/* Edit an invoice in place.

   Until this existed, Save and Email both created a NEW invoice every press —
   which is how production ended up with 25 invoices under 14 numbers, including
   five copies of one and three copies of another marked PAID at three different
   amounts.

   A PAID invoice is refused. It is a record of money that has moved: an invoice
   paid through the share link carries rzp_payment_id and the exact rzp_amount
   that was charged, and letting a later edit move the total away from that
   produces a document contradicting the customer's bank statement — the failure
   ingest.js exists to prevent on the shop path.

   The lock is decided from the STORED row, never from the submitted body. A
   check against `b.status` would be no lock at all: posting status:"UNPAID"
   would unlock any paid invoice. */
async function updateInvoice(env, user, id, b) {
  const existing = await env.DB.prepare(
    "SELECT id, status, rzp_payment_id FROM invoices WHERE id=? AND user_id=?"
  ).bind(id, user.id).first();
  if (!existing) return bad("not found", 404);

  const paid = String(existing.status || "").toUpperCase() === "PAID" || existing.rzp_payment_id;
  if (paid) {
    // 409, not 403: the request is well-formed and the caller is entitled to
    // this invoice — it is the invoice's state that refuses.
    return bad("This invoice is paid and can no longer be edited. " +
               "Issue a credit note or a new invoice instead.", 409);
  }

  const items = lineItems(b.items);
  if (items.length > MAX_LINE_ITEMS) return bad(`An invoice can carry at most ${MAX_LINE_ITEMS} line items.`, 400);
  const inv = invoiceFields(b);
  if (!STATUSES.has(inv.status)) return bad("Status must be UNPAID, PAID, DUE, DRAFT or VOID.", 400);
  const upi = cleanUpiRef(b.upiRef);
  if (!upi.ok) return bad(upi.error, 400);

  if (await numberTaken(env, user, inv.number, id))
    return bad(`Invoice number ${inv.number} is already in use.`, 409);

  const { total } = computeTotals(inv, items);

  // Named columns only. `created_at`, `share_token`, `rzp_order_id`,
  // `rzp_amount`, `rzp_payment_id`, `paid_at`, `source`, `source_ref` and
  // `business_id` are deliberately absent — a shared pay link must keep working
  // across an edit, the payment trail is not the form's to rewrite, and the
  // business that issued an invoice is not an editable property of it. Moving an
  // invoice between trading names would change the GSTIN on a document already
  // sent; that is a credit note, not an edit.
  //
  // The paid lock is repeated in the WHERE. The check at the top read the row
  // some milliseconds ago; a payment landing in between (the Razorpay webhook
  // marks the invoice PAID on its own) must not be overwritten by a form that
  // was filled in while it was still unpaid.
  //
  // One batch, so the rows and the header change together or not at all. The
  // rows go first and the header last: every statement carries the same "still
  // open" condition, and the header is the one that may itself set PAID.
  let res;
  try {
    const header = env.DB.prepare(
    `UPDATE invoices SET number=?, issue_date=?, due_date=?, currency=?, tax_mode=?,
       tax_rate=?, discount_pct=?, shipping=?, shipping_mode=?, packaging=?, packaging_label=?,
       round_off=?, show_pay_qr=?,
       status=?, notes=?, client_name=?, client_email=?, client_phone=?, client_addr=?, client_gst=?,
       total=?, gift_code=?, gift_amount=?, amount_received=?, updated_at=?
     WHERE id=? AND user_id=? AND ${STILL_OPEN}`
    ).bind(inv.number, inv.issue_date, inv.due_date, inv.currency, inv.tax_mode,
         inv.tax_rate, inv.discount_pct, inv.shipping, inv.shipping_mode,
         inv.packaging, inv.packaging_label, inv.round_off, inv.show_pay_qr,
         inv.status, inv.notes, inv.client_name, inv.client_email, inv.client_phone, inv.client_addr,
         inv.client_gst, total, inv.gift_code, inv.gift_amount, inv.amount_received, now(), id, user.id);
    const out = await env.DB.batch([...lineItemStatements(env, id, items, user.id), header]);
    res = out[out.length - 1];
  } catch (e) {
    if (isNumberClash(e)) return bad(`Invoice number ${inv.number} is already in use.`, 409);
    throw e;
  }
  if (!res?.meta?.changes) {
    return bad("This invoice was paid (or deleted) while you were editing it, so the edit was not saved. " +
               "Reopen it to see how it stands.", 409);
  }
  await recordUpiRef(env, id, inv.status, upi.ref);
  await rememberCustomer(env, user.id, inv, { isNew: false });   // an edit: details only, not another invoice

  return json({ ok: true, id, total, updated: true });
}

/* A random invoice number this user is not already using — see numbering.js.
   The prefix is a property of the business. An explicit ?prefix= wins — that is
   the client telling us which business is filling the form — and the account's
   default business is the fallback for a caller that sends none. */
async function nextInvoiceNumber(env, user, url) {
  let asked = url.searchParams.get("prefix");
  if (!asked) {
    const biz = await defaultBusiness(env, user.id);
    asked = biz ? biz.def_prefix : "";
  }
  const n = await freeInvoiceNumber(env, user.id, asked);
  // 40 blind misses means the 9000-number space is genuinely crowded for this
  // year. Say so rather than returning a number that will be rejected on save.
  return n ? json({ number: n }) : bad("Could not find a free invoice number — too many used this year.", 409);
}

async function loadInvoice(env, user, id) {
  const inv = await env.DB.prepare("SELECT * FROM invoices WHERE id=? AND user_id=?")
    .bind(id, user.id).first();
  if (!inv) return null;
  const { results } = await env.DB.prepare(
    "SELECT description,qty,rate,pos FROM line_items WHERE invoice_id=? ORDER BY pos"
  ).bind(id).all();
  // Attach the business that ISSUED this invoice, not whichever one the account
  // happens to have selected now. See src/business.js.
  await attachBusiness(env, inv);
  return { inv, items: results || [] };
}

async function getInvoice(env, user, id) {
  const r = await loadInvoice(env, user, id);
  if (!r) return bad("not found", 404);
  return json(r);
}

async function deleteInvoice(env, user, id) {
  const res = await env.DB.prepare("DELETE FROM invoices WHERE id=? AND user_id=?")
    .bind(id, user.id).run();
  return json({ ok: true, deleted: res.meta?.changes || 0 });
}

async function emailInvoice(env, user, id, b) {
  // Same allow-list as print and WhatsApp. Emails go out under the deployment's
  // Resend domain and cost per message, so "signed in" is not enough.
  if (!maySend(env, user.email)) return bad("this account cannot send messages", 403);
  const r = await loadInvoice(env, user, id);
  if (!r) return bad("not found", 404);
  // text(): a number or a list where the address belongs used to throw here.
  const to = (text(b.to, 320) || r.inv.client_email || "").trim();
  if (!isEmail(to)) return bad("valid recipient email required");

  // Same CID treatment as the auto-raised invoice: the stored logo is a data:
  // URI, and every mail client strips those, so it has to travel as an
  // attachment. This path had the bug too — the dashboard's "email invoice"
  // button has been sending a broken image for as long as logos have existed.
  //
  // Read off the invoice, not the user: loadInvoice has already attached the
  // business that issued it, so emailing an old AswinCloud invoice sends the
  // AswinCloud logo even while 3DPrints is the account's current default.
  const logo = logoAttachment(r.inv.biz_logo);

  // Mint the share token here too, so an emailed invoice always carries a link
  // the client can pay from — without the owner having to remember to press
  // "Copy link" first. Reuses the existing token when there is one, so the URL
  // in an old email keeps working.
  let payUrl = null;
  if (String(r.inv.status || "").toUpperCase() !== "PAID") {
    let token = r.inv.share_token;
    if (!token) {
      token = randToken(16);
      await env.DB.prepare("UPDATE invoices SET share_token=?, updated_at=? WHERE id=?")
        .bind(token, now(), id).run();
    }
    payUrl = shareUrl(env, token);
  }

  // The order QR travels the same way the logo does, and for the same reason.
  const qr = qrAttachment(r.inv);
  const sign = signAttachment(r.inv);
  const payQr = payQrAttachment(r.inv);
  const html = renderInvoiceEmail(r.inv, r.items, {
    logoSrc: logo ? logo.src : "",
    payUrl,
    qrSrc: qr ? qr.src : "",
    signSrc: sign ? sign.src : "",
    paySrc: payQr ? payQr.src : "",
    showGift: true,          // the client's own copy
  });

  const attachments = [];
  if (logo) attachments.push(logo.attachment);
  if (qr) attachments.push(qr.attachment);
  if (sign) attachments.push(sign.attachment);
  if (payQr) attachments.push(payQr.attachment);

  // The PDF. The browser sends one when it has the invoice rendered (a bitmap of
  // the on-screen sheet, which matches what the user is looking at). Accept it
  // only if it looks like a real base64 PDF within a sane size.
  const safeNum = String(r.inv.number || "invoice").replace(/[^A-Za-z0-9._-]/g, "-");
  const pdf = typeof b.pdfBase64 === "string" ? b.pdfBase64.trim() : "";
  if (pdf && pdf.length < 8_000_000 && /^[A-Za-z0-9+/=]+$/.test(pdf)) {
    attachments.push({ filename: `${safeNum}.pdf`, content: pdf, content_type: "application/pdf" });
  } else {
    // No browser PDF — generate one here. Previously this path simply sent no
    // attachment, so an invoice emailed from anywhere the client-side renderer
    // had not run arrived without one.
    try {
      const bytes = renderInvoicePdf(r.inv, r.items, computeTotals(r.inv, r.items), { showGift: true });
      attachments.push({ filename: `${safeNum}.pdf`, content: toBase64(bytes), content_type: "application/pdf" });
    } catch (e) {
      console.error("invoice pdf failed", r.inv.number, e?.message || e);
    }
  }

  const bizName = String(r.inv.biz_name || "").trim();
  const res = await sendEmail(env, {
    to,
    bcc: user.email,
    fromName: `${bizName || "Invoicer"} Billing`,
    subject: text(b.subject, 200).trim() || `Invoice ${r.inv.number} from ${bizName || "us"}`,
    html,
    text: `Invoice ${r.inv.number}. Total ${r.inv.currency} ${r.inv.total}. View the HTML version in an email client.`,
    attachments: attachments.length ? attachments : undefined,
  });
  if (!res.ok) return bad("email failed: " + (res.error || res.status), 502);
  return json({ ok: true, id: res.id });
}
