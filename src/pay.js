// Shareable invoice links, paid online with Razorpay.
//
// ── The invariant ────────────────────────────────────────────────────────────
//
//   The client is charged EXACTLY the figure the page shows them.
//
// The amount comes from computeTotals(inv, items) — the same call that renders
// the total in the invoice body — and never from the request. A browser that
// posts its own amount is ignored, because it is never read. This mirrors
// priceCart() in the shop ("prices come from D1, this is the whole security
// model") and the transcription rule in ingest.js.
//
// ── Who marks an invoice paid ────────────────────────────────────────────────
//
// The WEBHOOK, and nothing else. The checkout callback is signature-verified and
// worth having — it tells the client instantly that their money arrived — but it
// is delivered by the browser that just paid, so it only records the payment id.
// Razorpay's server-to-server order.paid event is the one that writes PAID.
// A /pay invoice is likewise born from order.paid — or from the half-hourly
// sweep (sweepPayLinks) should a delivery never arrive.
//
// ── Auth ─────────────────────────────────────────────────────────────────────
//
// There is no login for clients. The share token IS the credential: 32 hex
// characters from randToken(16), unguessable, and unrelated to the invoice id.
// Anyone holding the link can read the invoice and pay it — that is the point of
// the feature — so the token is the only thing standing in for a session, and it
// is never derived from anything the owner exposes elsewhere.

import { json, bad, now, randToken, sendEmail, baseUrl, jsonForScript } from "./lib.js";
import { computeTotals, balanceOf, renderInvoiceEmail, esc, fmtDate } from "./invoice-html.js";
import { renderInvoicePdf } from "./invoice-pdf.js";
import { BIZ_SELECT, BIZ_JOIN } from "./business.js";
import { isPayLinkOrder, invoiceFromPaidOrder, paylinkEnabled, PAYLINK_SOURCE } from "./paylink.js";
import {
  createOrder, paymentsConfigured, publicKeyId,
  verifyCallbackSignature, verifyWebhookSignature,
  listOrders, orderPayments, createUpiQr, closeUpiQr,
} from "./razorpay.js";
import { upiAmountUri, upiAppLinks } from "./upi.js";
import { qrMatrix, qrPngBase64 } from "./qr.js";
import { sendPaidConfirmation } from "./ingest.js";
import { prettyE164 } from "./wa.js";

// randToken(16) renders as 32 hex characters. Validated before it reaches SQL so
// a malformed link is a cheap 404 rather than a query.
const TOKEN_RE = /^[0-9a-f]{32}$/;

// Razorpay settles in INR only. Invoicer supports other currencies, and an
// invoice in dollars must still be viewable — it simply cannot show a Pay
// button, because there is nothing correct to charge.
const PAYABLE_CURRENCY = "₹";

const payEnabled = (env) => String(env.PAY_ENABLED ?? "").toLowerCase() === "true";

// Rupees (REAL, as the invoice stores them) to integer paise (what Razorpay
// charges in). Rounded, never truncated: 0.1 + 0.2 in floats is the class of bug
// that puts an invoice a paisa off, and Razorpay rejects non-integers outright.
const paise = (rupees) => Math.round(Number(rupees || 0) * 100);

// ── loading ──────────────────────────────────────────────────────────────────
//
// The business block lives on the user row, so it is joined here the way
// loadInvoice() in index.js attaches it — one invoice, one render, whichever
// door it came through.
async function loadByToken(env, token) {
  if (!TOKEN_RE.test(String(token || ""))) return null;

  const inv = await env.DB.prepare(
    // The business is joined through the invoice, not the user: the public page
    // for a 3DPrints invoice must show 3DPrints' name and pay-to details even
    // after the account's default has moved on. See src/business.js.
    `SELECT i.*, u.email AS owner_email, ${BIZ_SELECT}
       FROM invoices i JOIN users u ON u.id = i.user_id
       ${BIZ_JOIN}
      WHERE i.share_token = ?`
  ).bind(token).first();
  if (!inv) return null;

  const { results } = await env.DB.prepare(
    "SELECT description,qty,rate,pos FROM line_items WHERE invoice_id=? ORDER BY pos"
  ).bind(inv.id).all();

  return { inv, items: results || [] };
}

// Everything that decides whether this invoice can be paid right now, in one
// place, so the page and the order endpoint cannot disagree about it — a button
// that appears but 400s is worse than no button.
function payability(env, inv, total) {
  if (!payEnabled(env)) return { ok: false, why: "Online payment is turned off." };
  if (!paymentsConfigured(env)) return { ok: false, why: "Online payment is not set up." };
  if (String(inv.status || "").toUpperCase() === "PAID") return { ok: false, why: "paid" };
  // A cancelled invoice is not payable. Its link stays valid on purpose — a
  // client holding one deserves to be told it was withdrawn rather than to meet
  // a 404 and wonder whether they are being scammed.
  if (String(inv.status || "").toUpperCase() === "VOID") return { ok: false, why: "void" };
  if ((inv.currency || PAYABLE_CURRENCY) !== PAYABLE_CURRENCY) {
    return { ok: false, why: `Online payment is available for ${PAYABLE_CURRENCY} invoices only.` };
  }
  if (paise(total) < 100) return { ok: false, why: "This invoice is below the ₹1 minimum." };
  return { ok: true };
}

// ── GET /i/:token.pdf — the invoice as a file ────────────────────────────────
//
// Public under the same token as the page, and for the same audience: the
// WhatsApp send hands Meta this URL to fetch the document header from, and a
// customer who saved the message can open it later. Rendered fresh from the
// row each time, so it always shows the invoice as it currently stands.
export async function sharePdf(env, token) {
  const loaded = await loadByToken(env, token);
  if (!loaded) return new Response("Not found", { status: 404 });
  const { inv, items } = loaded;
  const bytes = renderInvoicePdf(inv, items, computeTotals(inv, items), { showGift: false });
  const safeNum = String(inv.number || "invoice").replace(/[^A-Za-z0-9._-]/g, "-");
  return new Response(bytes, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${safeNum}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  });
}

