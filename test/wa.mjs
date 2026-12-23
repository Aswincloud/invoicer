// The WhatsApp send, minus the network.
//
// Two things here can cost real money or real embarrassment, and both are
// pure functions: the number the bill goes to, and the template the message
// uses. A misread digit sends someone's confirmation to a stranger; params in
// the wrong order read as nonsense and go out anyway, because Meta only checks
// the count. So both are pinned without touching Meta.

import { toE164, prettyE164, buildTemplateMessage, confirmedParams, waConfigured,
         templateKindFor, rupeesText, receiptParams, buildReceiptMessage, buildPaidMessage } from "../src/wa.js";

let failed = 0;
const check = (label, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? "   " + detail : ""}`);
  if (!cond) failed++;
};

console.log("— numbers: accepts the shapes people type —");
for (const [raw, want] of [
  ["9876543210",        "919876543210"],
  ["+91 98765 43210",   "919876543210"],
  ["+91-98765-43210",   "919876543210"],
  ["09876543210",       "919876543210"],
  ["919876543210",      "919876543210"],
  ["0091 98765 43210",  "919876543210"],
  ["+44 7700 900123",   "447700900123"],
  ["+1 (415) 555-0123", "14155550123"],
]) check(`${raw.padEnd(20)} -> ${want}`, toE164(raw) === want, toE164(raw));

console.log("\n— numbers: refuses what it cannot be sure of (fails closed) —");
for (const raw of ["", "   ", "12345", "5876543210", "abc", "98765 4321", "+", "1234567890123456",
                   "0441234567", "044 2345 6789"]) {
  check(`${JSON.stringify(raw).padEnd(20)} -> ""`, toE164(raw) === "", JSON.stringify(toE164(raw)));
}
check("null and undefined", toE164(null) === "" && toE164(undefined) === "");
check("pretty print", prettyE164("916380157944") === "+91 63801 57944", prettyE164("916380157944"));

console.log("\n— configured only when both secrets exist —");
check("neither", !waConfigured({}));
check("id only", !waConfigured({ WA_PHONE_NUMBER_ID: "1" }));
check("token only", !waConfigured({ WA_ACCESS_TOKEN: "t" }));
check("both", waConfigured({ WA_PHONE_NUMBER_ID: "1", WA_ACCESS_TOKEN: "t" }));

console.log("\n— only PAID may be sent: the template confirms the order —");
import { canSendWhatsApp, canSendShipment } from "../src/wa.js";
check("PAID is sendable", canSendWhatsApp({ status: "PAID" }).ok);
check("paid, any case", canSendWhatsApp({ status: "paid" }).ok);
check("UNPAID is refused, and says why", !canSendWhatsApp({ status: "UNPAID" }).ok
  && /paid/i.test(canSendWhatsApp({ status: "UNPAID" }).why));
check("DUE is refused", !canSendWhatsApp({ status: "DUE" }).ok);
check("VOID is refused with its own reason", !canSendWhatsApp({ status: "VOID" }).ok
  && /cancelled/i.test(canSendWhatsApp({ status: "VOID" }).why));
check("missing status is refused", !canSendWhatsApp({}).ok && !canSendWhatsApp(null).ok);
// Shipping updates: pay on delivery means an unpaid order is still shipped.
check("shipment: PAID, UNPAID and DUE may get tracking / delivered", ["PAID", "UNPAID", "DUE", "due"].every((st) => canSendShipment({ status: st }).ok));
check("shipment: VOID refused as cancelled", !canSendShipment({ status: "VOID" }).ok && /cancelled/i.test(canSendShipment({ status: "VOID" }).why));
check("shipment: DRAFT refused with what to do", !canSendShipment({ status: "DRAFT" }).ok && /UNPAID/.test(canSendShipment({ status: "DRAFT" }).why));
check("shipment: missing status refused", !canSendShipment({}).ok && !canSendShipment(null).ok);
check("shipment: stray spaces don't hide VOID or an empty status", !canSendShipment({ status: " VOID " }).ok && !canSendShipment({ status: "   " }).ok);

console.log("\n— the template: order_confirmed_new, body only, three params —");
const ENV = { WA_PHONE_NUMBER_ID: "1", WA_ACCESS_TOKEN: "t" };
const INV = { number: "INV-AC-2026-3201", status: "PAID", currency: "₹", total: 350,
              client_name: "Devadharshan", biz_name: "Aswin3DPrints" };
const ARGS = { to: "919876543210", inv: INV, pdfUrl: "https://x.test/i/abc.pdf" };
const u = buildTemplateMessage(ENV, ARGS);
check("messaging_product", u.messaging_product === "whatsapp");
check("to is the E.164 digits", u.to === "919876543210");
check("type template", u.type === "template");
check("template name order_confirmed_new", u.template.name === "order_confirmed_new", u.template.name);
check("language en", u.template.language.code === "en");
check("two components: DOCUMENT header, then body - mirroring the approved template",
  u.template.components.length === 2 && u.template.components[0].type === "header"
  && u.template.components[1].type === "body");
const hdr = u.template.components[0];
check("header is a document with the PDF link",
  hdr.parameters[0].type === "document" && hdr.parameters[0].document.link === ARGS.pdfUrl,
  JSON.stringify(hdr.parameters[0]));
check("document card is named after the invoice",
  hdr.parameters[0].document.filename === "INV-AC-2026-3201.pdf", hdr.parameters[0].document.filename);
const body = u.template.components[1].parameters.map((p) => p.text);
check("body params in the template's order: name, number, business",
  JSON.stringify(body) === JSON.stringify(["Devadharshan", "INV-AC-2026-3201", "Aswin3DPrints"]),
  JSON.stringify(body));
check("preview and send share the params", JSON.stringify(confirmedParams(INV)) === JSON.stringify(body));
// Meta's own rejection when the header was missing:
//   (#132012) Parameter format does not match format in the created template
//   - header: Format mismatch, expected DOCUMENT, received UNKNOWN
check("a header is always present - omitting it is the bug Meta rejected",
  u.template.components.some((c) => c.type === "header" && c.parameters[0].type === "document"));
check("NO button anywhere", !u.template.components.some((c) => c.type === "button"));
check("no leftover pay-token field", !/payToken/i.test(JSON.stringify(u)));

console.log("\n— payment_received: the pay-link receipt, five params, chosen by source —");
check("a pay-link invoice gets the receipt", templateKindFor({ source: "paylink" }) === "receipt");
check("a shop invoice gets the confirmation", templateKindFor({ source: "shop" }) === "confirmed");
check("a hand-made invoice gets the confirmation", templateKindFor({}) === "confirmed" && templateKindFor(null) === "confirmed");
check("₹250 from the captured paise", rupeesText({ rzp_amount: 25000, total: 999 }) === "₹250", rupeesText({ rzp_amount: 25000, total: 999 }));
check("falls back to the stored total", rupeesText({ total: 1234.5 }) === "₹1,234.50", rupeesText({ total: 1234.5 }));
check("Indian grouping", rupeesText({ rzp_amount: 1250000 }) === "₹12,500", rupeesText({ rzp_amount: 1250000 }));
const RINV = { number: "PL-2026-0007", status: "PAID", source: "paylink", currency: "₹", total: 250, rzp_amount: 25000, client_name: "Raagul", biz_name: "AswinCloud" };
check("params in the template's order: name, amount, what, receipt, business",
  JSON.stringify(receiptParams(RINV, "Custom trophy")) === JSON.stringify(["Raagul", "₹250", "Custom trophy", "PL-2026-0007", "AswinCloud"]),
  JSON.stringify(receiptParams(RINV, "Custom trophy")));
check("blanks fall back rather than sending empty params",
  JSON.stringify(receiptParams({ number: "X", total: 1 }, "")) === JSON.stringify(["there", "₹1", "your order", "X", "us"]),
  JSON.stringify(receiptParams({ number: "X", total: 1 }, "")));
const rc = buildReceiptMessage(ENV, { to: "919876543210", inv: RINV, pdfUrl: "https://x.test/i/abc.pdf", what: "Custom trophy" });
check("template name payment_received", rc.template.name === "payment_received", rc.template.name);
check("DOCUMENT header named after the receipt", rc.template.components[0].type === "header" && rc.template.components[0].parameters[0].document.filename === "PL-2026-0007.pdf");
check("five body params", rc.template.components[1].parameters.length === 5);
check("name from the environment", buildReceiptMessage({ ...ENV, WA_TEMPLATE_RECEIPT: "my_receipt" }, { to: "1", inv: RINV, pdfUrl: "u" }).template.name === "my_receipt");
check("buildPaidMessage picks the receipt for a pay-link invoice", buildPaidMessage(ENV, { to: "1", inv: RINV, pdfUrl: "u", what: "x" }).template.name === "payment_received");
check("and the confirmation for anything else", buildPaidMessage(ENV, { to: "1", inv: INV, pdfUrl: "u" }).template.name === "order_confirmed_new");

console.log("\n— template name and language come from the environment —");
const custom = buildTemplateMessage({ ...ENV, WA_TEMPLATE_CONFIRMED: "my_receipt", WA_TEMPLATE_LANG: "en_GB" }, ARGS);
check("custom name", custom.template.name === "my_receipt");
check("custom language", custom.template.language.code === "en_GB");

console.log("\n— degenerate rows do not produce empty params (Meta rejects them) —");
const bare = buildTemplateMessage(ENV, { ...ARGS, inv: { number: "X", status: "PAID", total: 0 } });
const bp = bare.template.components.find((c) => c.type === "body").parameters.map((p) => p.text);
check("no client name -> 'there'", bp[0] === "there");
check("number passes through", bp[1] === "X");
check("no business -> 'us'", bp[2] === "us");

console.log(failed ? `\n${failed} FAILED` : "\nall pass");
process.exit(failed ? 1 : 0);
