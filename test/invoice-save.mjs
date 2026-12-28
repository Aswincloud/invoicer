// Saving an invoice when something else happens at the same moment.
//
// Pinned: the invoice and its rows are stored together or not at all; a
// payment that lands between the edit lock's check and the write is not
// overwritten; two saves racing on one number end as a 409, not a 500; and a
// wrong-typed email recipient is a 400.
//
//   node test/invoice-save.mjs
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { sign } from "../src/lib.js";

let failed = 0;
const check = (l, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${l}${d ? "   " + d : ""}`); if (!c) failed++; };

const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = ON");
const dir = new URL("../migrations/", import.meta.url);
for (const f of readdirSync(dir).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));

// `before(sql)` runs just ahead of a statement and may change the database or
// throw - that is how each test slips an event into the middle of a save.
let before = null, afterRead = null;
const D1 = {
  prepare(sql) {
    const st = db.prepare(sql);
    const make = (a) => ({
      bind: (...x) => make(x),
      async all() { return { results: st.all(...a) }; },
      async first() { const r = st.get(...a) ?? null; if (afterRead) afterRead(sql); return r; },
      async run() { if (before) before(sql); const r = st.run(...a); return { meta: { changes: Number(r.changes) } }; },
    });
    return make([]);
  },
  // All or nothing, as on D1.
  async batch(list) {
    db.exec("BEGIN");
    try { const out = []; for (const s of list) out.push(await s.run()); db.exec("COMMIT"); return out; }
    catch (e) { db.exec("ROLLBACK"); throw e; }
  },
};

const BASE = "https://invoicer.example.com";
const env = { DB: D1, APP_BASE_URL: BASE, INVOICE_OWNER_EMAIL: "owner@example.com", AUTH_SIGNING_KEY: "test-signing-key", ASSETS: { fetch: async () => new Response("asset") } };
const quiet = console.error; const logged = [];
console.error = (...a) => logged.push(a.join(" "));

db.prepare("INSERT INTO users (id,email,created_at) VALUES ('u1','owner@example.com',1)").run();
db.prepare("INSERT INTO businesses (id,user_id,biz_name,is_default,created_at) VALUES ('b1','u1','Acme',1,1)").run();
db.prepare("INSERT INTO sessions (id,user_id,created_at,expires_at) VALUES ('sid1','u1',1,?)").run(Date.now() + 60_000);
const cookie = "inv_session=" + encodeURIComponent(await sign("sid1", env.AUTH_SIGNING_KEY));
const send = (method, path, body) => worker.fetch(new Request(BASE + path,
  { method, headers: { cookie, origin: BASE }, body: JSON.stringify(body) }), env, { waitUntil() {} });
const row = (id) => db.prepare("SELECT * FROM invoices WHERE id=?").get(id);
const rows = (id) => db.prepare("SELECT description,qty,rate FROM line_items WHERE invoice_id=? ORDER BY pos").all(id);
const count = (t) => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
const two = [{ description: "A", qty: 1, rate: 100 }, { description: "B", qty: 2, rate: 50 }];

const made = await (await send("POST", "/api/invoices", { number: "INV-1", taxMode: "none", items: two })).json();
check("setup: an invoice with two rows", made.ok && rows(made.id).length === 2 && row(made.id).total === 200);

// ── all or nothing ────────────────────────────────────────────────
{
  // The second new row fails to insert. The old rows must still be there.
  let n = 0;
  before = (sql) => { if (/^INSERT INTO line_items/.test(sql) && ++n === 2) throw new Error("D1_ERROR: simulated failure"); };
  const r = await send("PUT", "/api/invoices/" + made.id, { number: "INV-1", taxMode: "none",
    items: [{ description: "X", qty: 1, rate: 1 }, { description: "Y", qty: 1, rate: 1 }, { description: "Z", qty: 1, rate: 1 }] });
  before = null;
  const li = rows(made.id);
  check("edit: a failed row insert leaves the rows and the total as they were", r.status === 500 && li.length === 2 && li[0].description === "A" && row(made.id).total === 200, `${r.status}, ${li.length} rows, total ${row(made.id).total}`);

  const invs = count("invoices"); n = 0;
  before = (sql) => { if (/^INSERT INTO line_items/.test(sql) && ++n === 2) throw new Error("D1_ERROR: simulated failure"); };
  const r2 = await send("POST", "/api/invoices", { number: "INV-HALF", taxMode: "none", items: two });
  before = null;
  check("create: a failed row insert stores no invoice at all", r2.status === 500 && count("invoices") === invs
    && !db.prepare("SELECT 1 FROM invoices WHERE number='INV-HALF'").get(), `${r2.status}`);
}

// ── a payment landing mid-edit ────────────────────────────────────
{
  const inv = await (await send("POST", "/api/invoices", { number: "INV-RACE", taxMode: "none", items: two })).json();
  // The webhook marks it PAID after the edit's lock check has read UNPAID.
  let done = false;
  before = (sql) => {
    // (ahead of the edit's first write; its statements are one transaction)
    if (done || !/^DELETE FROM line_items/.test(sql)) return;
    done = true;
    db.prepare("UPDATE invoices SET status='PAID', paid_at=5, rzp_payment_id='pay_AAAAAAAAAAAAAA', rzp_amount=20000 WHERE id=?").run(inv.id);
  };
  const r = await send("PUT", "/api/invoices/" + inv.id, { number: "INV-RACE", taxMode: "none", status: "UNPAID",
    items: [{ description: "Changed", qty: 1, rate: 999 }] });
  before = null;
  const after = row(inv.id), li = rows(inv.id);
  check("edit: refused when the invoice was paid in the meantime", done && r.status === 409, `${r.status}`);
  check("…and the paid invoice is exactly as it was paid", after.status === "PAID" && after.total === 200 && li.length === 2 && li[0].description === "A",
    `${after.status} ${after.total} ${li.length}`);

  const gone = await send("PUT", "/api/invoices/does-not-exist", { number: "X", items: [] });
  check("edit: an unknown id is still a 404", gone.status === 404);
  const ok = await send("PUT", "/api/invoices/" + made.id, { number: "INV-1", taxMode: "none", items: [{ description: "Only", qty: 3, rate: 10 }] });
  check("edit: an ordinary edit still saves", ok.status === 200 && row(made.id).total === 30 && rows(made.id).length === 1);
}

// ── two saves racing on one number ────────────────────────────────
{
  logged.length = 0;
  // The other save lands right after this one has read "that number is free".
  const taken = /^SELECT id FROM invoices\s+WHERE user_id=\? AND number=\?/;
  let done = false;
  afterRead = (sql) => {
    if (done || !taken.test(sql)) return;
    done = true;
    db.prepare("INSERT INTO invoices (id,user_id,number,status,created_at,updated_at) VALUES ('twin','u1','INV-TWIN','UNPAID',1,1)").run();
  };
  const r = await send("POST", "/api/invoices", { number: "INV-TWIN", taxMode: "none", items: two });
  afterRead = null;
  const d = await r.json();
  check("create: losing a race for a number is a 409 that names it", done && r.status === 409 && /INV-TWIN/.test(d.error || "") && !logged.some((l) => l.includes("unhandled")), `${r.status} ${d.error}`);
  check("…and leaves no second invoice or stray rows", db.prepare("SELECT COUNT(*) n FROM invoices WHERE number='INV-TWIN'").get().n === 1
    && db.prepare("SELECT COUNT(*) n FROM line_items WHERE invoice_id NOT IN (SELECT id FROM invoices)").get().n === 0);

  done = false;
  afterRead = (sql) => {
    if (done || !taken.test(sql)) return;
    done = true;
    db.prepare("INSERT INTO invoices (id,user_id,number,status,created_at,updated_at) VALUES ('twin2','u1','INV-TAKEN','UNPAID',1,1)").run();
  };
  const r2 = await send("PUT", "/api/invoices/" + made.id, { number: "INV-TAKEN", taxMode: "none", items: two });
  afterRead = null;
  check("edit: the same race on a renumber is a 409 and changes nothing", done && r2.status === 409 && row(made.id).number === "INV-1" && rows(made.id).length === 1, `${r2.status}`);
}

// ── emailing: a recipient of the wrong type ───────────────────────
{
  logged.length = 0;
  for (const to of [5, ["a@b.co"], { a: 1 }, true]) {
    const r = await send("POST", `/api/invoices/${made.id}/email`, { to });
    check(`email: a recipient sent as ${JSON.stringify(to)} is a 400`, r.status === 400, `${r.status}`);
  }
  check("…none of them an unhandled error", !logged.some((l) => l.includes("unhandled")), logged[0] || "");
}

console.error = quiet;
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