// ── GET /i/:token — the public page ──────────────────────────────────────────
export async function sharePage(env, token) {
  const loaded = await loadByToken(env, token);
  if (!loaded) return notFoundPage();

  const { inv, items } = loaded;
  const t = computeTotals(inv, items);
  const due = balanceOf(inv, t.total).balance;
  const can = payability(env, inv, due);
  const isPaid = String(inv.status || "").toUpperCase() === "PAID";
  const isVoid = String(inv.status || "").toUpperCase() === "VOID";

  // The invoice body is renderInvoiceEmail's fragment verbatim. One template
  // across email, PDF and this page means a change to the invoice layout cannot
  // land in two of the three.
  // No showGift, deliberately: this page is a public URL, and a gift-card code
  // on it could be redeemed by anyone who has the link.
  const body = renderInvoiceEmail(inv, items, { logoSrc: inv.biz_logo || null });

  const bizName = (inv.biz_name || "Invoicer").trim();
  const amountLabel = `${inv.currency || PAYABLE_CURRENCY} ${Number(due).toLocaleString(
    (inv.currency || PAYABLE_CURRENCY) === "₹" ? "en-IN" : "en-US",
    { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // A cancelled invoice keeps its link working and says so. The alternative —
  // 404 — leaves a client who was sent this link unable to tell a withdrawn
  // invoice from a phishing attempt.
  const banner = isVoid
    ? `<div class="banner void">This invoice has been cancelled. No payment is due.</div>`
    : isPaid
      ? `<div class="banner paid">Paid${inv.paid_at ? ` on ${fmtDate(inv.paid_at)}` : ""} — thank you.</div>`
      : "";

  // Preview crawlers will not render a data: URI, and the logo is stored as one,
  // so it is served as bytes from /i/<token>/logo. Omitted entirely when there
  // is no logo — a broken preview image is worse than a text-only card.
  const ogImage = inv.biz_logo
    ? `\n<meta property="og:image" content="${esc(shareUrl(env, token))}/logo">`
    : "";

  // The Pay button is inert markup plus a fetch; Checkout is only loaded when
  // there is something to pay, so a settled invoice pulls no third-party script.
  //
  // The reassurance under it is a plain statement of fact, not a badge: Checkout
  // runs in an iframe served by razorpay.com, so the card number is entered into
  // Razorpay's page and this Worker never sees it. Someone deciding whether to
  // trust an unfamiliar link is asking exactly that question, and until now the
  // page did not answer it.
  const payUi = can.ok ? `
    <div class="paywrap">
      <button id="pay" class="pay">Pay ${esc(amountLabel)}</button>
      <div id="msg" class="msg"></div>
      <button id="qrbtn" class="qrbtn" type="button">Or pay by scanning a UPI QR</button>
      <div id="qrbox" class="qrbox" hidden>
        <img id="qrimg" alt="UPI QR code for ${esc(amountLabel)}" width="260">
        <div class="qrnote">Scan with any UPI app (Google Pay, PhonePe, Paytm, your bank).
          It is for exactly ${esc(amountLabel)} and works once. This page updates when the payment arrives.</div>
        <div id="qrmsg" class="msg"></div>
      </div>
      <div class="secure">
        <img src="/razorpay.svg" alt="Razorpay" class="rzp" width="104" height="22">
        <div class="secure-note">Card and UPI details are entered on Razorpay's
          secure checkout. This page never sees them.</div>
      </div>
    </div>
    <script src="https://checkout.razorpay.com/v1/checkout.js"></script>
    <script>${payScript(token, bizName, inv)}</script>
    <script>${qrScript(token)}</script>` :
    (isPaid || isVoid || !can.why || can.why === "paid" ? "" :
      `<div class="paywrap"><div class="msg">${esc(can.why)}</div></div>`);

  // Somewhere to check before paying. "Let me call them first" is what a careful
  // person does with an unfamiliar link, and a page with no way to do that gives
  // them only two options: pay on faith, or don't pay.
  const contactBits = [
    inv.biz_phone ? `<a href="tel:${esc(String(inv.biz_phone).replace(/[^\d+]/g, ""))}">${esc(inv.biz_phone)}</a>` : "",
    inv.biz_email ? `<a href="mailto:${esc(inv.biz_email)}">${esc(inv.biz_email)}</a>` : "",
  ].filter(Boolean).join(" &nbsp;·&nbsp; ");
  // A government registration number is the strongest thing this block can
  // carry: unlike a phone or an email, a stranger can check it against the
  // Udyam portal. Shown as plain text, not a badge.
  const reg = inv.biz_udyam
    ? `<div class="contact reg">Udyam Reg. No. (MSME): <b>${esc(inv.biz_udyam)}</b></div>` : "";
  const contact = (contactBits
    ? `<div class="contact">Questions about this invoice? Contact ${esc(bizName)}:<br>${contactBits}</div>`
    : "") + reg;

  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<!-- An invoice carries a client's name and address. It must never be indexed;
     the X-Robots-Tag header below says the same thing to crawlers that do not
     execute or parse the document. -->
<meta name="robots" content="noindex,nofollow,noarchive">
<title>Invoice ${esc(inv.number || "")} — ${esc(bizName)}</title>
<!-- Link preview for WhatsApp / SMS / Slack. A bare URL in a chat is what a scam
     looks like; a card with the business name and logo is the cheapest way to
     look like what it is.

     The AMOUNT and the CLIENT'S NAME are deliberately absent. A preview renders
     for everyone in the chat the link is forwarded to, and unlike the page
     itself it cannot be un-seen by closing the tab. The invoice number is
     included because the recipient needs to recognise which invoice it is. -->
<meta property="og:type" content="website">
<meta property="og:site_name" content="${esc(bizName)}">
<meta property="og:title" content="Invoice ${esc(inv.number || "")} from ${esc(bizName)}">
<meta property="og:description" content="View this invoice and pay it securely with Razorpay.">
<meta property="og:url" content="${esc(shareUrl(env, token))}">${ogImage}
<meta name="twitter:card" content="summary">
<meta name="theme-color" content="#4f46e5">
<style>
  :root { color-scheme: light dark; }
  body { margin:0; background:#f4f4f5; color:#18181b; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; }
  .sheet { max-width:680px; margin:0 auto; padding:18px 12px 48px; }
  .card { background:#fff; border-radius:14px; box-shadow:0 1px 3px rgba(0,0,0,.09); overflow:hidden; }
  .banner { padding:13px 16px; font-weight:700; font-size:14px; }
  .banner.paid { background:#dcfce7; color:#166534; }
  .banner.void { background:#fee2e2; color:#991b1b; }
  .paywrap { margin-top:18px; text-align:center; }
  .pay { width:100%; max-width:420px; padding:15px 22px; font-size:16px; font-weight:700;
         color:#fff; background:#4f46e5; border:0; border-radius:11px; cursor:pointer; }
  .pay:hover { background:#4338ca; }
  .pay:disabled { opacity:.6; cursor:default; }
  .msg { margin-top:11px; font-size:13px; color:#52525b; min-height:18px; }
  .msg.err { color:#b91c1c; }
  .msg.ok  { color:#166534; font-weight:600; }
  .secure { margin-top:14px; }
  .qrbtn { margin-top:12px; width:100%; max-width:420px; padding:12px 18px; font-size:14px; font-weight:600;
           color:#4f46e5; background:transparent; border:1.5px solid #c7d2fe; border-radius:11px; cursor:pointer; }
  .qrbtn:disabled { opacity:.6; cursor:default; }
  .qrbox { margin:14px auto 0; max-width:320px; }
  .qrbox img { width:100%; max-width:260px; height:auto; background:#fff; border-radius:12px; padding:8px; }
  .qrnote { margin-top:8px; font-size:12px; line-height:1.5; color:#71717a; }
  .rzp { height:22px; width:auto; opacity:.9; }
  .secure-note { margin:7px auto 0; max-width:360px; font-size:11.5px;
                 line-height:1.5; color:#71717a; }
  .contact { margin-top:22px; text-align:center; font-size:12px; color:#71717a;
             line-height:1.7; }
  .contact a { color:#4f46e5; text-decoration:none; font-weight:600; }
  .contact a:hover { text-decoration:underline; }
  @media (prefers-color-scheme: dark) {
    body { background:#18181b; color:#fafafa; }
    .card { background:#fff; }          /* the invoice itself stays a white sheet */
    .msg, .secure-note, .contact { color:#a1a1aa; }
    .contact a { color:#a5b4fc; }
    /* The wordmark is dark navy; lift it off a dark page. */
    .rzp { background:#fff; padding:5px 9px; border-radius:6px; opacity:1; }
  }
</style>
</head><body>
  <div class="sheet">
    <div class="card">${banner}${body}</div>
    ${payUi}
    ${contact}
  </div>
</body></html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-robots-tag": "noindex, nofollow, noarchive",
      // The amount and status can change; never let a shared link be cached as
      // "unpaid" by an intermediary after it has been settled.
      "cache-control": "no-store",
    },
  });
}

/* GET /i/:token/logo — the business logo as image bytes.

   The logo lives on the user row as a data: URI, which is fine for a browser and
   useless to a link-preview crawler: WhatsApp, Slack and iMessage all fetch
   og:image over HTTP and will not decode a data: URI. This turns it back into a
   normal image response.

   Gated by the same token as the page, so it exposes nothing the holder of the
   link cannot already see. */
export async function shareLogo(env, token) {
  const loaded = await loadByToken(env, token);
  if (!loaded) return new Response("not found", { status: 404 });

  const m = /^data:(image\/(?:png|jpe?g|gif|webp));base64,([A-Za-z0-9+/=]+)$/i
    .exec(String(loaded.inv.biz_logo || "").trim());
  if (!m) return new Response("no logo", { status: 404 });

  // atob gives a binary string; Uint8Array.from turns it into the bytes a
  // Response body needs. No Buffer without nodejs_compat.
  const bin = atob(m[2]);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));

  return new Response(bytes, {
    headers: {
      "content-type": m[1],
      // The logo rarely changes and a crawler may fetch it repeatedly; the
      // token in the path makes the URL specific enough to cache safely.
      "cache-control": "public, max-age=3600",
      "x-robots-tag": "noindex",
    },
  });
}

function notFoundPage() {
  // Deliberately says nothing about whether the token merely expired, was
  // revoked, or never existed — an enumerable difference would be a way to
  // probe for live links.
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex,nofollow">
     <title>Invoice not found</title>
     <div style="font-family:system-ui,sans-serif;max-width:420px;margin:80px auto;text-align:center;color:#3f3f46">
       <h1 style="font-size:19px">Invoice not found</h1>
       <p style="color:#71717a;font-size:14px">This link is not valid. Please ask the sender for a new one.</p>
     </div>`,
    { status: 404, headers: { "content-type": "text/html; charset=utf-8",
                              "x-robots-tag": "noindex, nofollow" } });
}

