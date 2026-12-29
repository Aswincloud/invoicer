// order.paid for an order that no longer matches its invoice.
//
// A Razorpay order is created for the balance at that moment and cannot be
// cancelled. If the invoice changes while the customer has Checkout open, the
// old order is what gets paid. Pinned here:
//
//   - paid for a different amount than the invoice now asks for: still PAID
//     (the money is real), with the amount actually received, and the owner is
//     told how much is short or extra;
//   - paid on an order the invoice has since replaced: found through the
//     order's own notes instead of being dropped as "not ours";
//   - an order that really is not ours (the shop's) is still ignored.
//
//   node test/pay-mismatch.mjs
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { hmacHex } from "../src/lib.js";

let failed = 0;
const check = (l, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${l}${d ? "   " + d : ""}`); if (!c) failed++; };

const db = new DatabaseSync(":memory:");
const dir = new URL("../migrations/", import.meta.url);
for (const f of readdirSync(dir).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
const D1 = {
  prepare(sql) {
    const st = db.prepare(sql);
    const make = (a) => ({
      bind: (...x) => make(x),
      async all() { return { results: st.all(...a) }; },
      async first() { return st.get(...a) ?? null; },
      async run() { const r = st.run(...a); return { meta: { changes: Number(r.changes) } }; },
    });
    return make([]);
  },
  async batch(list) { const out = []; for (const s of list) out.push(await s.run()); return out; },
};

const BASE = "https://invoicer.example.com";
const env = { DB: D1, APP_BASE_URL: BASE, RAZORPAY_KEY_ID: "rzp_test_x", RAZORPAY_KEY_SECRET: "ks", RAZORPAY_WEBHOOK_SECRET: "whsec",
  RESEND_API_KEY: "re_test", PAY_ENABLED: "true", ASSETS: { fetch: async () => new Response("asset") } };

// Outbound: only Resend is expected. Everything is recorded, nothing leaves.
const mail = [];
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://api.resend.com/")) { mail.push(JSON.parse(init.body)); return new Response('{"id":"em_1"}', { status: 200 }); }
  return new Response("{}", { status: 200 });
};
const quiet = { log: console.log, error: console.error, warn: console.warn };
console.error = () => {}; console.warn = () => {};
const say = quiet.log; console.log = () => {};
const report = (l, c, d) => { console.log = say; check(l, c, d); console.log = () => {}; };

db.prepare("INSERT INTO users (id,email,created_at) VALUES ('u1','owner@example.com',1)").run();
db.prepare("INSERT INTO businesses (id,user_id,biz_name,is_default,created_at) VALUES ('b1','u1','Acme',1,1)").run();
let seq = 0;
function invoice({ rate, order, orderPaise, status = "UNPAID", payId = null }) {
  const id = "inv" + (++seq);
  db.prepare(`INSERT INTO invoices (id,user_id,business_id,number,currency,tax_mode,tax_rate,discount_pct,round_off,status,client_name,client_email,total,
      rzp_order_id,rzp_amount,rzp_payment_id,share_token,created_at,updated_at)
    VALUES (?,?,?,?,'₹','none',0,0,0,?,'Priya','priya@example.com',?,?,?,?,?,1,1)`)
    .run(id, "u1", "b1", "INV-" + seq, status, rate, order, orderPaise, payId, String(seq).padStart(32, "0"));
  db.prepare("INSERT INTO line_items (id,invoice_id,pos,description,qty,rate) VALUES (?,?,0,'Work',1,?)").run("li" + seq, id, rate);
  return id;
}
const row = (id) => db.prepare("SELECT * FROM invoices WHERE id=?").get(id);

let evt = 0;
async function paid(orderId, paise, { notes = {}, payId = "pay_" + (evt + 1) } = {}) {
  mail.length = 0;
  const raw = JSON.stringify({ event: "order.paid", payload: {
    order: { entity: { id: orderId, amount: paise, amount_paid: paise, notes } },
    payment: { entity: { id: payId, amount: paise, order_id: orderId, status: "captured", created_at: 1790400000 } } } });
  const r = await worker.fetch(new Request(BASE + "/api/webhook/razorpay", { method: "POST", body: raw,
    headers: { "x-razorpay-signature": await hmacHex(raw, env.RAZORPAY_WEBHOOK_SECRET), "x-razorpay-event-id": "evt_" + (++evt) } }),
    env, { waitUntil() {} });
  return r.status;
}
const alerts = () => mail.filter((m) => /Short payment|Overpayment|Paid twice/.test(m.subject));
const receipts = () => mail.filter((m) => /Payment received/.test(m.subject));

// The ordinary case: nothing new is said.
{
  const id = invoice({ rate: 1000, order: "order_ok", orderPaise: 100000 });
  const s = await paid("order_ok", 100000, { notes: { source: "invoicer", invoice_id: id } });
  report("a payment for exactly the balance: PAID, receipt, no alert", s === 200 && row(id).status === "PAID" && receipts().length === 1 && alerts().length === 0,
    `${s} ${row(id).status} ${mail.map((m) => m.subject).join(" | ")}`);
}

// Razorpay's 1% checkout discount: paid in full, so nothing is owed.
for (const [rate, got, alerted] of [[1000, 99000, false], [15, 1485, false], [14.55, 1440, false], [1000, 98999, true], [1000, 101000, true]]) {
  const id = invoice({ rate, order: "order_d" + got, orderPaise: Math.round(rate * 100) });
  await paid("order_d" + got, got);
  report(`₹${rate} paid as ${got} paise: ${alerted ? "the owner is alerted" : "no alert"}`,
    row(id).status === "PAID" && receipts().length === 1 && alerts().length === (alerted ? 1 : 0), `${row(id).status} ${mail.map((m) => m.subject).join(" | ")}`);
}

// Edited upward after Checkout was opened.
{
  const id = invoice({ rate: 1000, order: "order_old", orderPaise: 100000 });
  db.prepare("UPDATE line_items SET rate=1500 WHERE invoice_id=?").run(id);
  db.prepare("UPDATE invoices SET total=1500 WHERE id=?").run(id);
  const s = await paid("order_old", 100000);
  const a = alerts();
  report("paid short of an invoice that grew: PAID with what was received", s === 200 && row(id).status === "PAID" && row(id).rzp_amount === 100000, `${row(id).status} ${row(id).rzp_amount}`);
  report("…and the owner is told how much is still owed", a.length === 1 && a[0].to[0] === "owner@example.com" && /Short payment/.test(a[0].subject) && a[0].text.includes("₹500.00"),
    a[0]?.subject || "no alert");
  report("…the customer's receipt states the amount actually paid", receipts().length === 1 && receipts()[0].text.includes("1000.00"), receipts()[0]?.text);
}

// A part-payment recorded by hand, then the old full-amount order is paid.
{
  const id = invoice({ rate: 1000, order: "order_full", orderPaise: 100000 });
  db.prepare("UPDATE invoices SET amount_received=400 WHERE id=?").run(id);
  await paid("order_full", 100000);
  const a = alerts();
  report("paid over the balance: the owner is told how much is extra", row(id).status === "PAID" && a.length === 1 && /Overpayment/.test(a[0].subject) && a[0].text.includes("₹400.00"), a[0]?.subject || "no alert");
}

// The invoice has moved on to a new order; the old one is paid anyway.
{
  const id = invoice({ rate: 1500, order: "order_B", orderPaise: 150000 });
  const s = await paid("order_A", 100000, { notes: { source: "invoicer", invoice_id: id }, payId: "pay_superseded" });
  const r = row(id);
  report("a payment on a replaced order is applied, not dropped", s === 200 && r.status === "PAID" && r.rzp_payment_id === "pay_superseded" && r.rzp_amount === 100000,
    `${r.status} ${r.rzp_payment_id} ${r.rzp_amount}`);
  report("…with the shortfall reported", alerts().length === 1 && /Short payment/.test(alerts()[0].subject) && receipts().length === 1);

  await paid("order_B", 150000, { notes: { source: "invoicer", invoice_id: id }, payId: "pay_second" });
  report("…and the newer order being paid as well is reported as paid twice", alerts().length === 1 && /Paid twice/.test(alerts()[0].subject) && row(id).rzp_payment_id === "pay_superseded",
    alerts()[0]?.subject || "no alert");
}

// Not ours.
{
  const id = invoice({ rate: 700, order: "order_mine", orderPaise: 70000 });
  let s = await paid("order_shop", 70000, { notes: { source: "shop", invoice_id: id } });
  report("an order from another source is ignored even if its notes name an invoice", s === 200 && row(id).status === "UNPAID" && mail.length === 0);
  s = await paid("order_x", 70000, { notes: { source: "invoicer", invoice_id: "no-such-invoice" } });
  report("an order naming an invoice that does not exist is ignored", s === 200 && mail.length === 0);
  s = await paid("order_y", 70000, { notes: { source: "invoicer", invoice_id: { $ne: "" } } });
  report("a malformed invoice id in the notes is ignored", s === 200 && row(id).status === "UNPAID" && mail.length === 0);
}

// A cancelled invoice reached through a replaced order stays cancelled.
{
  const id = invoice({ rate: 300, order: "order_new", orderPaise: 30000, status: "VOID" });
  await paid("order_gone", 30000, { notes: { source: "invoicer", invoice_id: id } });
  report("a cancelled invoice is not revived; the owner is told to refund", row(id).status === "VOID" && mail.length === 1 && /cancelled/.test(mail[0].subject), mail[0]?.subject);
}

Object.assign(console, quiet);
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
