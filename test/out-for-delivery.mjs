// "Out for delivery" on WhatsApp (order_out_for_delivery, 2026-10-21).
//
// The half-hourly cron asks ShipTrack about every parcel shipped but not yet
// delivered. Pinned: the first out_for_delivery sends the message once, never
// again on later runs or a second attempt; delivered still sends delivered;
// no phone or no WhatsApp means nothing is sent; and the message carries the
// right business, courier and Track link.
import { checkDeliveries, buildOutForDeliveryMessage, outForDeliveryParams, previewText } from "../src/shipment.js";
let failed = 0;
const check = (l, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${l}${d ? "   " + d : ""}`); if (!c) failed++; };

const OWNER = { id: "u-1", email: "aswin@example.com" };
function envWith(invs, statuses, over = {}) {
  const db = { invoices: invs.map((i) => ({ user_id: "u-1", business_id: "b-1", courier: "delhivery", client_phone: "919876543210",
    client_name: "Raagul", shipped_at: Date.now() - 86400000, delivered_at: null, ...i })) };
  const sent = [];
  const DB = { prepare(sql) { const s = sql.replace(/\s+/g, " ").trim(); const make = (a) => ({ bind: (...x) => make(x),
    async first() {
      if (s.startsWith("SELECT * FROM users")) return OWNER;
      if (s.startsWith("SELECT biz_name FROM businesses")) return { biz_name: "Aswin3DPrints" };
      return null; },
    async all() {
      if (!s.startsWith("SELECT * FROM invoices")) return { results: [] };
      // Status filtering is the SQL's job, tested against real SQLite below;
      // this fake only stands in for the delivered_at filter.
      // The retry query (delivered, message not yet sent) is exercised on real
      // SQLite at the end of this file; here it finds nothing.
      if (s.includes("delivered_at IS NOT NULL")) return { results: [] };
      return { results: db.invoices.filter((i) => !i.delivered_at && i.status !== "VOID") };
    },
    async run() {
      const i = db.invoices.find((x) => x.id === a[a.length - 1]);
      if (s.startsWith("UPDATE invoices SET wa_ofd_message_id")) Object.assign(i, { wa_ofd_message_id: a[0], wa_ofd_at: a[1] });
      else if (s.startsWith("UPDATE invoices SET delivered_at")) Object.assign(i, { delivered_at: a[0], track_status: "delivered" });
      else if (s.startsWith("UPDATE invoices SET wa_delivered_message_id")) Object.assign(i, { wa_delivered_message_id: a[0], wa_delivered_at: a[1] });
      else if (s.startsWith("UPDATE invoices SET track_status")) Object.assign(i, { track_status: a[0] });
      return { meta: { changes: 1 } }; } }); return make([]); } };
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname.startsWith("/api/track/")) {
      const awb = decodeURIComponent(u.pathname.split("/").pop());
      return new Response(JSON.stringify({ status: statuses[awb] || "in_transit", lastEvent: { timestamp: new Date().toISOString() } }), { status: 200 });
    }
    if (u.hostname === "graph.facebook.com") { const b = JSON.parse(init.body); sent.push(b); return new Response(JSON.stringify({ messages: [{ id: "wamid." + sent.length }] }), { status: 200 }); }
    throw new Error("unexpected fetch " + url);
  };
  return { env: { DB, INVOICE_OWNER_EMAIL: OWNER.email, WA_PHONE_NUMBER_ID: "1", WA_ACCESS_TOKEN: "t", SHIPTRACK_BASE_URL: "https://shiptrack.aswincloud.com", ...over }, db, sent };
}

console.log("— the message —");
const INV = { id: "i-1", number: "INV-AC-2026-1111", client_name: "Raagul", biz_name: "Aswin3DPrints", courier: "delhivery", tracking_id: "1234567890123" };
check("params: name, number, business, courier", JSON.stringify(outForDeliveryParams(INV)) === JSON.stringify(["Raagul", "INV-AC-2026-1111", "Aswin3DPrints", "Delhivery"]), JSON.stringify(outForDeliveryParams(INV)));
const m = buildOutForDeliveryMessage({ SHIPTRACK_BASE_URL: "https://shiptrack.aswincloud.com" }, { to: "919876543210", inv: INV });
check("template order_out_for_delivery", m.template.name === "order_out_for_delivery");
check("Track button points at this parcel", m.template.components[1].parameters[0].text === "delhivery/1234567890123", m.template.components[1].parameters[0].text);
check("unknown courier still gets a sane name", outForDeliveryParams({ ...INV, courier: "" })[3] === "the courier");
check("preview reads as the message", previewText("ofd", outForDeliveryParams(INV)).includes("is out for delivery today"));

console.log("\n— the cron —");
let t = envWith([{ id: "i-1", number: "INV-1", tracking_id: "AWB1" }, { id: "i-2", number: "INV-2", tracking_id: "AWB2" }], { AWB1: "out_for_delivery", AWB2: "in_transit" });
let r = await checkDeliveries(t.env);
check("first out_for_delivery: one message, to that customer", t.sent.length === 1 && t.sent[0].template.name === "order_out_for_delivery" && r.outForDelivery === 1, JSON.stringify(r));
check("…from the right business", t.sent[0].template.components[0].parameters[2].text === "Aswin3DPrints");
check("…recorded", !!t.db.invoices[0].wa_ofd_at && !t.db.invoices[1].wa_ofd_at);
r = await checkDeliveries(t.env);
check("still out for delivery next run: nothing more", t.sent.length === 1 && r.outForDelivery === 0);
t.db.invoices[0].track_status = "exception";
await checkDeliveries(t.env);
check("a second attempt the next day: still no repeat", t.sent.length === 1);
const statuses = { AWB1: "delivered", AWB2: "in_transit" };
t = (() => { const x = envWith([{ id: "i-1", number: "INV-1", tracking_id: "AWB1", wa_ofd_at: 1 }], statuses); return x; })();
r = await checkDeliveries(t.env);
check("delivered after out-for-delivery: the delivered message goes", t.sent.length === 1 && t.sent[0].template.name === "order_delivered_new" && r.notified === 1, JSON.stringify(r));
t = envWith([{ id: "i-3", number: "INV-3", tracking_id: "AWB3" }], { AWB3: "delivered" });
await checkDeliveries(t.env);
check("courier skipped out-for-delivery and went straight to delivered: only delivered, no late OFD", t.sent.length === 1 && t.sent[0].template.name === "order_delivered_new");
t = envWith([{ id: "i-4", number: "INV-4", tracking_id: "AWB4", client_phone: "" }], { AWB4: "out_for_delivery" });
await checkDeliveries(t.env);
check("no phone: nothing sent", t.sent.length === 0);
t = envWith([{ id: "i-5", number: "INV-5", tracking_id: "AWB5" }], { AWB5: "out_for_delivery" }, { WA_ACCESS_TOKEN: "" });
await checkDeliveries(t.env);
check("WhatsApp not configured: nothing sent", t.sent.length === 0);

// The cron's own query, run on real SQLite with every migration: a cancelled
// (e.g. returned, damaged) order is never picked, however its status is padded.
{
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync, readdirSync } = await import("node:fs");
  const sq = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) sq.exec(readFileSync(new URL(f, dir), "utf8"));
  sq.exec("INSERT INTO users (id,email,created_at) VALUES ('u-1','aswin@example.com',1)");
  const ins = sq.prepare("INSERT INTO invoices (id,user_id,number,status,courier,tracking_id,shipped_at,client_phone,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,1,1)");
  const statuses = { A: "UNPAID", B: "PAID", C: "VOID", D: " void ", E: "\tVOID\n", F: "DUE" };
  for (const [n, st] of Object.entries(statuses)) ins.run("i-" + n, "u-1", n, st, "tpc", "AWB" + n, Date.now(), "919876543210");
  const D1 = { prepare(sql) { const st = sq.prepare(sql); const make = (a) => ({ bind: (...x) => make(x),
    async all() { return { results: st.all(...a) }; }, async first() { return st.get(...a) ?? null; },
    async run() { st.run(...a); return { meta: { changes: 1 } }; } }); return make([]); } };
  const tracked = [];
  globalThis.fetch = async (url) => { const u = new URL(String(url)); if (u.pathname.startsWith("/api/track/")) tracked.push(decodeURIComponent(u.pathname.split("/").pop()));
    return new Response(JSON.stringify({ status: "in_transit" }), { status: 200 }); };
  await checkDeliveries({ DB: D1, INVOICE_OWNER_EMAIL: "aswin@example.com", SHIPTRACK_BASE_URL: "https://shiptrack.aswincloud.com" });
  check("real SQL: cancelled orders (VOID, ' void ', tab/newline-padded) are not tracked; UNPAID, PAID, DUE are",
        tracked.sort().join() === "AWBA,AWBB,AWBF", tracked.sort().join());
}

// A delivered message that fails is tried again; a row that throws does not
// end the run; a lookup that keeps failing does not stay at the head of the
// queue. Real SQLite again, so the retry query itself is what is under test.
{
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync, readdirSync } = await import("node:fs");
  const sq = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) sq.exec(readFileSync(new URL(f, dir), "utf8"));
  sq.exec("INSERT INTO users (id,email,created_at) VALUES ('u-1','aswin@example.com',1)");
  sq.exec("INSERT INTO businesses (id,user_id,biz_name,is_default,created_at) VALUES ('b-1','u-1','Aswin3DPrints',1,1)");
  const ins = sq.prepare("INSERT INTO invoices (id,user_id,business_id,number,status,courier,tracking_id,shipped_at,client_phone,client_name,created_at,updated_at) VALUES (?,'u-1','b-1',?,'PAID','tpc',?,?,?,'Raagul',1,1)");
  ins.run("i-A", "A", "AWBA", Date.now() - 86400000, "919876543210");
  ins.run("i-B", "B", "AWBB", Date.now() - 86400000, "919812345678");
  let boom = "";            // an invoice id whose writes throw
  const D1 = { prepare(sql) { const st = sq.prepare(sql); const make = (a) => ({ bind: (...x) => make(x),
    async all() { return { results: st.all(...a) }; }, async first() { return st.get(...a) ?? null; },
    async run() { if (boom && a[a.length - 1] === boom) throw new Error("D1_ERROR: storage reset"); const r = st.run(...a); return { meta: { changes: Number(r.changes) } }; } }); return make([]); } };
  const env = { DB: D1, INVOICE_OWNER_EMAIL: "aswin@example.com", SHIPTRACK_BASE_URL: "https://shiptrack.aswincloud.com", WA_PHONE_NUMBER_ID: "1", WA_ACCESS_TOKEN: "t" };
  const row = (id) => sq.prepare("SELECT * FROM invoices WHERE id=?").get(id);
  let track = { AWBA: "delivered", AWBB: "in_transit" }, meta = "down", sent = [], asked = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname.startsWith("/api/track/")) {
      const awb = decodeURIComponent(u.pathname.split("/").pop()); asked.push(awb);
      if (track[awb] === "fail") return new Response("upstream down", { status: 502 });
      return new Response(JSON.stringify({ status: track[awb], lastEvent: { timestamp: new Date().toISOString() } }), { status: 200 });
    }
    if (meta === "down") return new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 });
    if (meta === "hang") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const b = JSON.parse(init.body); sent.push(b);
    return new Response(JSON.stringify({ messages: [{ id: "wamid." + sent.length }] }), { status: 200 });
  };
  const quietE = console.error; console.error = () => {};

  let r = await checkDeliveries(env);
  check("retry: delivered is recorded even though the message was refused", !!row("i-A").delivered_at && !row("i-A").wa_delivered_at && r.delivered === 1 && r.notified === 0, JSON.stringify(r));
  r = await checkDeliveries(env);
  check("retry: not while the row was touched moments ago (a send may be in flight)", r.notified === 0 && r.errors === 0, JSON.stringify(r));
  const age = () => sq.exec("UPDATE invoices SET updated_at=" + (Date.now() - 6 * 60_000) + " WHERE id='i-A'");
  age();
  meta = "hang";
  r = await checkDeliveries(env);
  check("retry: a send that times out is an error, not a crash", r.errors >= 1 && !row("i-A").wa_delivered_at, JSON.stringify(r));
  meta = "up"; asked = [];
  r = await checkDeliveries(env);
  check("retry: the next run sends the delivered message that failed", sent.length === 1 && sent[0].template.name === "order_delivered_new" && sent[0].to === "919876543210" && r.notified === 1 && !!row("i-A").wa_delivered_at, JSON.stringify(r));
  check("retry: …without asking the courier about a delivered parcel again", asked.join() === "AWBB", asked.join());
  r = await checkDeliveries(env);
  check("retry: once sent, never again", sent.length === 1 && r.notified === 0);

  // Outside the window (the cron last saw it long ago): left alone.
  sq.exec("UPDATE invoices SET wa_delivered_at=NULL, wa_delivered_message_id=NULL, track_checked_at=" + (Date.now() - 7 * 3600_000) + " WHERE id='i-A'");
  await checkDeliveries(env);
  check("retry: gives up after the window", sent.length === 1);
  age();
  sq.exec("UPDATE invoices SET track_checked_at=" + Date.now() + ", status='VOID' WHERE id='i-A'");
  await checkDeliveries(env);
  check("retry: never for a cancelled invoice", sent.length === 1);

  // One row's write throwing must not stop the rows behind it.
  ins.run("i-C", "C", "AWBC", Date.now() - 86400000, "919800000001");
  sq.exec("UPDATE invoices SET track_checked_at=1 WHERE id='i-B'");       // B is checked first
  track = { AWBB: "in_transit", AWBC: "out_for_delivery" }; boom = "i-B"; sent = [];
  r = await checkDeliveries(env);
  check("robust: a row that throws is counted and the next row is still handled", r.errors === 1 && sent.length === 1 && sent[0].to === "919800000001" && !!row("i-C").wa_ofd_at, JSON.stringify(r));
  boom = "";

  // A lookup that fails every time is stamped as checked, so it rotates.
  track = { AWBB: "fail", AWBC: "in_transit" };
  sq.exec("UPDATE invoices SET track_checked_at=NULL, track_status='in_transit' WHERE id='i-B'");
  await checkDeliveries(env);
  check("robust: a failed lookup is stamped as checked but keeps its last good status", row("i-B").track_checked_at > 1 && row("i-B").track_status === "in_transit", JSON.stringify([row("i-B").track_checked_at, row("i-B").track_status]));
  console.error = quietE;
}

console.log(failed ? `\n${failed} FAILED` : "\nall passed"); process.exit(failed ? 1 : 0);