// The page's own script. Kept as a string rather than a static asset because the
// token and invoice details are baked in, and a static file would have to fetch
// them separately anyway.
/* The UPI QR button: fetch (or reuse) the invoice's Razorpay QR, show it, and
   poll the status while it is on screen so the page can say Paid. Stops polling
   after ten minutes, and offers a fresh QR once the shown one has expired. */
function qrScript(token) {
  const t = jsonForScript(token);
  return `
(function(){
  var T = ${t};
  var btn = document.getElementById('qrbtn'), box = document.getElementById('qrbox'),
      img = document.getElementById('qrimg'), msg = document.getElementById('qrmsg');
  if (!btn) return;
  var label = btn.textContent, poll = null, until = 0, closeBy = 0;
  function say(t, c){ msg.textContent = t; msg.className = 'msg' + (c ? ' ' + c : ''); }
  function stop(){ if (poll) { clearInterval(poll); poll = null; } }
  btn.onclick = async function(){
    btn.disabled = true; btn.textContent = 'Getting your QR…'; say('');
    try {
      var r = await fetch('/api/pay/' + T + '/qr', { method: 'POST' });
      var d = await r.json();
      if (!r.ok || !d.image) throw new Error(d.error || 'Could not get a QR.');
      img.src = d.image; closeBy = d.closeBy || 0;
      box.hidden = false; btn.hidden = true;
      if (closeBy) say('Valid until ' + new Date(closeBy).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + '.');
      until = Date.now() + 10 * 60 * 1000; stop();
      poll = setInterval(async function(){
        if (Date.now() > until) { stop(); say('Paid already? Reload this page to see the updated invoice.'); return; }
        if (closeBy && Date.now() > closeBy) { stop(); box.hidden = true; btn.hidden = false; btn.disabled = false;
          btn.textContent = 'That QR expired — get a new one'; return; }
        try {
          var s = await (await fetch('/api/pay/' + T + '/status')).json();
          if (s.status === 'PAID') { stop(); say('Payment received. Thank you!', 'ok'); setTimeout(function(){ location.reload(); }, 2000); }
        } catch (_) {}
      }, 5000);
    } catch (e) { say(e.message || String(e), 'err'); btn.disabled = false; btn.textContent = label; }
  };
})();`;
}

function payScript(token, bizName, inv) {
  const cfg = jsonForScript({
    token,
    name: bizName,
    description: `Invoice ${inv.number || ""}`.trim(),
    prefill: {
      name: inv.client_name || "",
      email: inv.client_email || "",
    },
  });
  return `
(function(){
  var CFG = ${cfg};
  var btn = document.getElementById('pay'), msg = document.getElementById('msg');
  var was = btn.textContent;
  function say(text, cls){ msg.textContent = text; msg.className = 'msg' + (cls ? ' ' + cls : ''); }
  function reset(){ btn.disabled = false; btn.textContent = was; }

  btn.onclick = async function(){
    btn.disabled = true; btn.textContent = 'Preparing…'; say('');
    var order;
    try {
      var r = await fetch('/api/pay/' + CFG.token + '/order', {method:'POST'});
      order = await r.json();
      if (!r.ok || !order.orderId) throw new Error(order.error || 'Could not start the payment.');
    } catch (e) { say(e.message || String(e), 'err'); reset(); return; }

    var rzp = new Razorpay({
      key: order.keyId,
      order_id: order.orderId,
      amount: order.amount,
      currency: 'INR',
      name: CFG.name,
      description: CFG.description,
      prefill: CFG.prefill,
      // Dismissing the modal is not a failure — put the button back so they can
      // try again, rather than leaving a dead page.
      modal: { ondismiss: function(){ reset(); say(''); } },
      handler: async function(resp){
        btn.textContent = 'Confirming…';
        try {
          await fetch('/api/pay/' + CFG.token + '/verify', {
            method:'POST', headers:{'content-type':'application/json'},
            body: JSON.stringify(resp),
          });
        } catch (e) { /* the webhook is the record; this call is only for the UI */ }
        // Reload so the page re-renders from the server. If the webhook has
        // landed the banner says Paid; if not, this message is the receipt.
        btn.textContent = 'Paid ✓';
        say('Payment received. Thank you!', 'ok');
        setTimeout(function(){ location.reload(); }, 2500);
      },
    });
    rzp.on('payment.failed', function(e){
      say((e && e.error && e.error.description) || 'Payment failed. Please try again.', 'err');
      reset();
    });
    rzp.open();
    btn.textContent = was;
  };
})();`;
}

// ── POST /api/pay/:token/order ───────────────────────────────────────────────
export async function createPayOrder(env, token) {
  const loaded = await loadByToken(env, token);
  if (!loaded) return bad("invoice not found", 404);

  const { inv, items } = loaded;
  const t = computeTotals(inv, items);
  const due = balanceOf(inv, t.total).balance;
  const can = payability(env, inv, due);
  if (!can.ok) {
    // 409, not 400: nothing about the request is malformed — the invoice is
    // simply not in a payable state (already settled, wrong currency, disabled).
    return json({ error: can.why === "paid" ? "This invoice is already paid." : can.why }, 409);
  }

  // The balance, not the total: a part already collected by hand is not
  // charged again. The reuse check below compares against it too, so recording
  // a part-payment after sharing replaces the order for the old figure.
  const amountPaise = paise(due);

  // Reuse the order while it is still for the right amount. A client refreshing
  // the page would otherwise leave a trail of orphan Razorpay orders, and an
  // invoice edited after sharing would keep charging the old total.
  if (inv.rzp_order_id && Number(inv.rzp_amount) === amountPaise) {
    return json({
      orderId: inv.rzp_order_id, amount: amountPaise, keyId: publicKeyId(env),
    });
  }

  const rzp = await createOrder(env, {
    amountPaise,
    // Razorpay caps receipt at 40 chars; the invoice number is what makes the
    // payment recognisable in their dashboard.
    receipt: String(inv.number || inv.id).slice(0, 40),
    notes: { invoice_id: inv.id, invoice_number: inv.number || "", source: "invoicer" },
  });

  if (!rzp.ok) {
    if (rzp.status === 401) {
      // A 401 is a configuration problem and retrying cannot fix it. Log the
      // distinction — Razorpay's description separates "wrong keys" from
      // "expired key" — but never log the key itself.
      console.error("razorpay auth rejected (401):", rzp.error || "no description",
        "— key id ends", String(env.RAZORPAY_KEY_ID || "").slice(-4) || "unset");
      return json({ error: "Online payment is unavailable right now." }, 503);
    }
    console.error("razorpay order failed", rzp.status, rzp.error || "");
    return json({ error: "Could not start the payment. Please try again." }, 502);
  }

  await env.DB.prepare(
    "UPDATE invoices SET rzp_order_id=?, rzp_amount=?, updated_at=? WHERE id=?"
  ).bind(rzp.order.id, amountPaise, now(), inv.id).run();

  return json({ orderId: rzp.order.id, amount: amountPaise, keyId: publicKeyId(env) });
}

