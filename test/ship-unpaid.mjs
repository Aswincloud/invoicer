// Shipping updates on an unpaid order (pay on delivery), through the real
// router and the real schema: tracking and delivered go out for UNPAID and
// DUE invoices; cancelled and draft ones get nothing.
//
//   node test/ship-unpaid.mjs
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { sign } from "../src/lib.js";

let failed = 0;
const check = (l, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${l}${d ? "   " + d : ""}`); if (!c) failed++; };

// Real SQLite, every migration in order, behind a D1-shaped wrapper.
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
const env = {
  DB: D1, APP_BASE_URL: BASE, AUTH_SIGNING_KEY: "test-signing-key", RESEND_API_KEY: "re_test",
  INVOICE_OWNER_EMAIL: "owner@example.com", WA_PHONE_NUMBER_ID: "1", WA_ACCESS_TOKEN: "t",
  SHIPTRACK_BASE_URL: "https://shiptrack.example.com",
  ASSETS: { fetch: async () => new Response("asset") },
};

// Outbound calls (Meta, or the WhatsApp relay) captured, never sent.
const out = [];
globalThis.fetch = async (url, init) => {
  out.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
  return new Response(JSON.stringify({ messages: [{ id: "wamid." + out.length }] }), { status: 200 });
};
console.error = () => {};
const call = (path, { method = "GET", body } = {}) =>
  worker.fetch(new Request(BASE + path, { method, headers: { cookie, origin: BASE }, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil() {} });

db.prepare("INSERT INTO users (id,email,created_at) VALUES ('u1','owner@example.com',1)").run();
db.prepare("INSERT INTO businesses (id,user_id,biz_name,is_default,created_at) VALUES ('b1','u1','Acme',1,1)").run();
db.prepare("INSERT INTO sessions (id,user_id,created_at,expires_at) VALUES ('sid1','u1',1,?)").run(Date.now() + 60_000);
const cookie = "inv_session=" + encodeURIComponent(await sign("sid1", env.AUTH_SIGNING_KEY));
const make = async (number, status) => {
  const r = await call("/api/invoices", { method: "POST", body: { number, status, clName: "Priya", clPhone: "+91 98765 43210", items: [{ description: "Work", qty: 1, rate: 500 }] } });
  return (await r.json()).id;
};
const waSent = (tpl) => out.filter((o) => JSON.stringify(o.body || {}).includes(tpl)).length;

// Pay on delivery: an UNPAID or DUE order still ships, and its customer gets
// the tracking and the delivered message like anyone else.
for (const status of ["UNPAID", "DUE"]) {
  const id = await make("INV-" + status, status);
  let r = await call(`/api/invoices/${id}/whatsapp/preview?kind=shipped&courier=tpc&tracking=PON7009999`);
  let p = await r.json();
  check(`${status}: Share tracking preview allows sending`, r.status === 200 && p.canSend === true, p.why || "");
  const before = waSent("order_shipped_link");
  r = await call(`/api/invoices/${id}/whatsapp`, { method: "POST", body: { kind: "shipped", courier: "tpc", tracking: "PON7009999" } });
  check(`${status}: tracking is sent on WhatsApp`, r.status === 200 && waSent("order_shipped_link") === before + 1, `${r.status} ${JSON.stringify(await r.clone().json())}`);
  const row = db.prepare("SELECT status, tracking_id, shipped_at FROM invoices WHERE id=?").get(id);
  check(`${status}: shipment recorded, invoice still ${status}`, row.tracking_id === "PON7009999" && row.shipped_at && row.status === status, JSON.stringify(row));
  const deliveredBefore = waSent("order_delivered_new");
  r = await call(`/api/invoices/${id}/whatsapp`, { method: "POST", body: { kind: "delivered" } });
  check(`${status}: delivered is sent too (exactly one more message)`, r.status === 200 && waSent("order_delivered_new") === deliveredBefore + 1, String(r.status));
}

// The paid confirmation still needs payment; a cancelled order gets nothing.
{
  const id = await make("INV-VOID", "VOID");
  const before = out.length;
  const r = await call(`/api/invoices/${id}/whatsapp`, { method: "POST", body: { kind: "shipped", courier: "tpc", tracking: "PON7008888" } });
  check("VOID: tracking refused as cancelled, nothing sent", r.status === 409 && /cancelled/i.test((await r.json()).error) && out.length === before);
  const p = await (await call(`/api/invoices/${await make("INV-DRAFT", "DRAFT")}/whatsapp/preview?kind=shipped&courier=tpc&tracking=PON7007777`)).json();
  check("DRAFT: preview refuses with what to do", p.canSend === false && /draft/i.test(p.why), p.why);
}

// Status is saved clean, and nonsense is refused.
{
  let r = await call("/api/invoices", { method: "POST", body: { number: "INV-PAD", status: " void\t", clName: "X", items: [] } });
  const id = (await r.json()).id;
  check("a padded status is saved trimmed and upper-cased", db.prepare("SELECT status FROM invoices WHERE id=?").get(id)?.status === "VOID");
  r = await call("/api/invoices", { method: "POST", body: { number: "INV-ODD", status: "RETURNED", clName: "X", items: [] } });
  check("an unknown status is refused, nothing saved", r.status === 400 && !db.prepare("SELECT 1 FROM invoices WHERE number='INV-ODD'").get(), String(r.status));
  r = await call("/api/invoices", { method: "POST", body: { number: "INV-BLANK", clName: "X", items: [] } });
  check("no status means UNPAID", r.status === 200 && db.prepare("SELECT status FROM invoices WHERE number='INV-BLANK'").get()?.status === "UNPAID");
}

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