// ── POST /api/pay/:token/verify ──────────────────────────────────────────────
//
// Signature-verified, and deliberately does NOT set PAID. This is delivered by
// the browser that just paid; the webhook is Razorpay's own word and the only
// thing trusted to change the invoice's status.
export async function verifyPayCallback(env, token, body) {
  const loaded = await loadByToken(env, token);
  if (!loaded) return bad("invoice not found", 404);

  const orderId = String(body?.razorpay_order_id || "").slice(0, 100);
  const paymentId = String(body?.razorpay_payment_id || "").slice(0, 100);
  const signature = String(body?.razorpay_signature || "").slice(0, 200);
  if (!orderId || !paymentId || !signature) return bad("missing payment details", 400);

  // The order must be the one WE created for this invoice, or a valid signature
  // from some other order would attach a stranger's payment id to it.
  if (orderId !== loaded.inv.rzp_order_id) {
    console.error("callback for a different order", { invoice: loaded.inv.id, orderId });
    return bad("payment could not be verified", 400);
  }

  const valid = await verifyCallbackSignature(env, { orderId, paymentId, signature });
  if (!valid) {
    console.error("callback signature mismatch", { orderId, paymentId });
    return bad("payment could not be verified", 400);
  }

  // COALESCE so a second callback cannot overwrite the first payment id.
  await env.DB.prepare(
    "UPDATE invoices SET rzp_payment_id=COALESCE(rzp_payment_id,?), updated_at=? WHERE id=?"
  ).bind(paymentId, now(), loaded.inv.id).run();

  return json({ ok: true, status: loaded.inv.status });
}

// ── POST /api/pay/receipt ────────────────────────────────────────────────────
//
// "Download your receipt" on the /pay page. The receipt is raised by the
// order.paid webhook, so the browser that just paid does not know where it
// lives; it holds Razorpay Checkout's {order_id, payment_id, signature} and asks
// here. Read-only: the signature (KEY_SECRET) proves the asker is the payer, the
// order id finds the invoice, and the answer is its link — or "not yet", which
// the page polls for a few seconds. Nothing is written and Razorpay is not
// called; a receipt that never shows up here still arrives by WhatsApp and email.
export async function payLinkReceipt(env, body) {
  if (!paylinkEnabled(env)) return bad("Online payment is not available right now.", 503);
  const orderId = String(body?.razorpay_order_id || "").slice(0, 100);
  const paymentId = String(body?.razorpay_payment_id || "").slice(0, 100);
  const signature = String(body?.razorpay_signature || "").slice(0, 200);
  if (!orderId || !paymentId || !signature) return bad("missing payment details", 400);
  if (!(await verifyCallbackSignature(env, { orderId, paymentId, signature }))) {
    return bad("payment could not be verified", 400);
  }
  const inv = await env.DB.prepare(
    "SELECT number, share_token FROM invoices WHERE source_ref=? AND source=?"
  ).bind(orderId, PAYLINK_SOURCE).first();
  if (!inv?.share_token) return json({ ok: true, ready: false });
  const link = shareUrl(env, inv.share_token);
  return json({ ok: true, ready: true, number: inv.number, link, pdf: `${link}.pdf` });
}

// ── POST /api/webhook/razorpay ───────────────────────────────────────────────
//
// Called with the raw Request, before any body parsing: the HMAC covers the exact
// bytes sent, so JSON.stringify(JSON.parse(raw)) would not verify.
export async function razorpayWebhook(request, env, ctx) {
  const raw = await request.text();
  const signature = request.headers.get("x-razorpay-signature") || "";

  if (!env.RAZORPAY_WEBHOOK_SECRET) {
    console.error("webhook received but RAZORPAY_WEBHOOK_SECRET is unset");
    return bad("not configured", 503);
  }
  if (!await verifyWebhookSignature(env, raw, signature)) {
    console.error("webhook signature mismatch");
    return bad("invalid signature", 400);
  }

  let evt;
  try { evt = JSON.parse(raw); } catch { return bad("bad payload", 400); }

  const eventId = request.headers.get("x-razorpay-event-id") || "";
  const eventType = evt?.event || "";

  // Idempotency. Delivery is at-least-once and unordered, so the same event can
  // arrive twice; the PK makes the second insert a no-op and meta.changes tells
  // us whether this delivery was the first. Without it a redelivery would email
  // the client a second receipt.
  if (eventId) {
    const ins = await env.DB.prepare(
      "INSERT OR IGNORE INTO webhook_events (event_id,event_type,received_at) VALUES (?,?,?)"
    ).bind(eventId, eventType, now()).run();
    if (ins.meta?.changes === 0) return json({ ok: true, duplicate: true });
  }

  try {
    if (eventType === "order.paid") {
      await handleOrderPaid(env, ctx, evt, eventId);
    } else if (eventType === "qr_code.credited") {
      await handleQrCredited(env, ctx, evt, eventId);
    } else if (eventType === "payment.failed") {
      const p = evt?.payload?.payment?.entity || {};
      console.warn("payment failed", p.order_id, p.error_description || "");
    }
  } catch (e) {
    // The event was recorded above, before the work. Leaving that row behind
    // when the work fails turns Razorpay's retry into a "duplicate" that is
    // acknowledged and skipped - the payment would never be applied, and for
    // an ordinary invoice nothing else comes back for it. Forget the event so
    // the retry is handled as the first delivery it effectively is. Safe to
    // repeat: both handlers check the invoice's own state before acting. What
    // it recovers is a failure BEFORE the payment was recorded; nothing after
    // that point is allowed to throw (see noteEventInvoice).
    if (eventId) {
      await env.DB.prepare("DELETE FROM webhook_events WHERE event_id=?").bind(eventId).run()
        .catch((e2) => console.error("could not release webhook event", eventId, String(e2?.message || e2)));
    }
    console.error("webhook handler failed, event released for retry", eventType, eventId, String(e?.message || e));
    throw e;
  }

  // Razorpay times out at ~5s, so return immediately; the emails go out in the
  // background via ctx.waitUntil.
  return json({ ok: true });
}

/* Which invoice an event touched - bookkeeping for whoever reads the table
   later, nothing more. It must never be able to fail a delivery: in the paths
   below it runs AFTER the payment is recorded and BEFORE the receipts are
   scheduled, so a throw here would release the event, and the retry would find
   the invoice already paid and send nobody anything. */
async function noteEventInvoice(env, eventId, invoiceId) {
  if (!eventId) return;
  try {
    await env.DB.prepare("UPDATE webhook_events SET invoice_id=? WHERE event_id=?").bind(invoiceId, eventId).run();
  } catch (e) {
    console.error("could not note the invoice on a webhook event", eventId, String(e?.message || e));
  }
}

async function handleOrderPaid(env, ctx, evt, eventId) {
  const rzpOrder = evt?.payload?.order?.entity || {};
  const payment = evt?.payload?.payment?.entity || {};
  const rzpOrderId = rzpOrder.id || payment.order_id;
  if (!rzpOrderId) return;

  let inv = await env.DB.prepare(
    `SELECT i.*, u.email AS owner_email, b.biz_name
       FROM invoices i JOIN users u ON u.id = i.user_id
       ${BIZ_JOIN}
      WHERE i.rzp_order_id = ?`
  ).bind(rzpOrderId).first();

  if (!inv && isPayLinkOrder(rzpOrder)) {
    // A pay-me form payment. No invoice existed until this moment, by design:
    // the row is created here, PAID, from the order's notes and Razorpay's own
    // amount - see src/paylink.js. Then it gets the same receipts as any other.
    const made = await invoiceFromPaidOrder(env, rzpOrder, payment);
    if (!made?.inv) return;
    inv = made.inv;
    await noteEventInvoice(env, eventId, inv.id);
    // Only an invoice THIS event raised is notified. An existing one means a
    // second event id, or the owner's reconcile, got there first and has already
    // sent the receipts; sending again would be the double-receipt bug.
    if (!made.created) { console.log("order.paid for a pay-link invoice already raised", inv.id); return; }
    const send = notifyPaid(env, inv, payment, { what: rzpOrder.notes?.what });
    if (ctx?.waitUntil) ctx.waitUntil(send); else await send;
    return;
  }

  // An order of ours that the invoice no longer points at. createPayOrder
  // replaces rzp_order_id when the balance changes (an edit, a part-payment
  // recorded by hand), but Razorpay orders cannot be cancelled: a Checkout
  // already open on the old one still takes the money. That payment used to
  // fall into "not ours" below - charged, logged at info, and the invoice left
  // UNPAID with nobody told. The order's own notes (written by createPayOrder,
  // delivered under Razorpay's signature) say which invoice it was for.
  if (!inv) {
    const n = rzpOrder.notes || {};
    if (n.source === "invoicer" && typeof n.invoice_id === "string" && n.invoice_id) {
      inv = await env.DB.prepare(
        `SELECT i.*, u.email AS owner_email, b.biz_name
           FROM invoices i JOIN users u ON u.id = i.user_id
           ${BIZ_JOIN}
          WHERE i.id = ?`
      ).bind(n.invoice_id.slice(0, 64)).first();
    }
  }

  if (!inv) {
    // Expected, not an error: this account's webhook also receives order.paid
    // for the SHOP's orders, which are none of Invoicer's business. Logged at
    // info and answered 200 so Razorpay stops retrying an event that is not ours.
    console.log("order.paid for an order Invoicer does not own", rzpOrderId);
    return;
  }

  // Already settled — a second event id for the same order (or a manual status
  // change that beat the webhook) must not re-send the receipt.
  if (String(inv.status || "").toUpperCase() === "PAID") {
    // The same payment reported again (a second event id for this order) is
    // expected and silent. A DIFFERENT payment is money taken twice — card after
    // a UPI settlement, or after the owner marked it paid by hand — and is
    // reported, the same as UPI-after-card is.
    if (payment.id && payment.id !== inv.rzp_payment_id) {
      await alertUnexpectedPayment(env, ctx, inv, payment, "card/Checkout");
    } else {
      console.log("order.paid for an invoice already marked paid", inv.id);
    }
    return;
  }

  // Cancelled after the pay link went out, and paid anyway from a Checkout
  // that was already open. The money is real but the invoice is not: flipping
  // VOID to PAID would bring a cancelled document back to life and send the
  // customer a receipt for it. Left as it is and reported, exactly as the UPI
  // path does (handleQrCredited).
  if (String(inv.status || "").toUpperCase() === "VOID") {
    await alertUnexpectedPayment(env, ctx, inv, payment, "card/Checkout");
    return;
  }

  const paidAt = Number(payment.created_at) ? Number(payment.created_at) * 1000 : now();

  // Guarded on the row's state NOW, not the copy read above: order.paid and
  // qr_code.credited for one invoice can arrive together, and only the event
  // that actually flips the row sends the receipts.
  //
  // rzp_amount becomes what Razorpay says was captured. Normally that is the
  // figure already there; for a superseded order (above) it is not, and the
  // receipts and the PDF read this column.
  const got = Number(payment.amount) || Number(rzpOrder.amount_paid) || 0;
  const upd = await env.DB.prepare(
    `UPDATE invoices SET status='PAID', paid_at=?, rzp_payment_id=COALESCE(rzp_payment_id,?),
            rzp_amount=COALESCE(?, rzp_amount), paid_via=COALESCE(paid_via,'checkout'), updated_at=?
      WHERE id=? AND status NOT IN ('PAID','VOID')`
  ).bind(paidAt, payment.id || null, got || null, now(), inv.id).run();
  if (upd.meta && upd.meta.changes === 0) {
    console.log("order.paid lost the race to another event", inv.id);
    return;
  }

  await noteEventInvoice(env, eventId, inv.id);

  // Paid by card/Checkout: close the invoice's UPI QR, if one was minted, so the
  // customer cannot pay the same invoice a second time from the UPI button.
  if (inv.rzp_qr_id) {
    const closing = closeUpiQr(env, inv.rzp_qr_id).catch(() => null);
    if (ctx?.waitUntil) ctx.waitUntil(closing);
  }

  await alertIfAmountDiffers(env, ctx, inv, payment, got, "card/Checkout");

  // Emails are best-effort and must not hold up the response. The invoice is
  // already PAID in the database at this point — that is the record; a bounced
  // email is a nuisance, a webhook timeout is a retry storm.
  const send = notifyPaid(env, { ...inv, rzp_amount: got || inv.rzp_amount }, payment);
  if (ctx?.waitUntil) ctx.waitUntil(send); else await send;
}

/* The payment was for a different figure than the invoice asks for today.

   An order (or a UPI QR) is created for the balance at that moment and stays
   payable at Razorpay. If the invoice is edited, or a part-payment is recorded
   by hand, while the customer still has that Checkout or QR open, the old
   amount is what gets paid. The money is real, so the invoice is still marked
   PAID with the amount actually received - but it used to happen without a
   word, leaving an invoice "paid in full" that was short or over. The owner is
   told the difference so it can be collected or refunded.

   Except when it is short by 1% or less: Razorpay takes a 1% discount off at
   checkout, so that is a payment in full and nothing is owed.

   Runs after the payment is recorded, so it must never throw (see
   noteEventInvoice): a failure here is logged and the receipts still go. */
const CHECKOUT_DISCOUNT = 0.01;
async function alertIfAmountDiffers(env, ctx, inv, payment, gotPaise, how) {
  try {
    if (!gotPaise) return;
    const { results } = await env.DB.prepare(
      "SELECT description,qty,rate,pos FROM line_items WHERE invoice_id=? ORDER BY pos"
    ).bind(inv.id).all();
    // No rows, nothing to compare against (a pay-link invoice mid-creation).
    if (!results || !results.length) return;
    const owedPaise = paise(balanceOf(inv, computeTotals(inv, results).total).balance);
    if (owedPaise === gotPaise) return;
    // Rounded up, so the discount's own rounding never tips a payment over.
    if (gotPaise < owedPaise && owedPaise - gotPaise <= Math.ceil(owedPaise * CHECKOUT_DISCOUNT)) return;
    const rs = (p) => `₹${(p / 100).toFixed(2)}`;
    const diff = Math.abs(owedPaise - gotPaise);
    console.error(`${how} payment differs from the balance`, inv.number, gotPaise, owedPaise);
    if (!inv.owner_email) return;
    const job = sendEmail(env, {
      to: inv.owner_email, fromName: "Invoicer",
      subject: gotPaise < owedPaise ? `Short payment on ${inv.number} — ${rs(diff)} still owed`
                                    : `Overpayment on ${inv.number} — ${rs(diff)} extra`,
      text: `Invoice ${inv.number} was paid by ${how}, but for ${rs(gotPaise)} (${payment?.id || "?"}) while its balance was ${rs(owedPaise)}. ` +
        `This happens when an invoice changes while the customer already has the payment screen open. ` +
        `It has been marked PAID with the amount actually received. ` +
        (gotPaise < owedPaise ? `Collect the remaining ${rs(diff)} separately.` : `Refund the extra ${rs(diff)} from the Razorpay dashboard if it is not owed.`),
    }).catch(() => null);
    if (ctx?.waitUntil) ctx.waitUntil(job); else await job;
  } catch (e) {
    console.error("could not compare the payment with the balance", inv.id, String(e?.message || e));
  }
}

// Money arrived for an invoice that cannot take it — already paid another way,
// or cancelled. Never applied; the owner is told, with both payment ids, so one
// can be refunded from the Razorpay dashboard. Shared by both webhook paths so
// neither order of events (card then UPI, UPI then card) goes unreported.
async function alertUnexpectedPayment(env, ctx, inv, payment, how) {
  const got = Number(payment?.amount) || 0;
  const cancelled = String(inv.status || "").toUpperCase() === "VOID";
  console.error(`${how} payment on an invoice that is ${cancelled ? "cancelled" : "already paid"}`, inv.number, payment?.id);
  if (!inv.owner_email) return;
  const job = sendEmail(env, {
    to: inv.owner_email, fromName: "Invoicer",
    subject: cancelled ? `Payment on cancelled invoice ${inv.number} — refund it`
                       : `Paid twice: ${inv.number} — refund one payment`,
    text: (cancelled
      ? `Invoice ${inv.number} is cancelled, but a ${how} payment of ₹${(got / 100).toFixed(2)} (${payment?.id || "?"}) arrived for it.`
      : `Invoice ${inv.number} was already paid (${inv.rzp_payment_id || "marked paid by hand"}), and a ${how} payment of ` +
        `₹${(got / 100).toFixed(2)} (${payment?.id || "?"}) has now arrived as well.`) +
      ` It has not been applied. Refund it from the Razorpay dashboard if it is a duplicate.`,
  }).catch(() => null);
  if (ctx?.waitUntil) ctx.waitUntil(job); else await job;
}

// ── qr_code.credited: a Pay-by-UPI payment ──────────────────────────────────
//
// The QR is single-use and fixed to the invoice's amount, so a credit is the
// invoice being paid. Found by rzp_qr_id, never by anything in the payload the
// payer could influence. A credit on an invoice ALREADY paid (the customer paid
// by card and then by UPI before the QR closed) is real money received twice:
// the invoice is left as it is and the owner is told to refund one.
async function handleQrCredited(env, ctx, evt, eventId) {
  const qr = evt?.payload?.qr_code?.entity || {};
  const payment = evt?.payload?.payment?.entity || {};
  if (!qr.id) return;
  const inv = await env.DB.prepare(
    `SELECT i.*, u.email AS owner_email, b.biz_name
       FROM invoices i JOIN users u ON u.id = i.user_id
       ${BIZ_JOIN}
      WHERE i.rzp_qr_id = ?`
  ).bind(qr.id).first();
  if (!inv) { console.log("qr_code.credited for a QR Invoicer does not own", qr.id); return; }

  await noteEventInvoice(env, eventId, inv.id);

  const got = Number(payment.amount) || 0;
  // The same payment reported again under another event id: already applied.
  if (payment.id && payment.id === inv.rzp_payment_id) {
    console.log("qr_code.credited for a payment already applied", inv.number, payment.id);
    return;
  }
  const st = String(inv.status || "").toUpperCase();
  if (st === "PAID" || st === "VOID") { await alertUnexpectedPayment(env, ctx, inv, payment, "UPI"); return; }
  // Fixed-amount QR: anything else is not this invoice's payment. Recorded in
  // the log, not applied.
  if (inv.rzp_qr_amount && got && got !== Number(inv.rzp_qr_amount)) {
    console.error("UPI QR credited with an unexpected amount", inv.number, got, inv.rzp_qr_amount);
    return;
  }

  const paidAt = Number(payment.created_at) ? Number(payment.created_at) * 1000 : now();
  const upd = await env.DB.prepare(
    `UPDATE invoices SET status='PAID', paid_at=?, rzp_payment_id=COALESCE(rzp_payment_id,?),
            rzp_amount=COALESCE(?, rzp_amount), paid_via='upi_qr', updated_at=?
      WHERE id=? AND status NOT IN ('PAID','VOID')`
  ).bind(paidAt, payment.id || null, got || null, now(), inv.id).run();
  if (!upd.meta?.changes) return;            // another event got there first
  await alertIfAmountDiffers(env, ctx, inv, payment, got, "UPI");
  const send = notifyPaid(env, { ...inv, status: "PAID", rzp_amount: got || inv.rzp_amount }, payment);
  if (ctx?.waitUntil) ctx.waitUntil(send); else await send;
}

// What the Pay-by-UPI page opens: a Razorpay single-use QR for this exact
// amount when the account allows it (auto-confirmed by the webhook), else the
// business's own UPI ID with the amount and invoice number filled in (settled
// by hand — no webhook can see a direct UPI transfer). Reuses a live QR for the
// same amount, so re-opening the page, or a link-preview fetch, mints nothing.
const QR_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;
const QR_MIN_LEFT_MS = 15 * 60 * 1000;
const QR_ASSUMED_MS = 2 * 60 * 60 * 1000;

// Close the QR being replaced, and wait for it. It was fired and forgotten:
// nothing kept the request alive once the response had gone, and a refusal
// was never seen, so the old QR could stay payable for the old amount.
// Never throws; a QR that could not be closed is logged.
async function closeOldQr(env, qrId) {
  if (!qrId) return;
  const r = await closeUpiQr(env, qrId).catch(() => null);
  if (!r?.ok) console.warn("could not close the replaced UPI QR", qrId, r?.status || "no answer");
}

export async function upiTarget(env, inv, totalPaise) {
  const useQr = String(env.UPI_QR_ENABLED ?? "true").toLowerCase() !== "false" && paymentsConfigured(env);
  if (useQr) {
    if (inv.rzp_qr_upi && Number(inv.rzp_qr_amount) === totalPaise &&
        Number(inv.rzp_qr_close_by) > now() + QR_MIN_LEFT_MS) {
      return { mode: "razorpay", uri: inv.rzp_qr_upi };
    }
    const closeBy = now() + QR_LIFETIME_MS;
    const made = await createUpiQr(env, {
      amountPaise: totalPaise, name: inv.biz_name || "Invoice",
      description: `Invoice ${inv.number || ""}`.trim(), closeBy,
      notes: { invoicer_invoice: inv.id, number: String(inv.number || "") },
    });
    const uri = made.ok ? String(made.qr.image_content || "") : "";
    // Razorpay's close_by is the truth: it may shorten what was asked for (a
    // single-use QR's lifetime is capped). Without it in the response, assume
    // the shortest plausible life, so a dead QR is never handed out as live.
    const closeByReal = made.ok && Number(made.qr.close_by) > 0
      ? Math.min(closeBy, Number(made.qr.close_by) * 1000)
      : now() + QR_ASSUMED_MS;
    if (made.ok && /^upi:\/\/pay\?/i.test(uri)) {
      // An older QR for a different amount is closed so only one can be paid.
      await closeOldQr(env, inv.rzp_qr_id);
      // The image belongs to the QR as much as the upi string does. Leaving
      // the old one let the invoice page (shareQr) keep showing a QR that was
      // closed a line ago, under this one's amount and expiry.
      const image = String(made.qr.image_url || "");
      await env.DB.prepare(
        `UPDATE invoices SET rzp_qr_id=?, rzp_qr_image=?, rzp_qr_upi=?, rzp_qr_amount=?, rzp_qr_close_by=?, updated_at=? WHERE id=?`
      ).bind(made.qr.id, /^https:\/\//i.test(image) ? image : null, uri, totalPaise, closeByReal, now(), inv.id).run();
      return { mode: "razorpay", uri };
    }
    if (made.ok) {
      // Created, but no upi:// string where expected. Close it at once: a QR
      // nobody can be shown is still a live, payable object at Razorpay, and
      // every page open would otherwise leave another one behind. The field
      // NAMES are logged (never values) so the right one can be read next time.
      await closeUpiQr(env, made.qr.id).catch(() => null);
      console.warn("razorpay UPI QR has no upi string; closed it", made.qr.id, "fields:", Object.keys(made.qr || {}).join(","));
    } else {
      console.warn("razorpay UPI QR unavailable, falling back to the business UPI ID", made.status, made.error || "");
    }
  }
  const direct = upiAmountUri(inv.upi_vpa, inv.biz_name, totalPaise, inv.number);
  if (direct) return { mode: "direct", uri: direct };
  return { mode: null, uri: "" };
}

// ── POST /api/pay/:token/qr — the UPI QR on the invoice page ─────────────────
//
// A Razorpay single-use QR fixed to the invoice's exact amount, shown as
// Razorpay's own image. Any UPI app pays it, and qr_code.credited (above) marks
// the invoice PAID and sends the receipts — the same path a /u QR used.
//
// Minted only when the customer asks for it (a button, not page load), so a
// link preview or a crawler never creates one, and reused while it is for the
// same amount with more than SHARE_QR_MIN_LEFT_MS to go, so re-opening the page
// shows the same QR. A changed total closes the old QR before minting the next:
// only one can ever be paid. Token-gated like the page; POSTs to /api/pay/* sit
// behind the zone rate limit. Returns { ok, image, amount, closeBy } or
// { ok:false, error }.
const SHARE_QR_LIFETIME_MS = 2 * 60 * 60 * 1000;   // Razorpay caps single-use QRs anyway
const SHARE_QR_MIN_LEFT_MS = 15 * 60 * 1000;

export async function shareQr(env, token) {
  const loaded = await loadByToken(env, token);
  if (!loaded) return bad("not found", 404);
  const { inv, items } = loaded;
  const total = balanceOf(inv, computeTotals(inv, items).total).balance;   // what is still owed
  const can = payability(env, inv, total);
  if (!can.ok) return bad(can.why === "paid" ? "This invoice is already paid." : can.why === "void" ? "This invoice has been cancelled." : can.why, 409);
  const totalPaise = paise(total);

  if (inv.rzp_qr_image && Number(inv.rzp_qr_amount) === totalPaise &&
      Number(inv.rzp_qr_close_by) > now() + SHARE_QR_MIN_LEFT_MS) {
    return json({ ok: true, image: inv.rzp_qr_image, amount: totalPaise, closeBy: Number(inv.rzp_qr_close_by) });
  }

  const closeBy = now() + SHARE_QR_LIFETIME_MS;
  const made = await createUpiQr(env, {
    amountPaise: totalPaise, name: inv.biz_name || "Invoice",
    description: `Invoice ${inv.number || ""}`.trim(), closeBy,
    notes: { invoicer_invoice: inv.id, number: String(inv.number || "") },
  });
  if (!made.ok) {
    console.warn("share-page UPI QR refused by Razorpay", made.status, made.error || "");
    return bad("UPI QR is not available right now. Use the Pay button instead.", 502);
  }
  const image = String(made.qr.image_url || "");
  if (!/^https:\/\//i.test(image)) {
    // A live, payable QR nobody can be shown: close it at once. Field NAMES
    // only are logged, so the right one can be read next time.
    await closeUpiQr(env, made.qr.id).catch(() => null);
    console.warn("razorpay UPI QR has no image_url; closed it", made.qr.id, Object.keys(made.qr || {}).join(","));
    return bad("UPI QR is not available right now. Use the Pay button instead.", 502);
  }
  const closeByReal = Number(made.qr.close_by) > 0 ? Math.min(closeBy, Number(made.qr.close_by) * 1000) : closeBy;
  await closeOldQr(env, inv.rzp_qr_id);
  await env.DB.prepare(
    `UPDATE invoices SET rzp_qr_id=?, rzp_qr_image=?, rzp_qr_upi=?, rzp_qr_amount=?, rzp_qr_close_by=?, updated_at=? WHERE id=?`
  ).bind(made.qr.id, image, String(made.qr.image_content || "") || null, totalPaise, closeByReal, now(), inv.id).run();
  return json({ ok: true, image, amount: totalPaise, closeBy: closeByReal });
}

// ── GET /api/pay/:token/status — has the invoice been paid yet? ──────────────
// Polled by the page while the QR is on screen, so it can say "Paid" the moment
// the webhook lands. Token-gated, and only the status leaves.
export async function shareStatus(env, token) {
  const loaded = await loadByToken(env, token);
  if (!loaded) return bad("not found", 404);
  return json({ status: String(loaded.inv.status || "UNPAID").toUpperCase() });
}

// ── GET /u/:token — Pay by UPI ──────────────────────────────────────────────
export async function upiPage(env, token, request) {
  const loaded = await loadByToken(env, token);
  if (!loaded) return notFoundPage();
  const { inv, items } = loaded;
  const total = balanceOf(inv, computeTotals(inv, items).total).balance;   // what is still owed
  const totalPaise = paise(total);
  const bizName = (inv.biz_name || "Invoicer").trim();
  const st = String(inv.status || "").toUpperCase();
  const amountLabel = `₹${Number(total).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  let main;
  let target = { mode: null, uri: "" };
  if (st === "PAID") {
    main = `<div class="banner paid">Invoice ${esc(inv.number || "")} is paid${inv.paid_at ? ` (${fmtDate(inv.paid_at)})` : ""}. Thank you.</div>`;
  } else if (st === "VOID") {
    main = `<div class="banner void">This invoice has been cancelled. No payment is due.</div>`;
  } else if ((inv.currency || PAYABLE_CURRENCY) !== PAYABLE_CURRENCY || totalPaise < 100) {
    main = `<p class="note">UPI payment is not available for this invoice.</p>`;
  } else {
    target = await upiTarget(env, inv, totalPaise);
    if (!target.uri) {
      main = `<p class="note">UPI payment is not set up for ${esc(bizName)}. <a href="${esc(shareUrl(env, token))}">Pay online instead</a>.</p>`;
    } else {
      const apps = upiAppLinks(target.uri);
      const png = qrPngBase64(qrMatrix(target.uri), 6);
      const manual = target.mode === "direct"
        ? `<p class="note">After paying, the invoice is marked paid once ${esc(bizName)} confirms the transfer.</p>` : "";
      main = `
      <div class="amt">${esc(amountLabel)}</div>
      <div class="sub">Invoice ${esc(inv.number || "")} · ${esc(bizName)}</div>
      <a class="pay" id="open" href="${esc(target.uri)}">Pay with a UPI app</a>
      ${apps ? `<div class="apps">
        <a href="${esc(apps.gpay)}">Google Pay</a><a href="${esc(apps.phonepe)}">PhonePe</a><a href="${esc(apps.paytm)}">Paytm</a>
      </div>` : ""}
      ${png ? `<div class="qr"><img alt="UPI QR code for ${esc(amountLabel)}" src="data:image/png;base64,${png}" width="220" height="220">
        <div class="note">Or scan this with any UPI app.</div></div>` : ""}
      ${manual}
      <p class="note"><a href="${esc(shareUrl(env, token))}">View the invoice, or pay by card</a></p>`;
    }
  }

  // Android: open the app chooser straight away. Everywhere else (iOS has no
  // chooser, desktop has no UPI) the page waits for a tap.
  const ua = String(request?.headers?.get("user-agent") || "");
  const auto = target.uri && /Android/i.test(ua)
    ? `<script>setTimeout(function(){ location.href = ${jsonForScript(target.uri)}; }, 300);</script>` : "";

  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive">
<title>Pay by UPI — ${esc(bizName)}</title>
<meta property="og:title" content="Pay ${esc(bizName)} by UPI">
<meta property="og:description" content="Invoice ${esc(inv.number || "")}">
<style>
  :root { color-scheme: light dark; }
  body { margin:0; background:#f4f4f5; color:#18181b; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; }
  .sheet { max-width:420px; margin:0 auto; padding:28px 16px 48px; text-align:center; }
  .amt { font-size:34px; font-weight:800; margin-top:6px; }
  .sub { color:#52525b; font-size:14px; margin:4px 0 20px; }
  .pay { display:block; padding:15px 20px; font-size:16px; font-weight:700; color:#fff; background:#4f46e5;
         border-radius:11px; text-decoration:none; }
  .apps { display:flex; gap:8px; margin-top:10px; }
  .apps a { flex:1; padding:11px 6px; border:1px solid #d4d4d8; border-radius:10px; color:#18181b;
            text-decoration:none; font-size:13px; font-weight:600; background:#fff; }
  .qr { margin-top:22px; } .qr img { background:#fff; border-radius:10px; padding:8px; }
  .note { color:#71717a; font-size:13px; line-height:1.55; margin-top:14px; }
  .note a { color:#4f46e5; font-weight:600; }
  .banner { padding:14px 16px; border-radius:11px; font-weight:700; }
  .banner.paid { background:#dcfce7; color:#166534; } .banner.void { background:#fee2e2; color:#991b1b; }
  @media (prefers-color-scheme: dark) {
    body { background:#18181b; color:#fafafa; } .sub, .note { color:#a1a1aa; }
    .apps a { background:#27272a; color:#fafafa; border-color:#3f3f46; } .note a { color:#a5b4fc; }
  }
</style>
</head><body><div class="sheet">${main}</div>${auto}</body></html>`;
  return new Response(html, { status: 200, headers: {
    "content-type": "text/html; charset=utf-8",
    "x-robots-tag": "noindex, nofollow, noarchive",
    "cache-control": "no-store",
  } });
}

async function notifyPaid(env, inv, payment, { what = "" } = {}) {
  const bizName = (inv.biz_name || "Invoicer").trim();
  const cur = inv.currency || PAYABLE_CURRENCY;
  // The invoice's own figure first. `payment` may be empty — reconcile could not
  // find a captured payment, or the webhook shape lacked it — and a receipt that
  // reads "₹0.00" is worse than no receipt.
  const paise = Number(inv.rzp_amount) || Number(payment?.amount) || Math.round(Number(inv.total || 0) * 100);
  const amount = `${cur} ${(paise / 100).toFixed(2)}`;
  const num = inv.number || inv.id;
  const payId = payment?.id || inv.rzp_payment_id || "";
  const ref = payId ? ` Payment reference ${payId}.` : "";

  const tasks = [];

  if (inv.client_email) {
    tasks.push(sendEmail(env, {
      to: inv.client_email,
      bcc: inv.owner_email,
      fromName: `${bizName} Billing`,
      subject: `Payment received — invoice ${num}`,
      text: `Thank you. We've received ${amount} for invoice ${num}.${ref}`,
      html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#166534;margin:0 0 12px">Payment received</h2>
        <p>Thank you — we've received <b>${esc(amount)}</b> for invoice <b>${esc(num)}</b>.</p>
        ${payment.id ? `<p style="color:#6b7280;font-size:12px">Payment reference ${esc(payment.id)}</p>` : ""}
        <p style="color:#6b7280;font-size:12px">${esc(bizName)}</p></div>`,
    }));
  }

  if (inv.owner_email) {
    // Everything the owner needs to act on it, in the mail itself: who, how to
    // reach them, what for, where to send it, how much, which payment. Until
    // 2026-09-26 this said only "<name> paid <amount>", and the owner had to open
    // the dashboard — or, for a /pay payment, the Razorpay order notes — to learn
    // what had actually been bought and for whom.
    const base = baseUrl(env.APP_BASE_URL);
    const link = inv.share_token ? `${base}/i/${inv.share_token}` : "";
    const rows = [
      ["Customer", inv.client_name || "—"],
      ["Mobile", inv.client_phone ? prettyE164(inv.client_phone) : "—"],
      ["Email", inv.client_email || "—"],
      ["Paid for", what || "—"],
      ["Deliver to", inv.client_addr || "—"],
      ["Amount", amount],
      ["Receipt", num],
      ["Payment ref", payId || "—"],
    ];
    tasks.push(sendEmail(env, {
      to: inv.owner_email,
      fromName: "Invoicer",
      subject: `${inv.source === "paylink" ? "Payment received" : `Invoice ${num} paid`} — ${amount} from ${inv.client_name || "a client"}`,
      text: rows.map(([k, v]) => `${k}: ${v}`).join("\n") + (link ? `\n\nReceipt: ${link}` : ""),
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px">
        <h2 style="color:#166534;margin:0 0 12px">${esc(inv.source === "paylink" ? "Payment received" : `Invoice ${num} paid`)}</h2>
        <table style="border-collapse:collapse;font-size:14px">` +
        rows.map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#6b7280;white-space:nowrap">${esc(k)}</td><td style="padding:4px 0">${esc(String(v))}</td></tr>`).join("") +
        `</table>${link ? `<p style="margin-top:14px"><a href="${esc(link)}">Open the receipt</a></p>` : ""}</div>`,
    }));
  }

  // WhatsApp, with the receipt PDF attached, when the customer gave a mobile.
  // The same approved template the shop path uses: a pay-link payment IS an
  // order for something to be made and sent — the form asks what and where —
  // so "your order INV-AC-2026-5732 has been confirmed, shipping news will follow"
  // is the right message, and no second template is needed.
  let whatsapp = "skipped";
  if (inv.client_phone && !inv.wa_message_id) {
    tasks.push(sendPaidConfirmation(env, { id: inv.id, inv, label: inv.number || inv.id, what: what || undefined })
      .then((r) => { whatsapp = r; return { ok: r !== "failed", error: r }; }));
  }

  const results = await Promise.allSettled(tasks);
  results.forEach((r) => {
    if (r.status === "rejected" || r.value?.ok === false) {
      console.error("paid notification failed", inv.id, r.reason || r.value?.error);
    }
  });
  return { whatsapp };
}

// ── Reconciliation: pay-link payments whose webhook never arrived ────────────
//
// "Did Razorpay take money I have no invoice for?" A /pay invoice is created
// from the order.paid WEBHOOK — so a delivery that never arrives means a
// customer who paid, saw "payment received", and got no receipt, no email, no
// WhatsApp, and no row here. That happened from 23 to 26 Sep 2026: Cloudflare's
// Bot Fight Mode challenged every request from Razorpay-Webhook/v1, so the
// Worker never saw them. This asks Razorpay for its recent orders and, for every
// PAID pay-link order without an invoice, does exactly what the webhook would
// have done — invoiceFromPaidOrder, then notifyPaid.
//
// Idempotent for the same reason the webhook is: source_ref (the Razorpay order
// id) is UNIQUE, and the pre-check skips anything already invoiced. Run only by
// the half-hourly cron (sweepPayLinks): no button, nothing for anyone to
// remember. Returns { ok, checked, known, created } or { ok: false, error }.
export async function reconcilePayLinkOrders(env) {
  const listed = await listOrders(env, { count: 50 });
  if (!listed.ok) return { ok: false, error: `Razorpay refused: ${listed.error || listed.status}` };

  let checked = 0, known = 0;
  const created = [];
  for (const order of listed.orders) {
    if (!isPayLinkOrder(order) || order.status !== "paid") continue;
    checked++;
    const existing = await env.DB.prepare("SELECT id FROM invoices WHERE source_ref=?").bind(order.id).first();
    if (existing) { known++; continue; }

    const pays = await orderPayments(env, order.id);
    const payment = (pays.ok ? pays.payments : []).find((p) => p.status === "captured") || {};
    const made = await invoiceFromPaidOrder(env, order, payment);
    if (!made?.inv) continue;
    // A webhook won the race between our pre-check and the insert: it has sent
    // the receipts, so this run has nothing to send. Counted as known.
    if (!made.created) { known++; continue; }
    const inv = made.inv;
    // Awaited, not waitUntil: the cron's waitUntil must cover the sends too.
    const notes = await notifyPaid(env, inv, payment, { what: order.notes?.what });
    created.push({ number: inv.number, total: inv.total, ref: order.receipt || "",
                   whatsapp: notes.whatsapp, email: inv.client_email ? "sent" : "no address" });
  }
  return { ok: true, checked, known, created };
}

// Cron entry. A Razorpay webhook that never arrives (it happened on 26 Sep 2026,
// for a real payment) otherwise leaves a paid customer with no invoice and
// nobody emailed, silently, until someone notices. Every tick, raise whatever
// the webhook missed. Nothing to do when pay links or Razorpay are off. Never
// throws: the other cron job in the same tick must not be taken down with it.
export async function sweepPayLinks(env) {
  if (!paylinkEnabled(env) || !paymentsConfigured(env)) return { ok: true, skipped: true };
  try {
    const r = await reconcilePayLinkOrders(env);
    if (!r.ok) console.error("paylink sweep: " + r.error);
    else if (r.created.length) console.log("paylink sweep raised missed payments", JSON.stringify(r.created));
    return r;
  } catch (e) {
    console.error("paylink sweep crashed", String(e?.message || e));
    return { ok: false, error: String(e?.message || e) };
  }
}

// ── POST /api/invoices/:id/share (session-gated) ─────────────────────────────
//
// Mints the token on first use rather than at save time, so invoices that are
// never shared never get one — a link that does not exist cannot leak.
export async function shareInvoice(env, user, id, url) {
  const inv = await env.DB.prepare(
    "SELECT id, share_token FROM invoices WHERE id=? AND user_id=?"
  ).bind(id, user.id).first();
  if (!inv) return bad("not found", 404);

  let token = inv.share_token;
  if (!token) {
    token = randToken(16);
    await env.DB.prepare("UPDATE invoices SET share_token=?, updated_at=? WHERE id=?")
      .bind(token, now(), inv.id).run();
  }
  return json({ ok: true, token, url: shareUrl(env, token, url) });
}

// APP_BASE_URL wins whenever it is set, which in practice is always: a shared
// link must carry the canonical public origin no matter which hostname the
// request that minted it arrived on. The request origin is only a fallback for
// a deployment that has not configured one.
//
// The practical consequence is that links copied from `wrangler dev` point at
// production — correct for sharing, surprising while testing locally.
export function shareUrl(env, token, url) {
  const base = baseUrl(env.APP_BASE_URL) || (url ? new URL(url).origin : "");
  return `${base}/i/${token}`;
}
