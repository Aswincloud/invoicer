// What POST/PUT /api/invoices accepts, through the real router and schema.
//
// Pinned: a field of the wrong JSON type is coerced or dropped rather than
// thrown on; free text and the number of rows are bounded; a number too large
// for JSON's own syntax (1e999 -> Infinity) cannot reach a money column; and
// the stored total always equals the stored rows.
//
//   node test/invoice-input.mjs
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { sign } from "../src/lib.js";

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
const env = { DB: D1, APP_BASE_URL: BASE, AUTH_SIGNING_KEY: "test-signing-key", ASSETS: { fetch: async () => new Response("asset") } };
const quiet = console.error; const logged = [];
console.error = (...a) => logged.push(a.join(" "));

db.prepare("INSERT INTO users (id,email,created_at) VALUES ('u1','owner@example.com',1)").run();
db.prepare("INSERT INTO businesses (id,user_id,biz_name,is_default,created_at) VALUES ('b1','u1','Acme',1,1)").run();
db.prepare("INSERT INTO sessions (id,user_id,created_at,expires_at) VALUES ('sid1','u1',1,?)").run(Date.now() + 60_000);
const cookie = "inv_session=" + encodeURIComponent(await sign("sid1", env.AUTH_SIGNING_KEY));
// `raw` is sent as-is, so the tests can write JSON that JSON.stringify cannot.
const send = (method, path, raw) => worker.fetch(new Request(BASE + path,
  { method, headers: { cookie, origin: BASE }, body: typeof raw === "string" ? raw : JSON.stringify(raw) }), env, { waitUntil() {} });
const row = (id) => db.prepare("SELECT * FROM invoices WHERE id=?").get(id);
const rows = (id) => db.prepare("SELECT description,qty,rate FROM line_items WHERE invoice_id=? ORDER BY pos").all(id);

// The ordinary case is unchanged.
{
  const r = await send("POST", "/api/invoices", {
    number: "INV-1", issueDate: "2026-12-24", clName: "Priya", clAddr: "14 MG Road\nBengaluru", notes: "Net 14",
    taxMode: "gst", taxRate: "18", discount: 10, shipping: "50",
    items: [{ description: "Work", qty: "2", rate: "100" }, { desc: "Older client key", qty: 1, rate: 50 }],
  });
  const d = await r.json(); const inv = row(d.id); const li = rows(d.id);
  check("a normal invoice saves", r.status === 200 && d.ok, `${r.status}`);
  check("numbers sent as strings are stored as numbers", inv.tax_rate === 18 && inv.shipping === 50 && li[0].qty === 2 && li[0].rate === 100);
  check("the total is (250 - 10% + 50) + 18%", Math.abs(inv.total - 324.5) < 1e-9 && Math.abs(d.total - 324.5) < 1e-9, String(inv.total));
  check("multi-line text and the older `desc` key survive", inv.client_addr === "14 MG Road\nBengaluru" && li[1].description === "Older client key");
}

// Wrong types: coerced or dropped, never a 500.
{
  logged.length = 0;
  const r = await send("POST", "/api/invoices", {
    number: 4711, clName: { $ne: "" }, clEmail: ["a@b.c"], notes: 12, shippingMode: 7, packagingLabel: true,
    taxMode: {}, giftCode: 99, items: [null, "x", { description: { a: 1 }, qty: [], rate: {} }, { description: 5, qty: 1, rate: 10 }],
  });
  const d = await r.json(); const inv = row(d.id); const li = rows(d.id);
  check("wrong-typed fields are a clean save, not a 500", r.status === 200 && d.ok && !logged.some((l) => l.includes("unhandled")), `${r.status} ${logged[0] || ""}`);
  check("a numeric invoice number is kept as text", inv.number === "4711" && inv.notes === "12" && inv.shipping_mode === "7");
  check("objects and arrays where text belongs are dropped", inv.client_name === "" && inv.client_email === "" && inv.tax_mode === "gst");
  check("malformed rows become blank rows, the good one is intact", li.length === 4 && li[3].description === "5" && li[3].rate === 10 && li[2].qty === 0 && inv.total === 10);
}

// Infinity cannot be written by JSON.stringify, but 1e999 parses to it.
{
  const r = await send("POST", "/api/invoices",
    '{"number":"INV-INF","taxRate":1e999,"shipping":1e999,"amountReceived":1e999,"items":[{"description":"x","qty":1e999,"rate":5}]}');
  const d = await r.json(); const inv = row(d.id);
  check("out-of-range numbers are zeroed, the total stays finite", r.status === 200 && Number.isFinite(inv.total) && inv.total === 0 && inv.tax_rate === 0 && inv.amount_received === 0, `${r.status} ${inv?.total}`);
}

// Bounds.
{
  const r = await send("POST", "/api/invoices", { number: "INV-BIG", clName: "n".repeat(5000), notes: "x".repeat(50_000), clAddr: "a".repeat(9000),
    items: [{ description: "d".repeat(9000), qty: 1, rate: 1 }] });
  const d = await r.json(); const inv = row(d.id);
  check("free text is bounded", inv.client_name.length === 200 && inv.notes.length === 5000 && inv.client_addr.length === 1000 && rows(d.id)[0].description.length === 1000);

  const many = (n) => Array.from({ length: n }, (_, i) => ({ description: "row " + i, qty: 1, rate: 1 }));
  const before = db.prepare("SELECT COUNT(*) n FROM invoices").get().n;
  let r2 = await send("POST", "/api/invoices", { number: "INV-MANY", items: many(201) });
  check("201 line items are refused and nothing is written", r2.status === 400 && db.prepare("SELECT COUNT(*) n FROM invoices").get().n === before, `${r2.status}`);
  r2 = await send("POST", "/api/invoices", { number: "INV-MANY", items: many(200) });
  const made = await r2.json();
  check("200 are accepted", r2.status === 200 && rows(made.id).length === 200 && row(made.id).total === 200, `${r2.status}`);
  r2 = await send("PUT", "/api/invoices/" + made.id, { number: "INV-MANY", items: many(201) });
  check("an edit is held to the same limit and leaves the rows alone", r2.status === 400 && rows(made.id).length === 200, `${r2.status}`);
}

// A status typed with stray spaces is PAID everywhere, including here.
{
  const r = await send("POST", "/api/invoices", { number: "INV-PAID", status: " paid ", amountReceived: 40, items: [{ description: "x", qty: 1, rate: 100 }] });
  const inv = row((await r.json()).id);
  check("a PAID invoice keeps no part-payment, however the status was typed", inv.status === "PAID" && inv.amount_received === 0, `${inv.status} ${inv.amount_received}`);
}

// ── the list: paged and searchable ─────────────────────────────────
// It was the newest 200 and nothing else, so an older invoice could not be
// reached from the dashboard once an account had more.
{
  db.exec("DELETE FROM line_items; DELETE FROM invoices");
  const ins = db.prepare("INSERT INTO invoices (id,user_id,business_id,number,client_name,client_email,client_phone,status,currency,total,source_ref,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'UNPAID','₹',?,?,?,1)");
  for (let i = 0; i < 230; i++) {
    // Rows 100-104 share one created_at, to prove paging does not skip ties.
    const at = 1000 + (i >= 100 && i <= 104 ? 100 : i);
    ins.run("id" + String(i).padStart(3, "0"), "u1", "b1", "INV-" + String(i).padStart(3, "0"),
      i === 7 ? "Priya 100%_Sure" : "Client " + i, i === 8 ? "Asha@Example.com" : "", i === 9 ? "919876543210" : "", i, i === 10 ? "AP-1a2b3c4d" : null, at);
  }
  db.prepare("INSERT INTO users (id,email,created_at) VALUES ('u2','other@example.com',1)").run();
  ins.run("other", "u2", null, "INV-007", "Priya Elsewhere", "", "", 1, null, 5000);
  const get = async (qs) => (await (await worker.fetch(new Request(BASE + "/api/invoices" + qs, { headers: { cookie } }), env, { waitUntil() {} })).json());

  let r = await get("");
  check("list: no parameters is the newest 200, as an older client expects", r.invoices.length === 200 && r.invoices[0].number === "INV-229" && r.more === true);

  const seen = []; let page = await get("?limit=50"), pages = 1;
  seen.push(...page.invoices);
  while (page.more && pages < 20) {
    const last = page.invoices[page.invoices.length - 1];
    page = await get(`?limit=50&before=${last.created_at}&beforeId=${last.id}`); pages++;
    seen.push(...page.invoices);
  }
  check("list: paging reaches every invoice exactly once, ties included", seen.length === 230 && new Set(seen.map((x) => x.id)).size === 230 && pages === 5, `${seen.length} rows, ${pages} pages`);
  check("list: …in newest-first order", seen.every((x, i) => i === 0 || x.created_at <= seen[i - 1].created_at));

  r = await get("?q=inv-042");
  check("search: by invoice number, any case", r.invoices.length === 1 && r.invoices[0].number === "INV-042" && r.more === false);
  r = await get("?q=" + encodeURIComponent("asha@example"));
  check("search: by client email", r.invoices.length === 1 && r.invoices[0].number === "INV-008");
  r = await get("?q=" + encodeURIComponent("98765 43210"));
  check("search: by mobile, however it is spaced", r.invoices.length === 1 && r.invoices[0].number === "INV-009");
  r = await get("?q=ap-1a2b");
  check("search: by shop order reference", r.invoices.length === 1 && r.invoices[0].number === "INV-010");
  r = await get("?q=" + encodeURIComponent("100%_s"));
  check("search: % and _ are matched literally, not as wildcards", r.invoices.length === 1 && r.invoices[0].number === "INV-007", `${r.invoices.length}`);
  r = await get("?q=" + encodeURIComponent("%"));
  check("search: a bare % does not match everything", r.invoices.length === 1);
  r = await get("?q=priya");
  check("search: never reaches another account's invoices", r.invoices.length === 1 && r.invoices[0].id === "id007");
  r = await get("?q=client&limit=20");
  check("search: results page too", r.invoices.length === 20 && r.more === true);
  r = await get("?q=" + encodeURIComponent("no such thing"));
  check("search: nothing found is an empty list, not an error", r.invoices.length === 0 && r.more === false);
  // D1 refuses a LIKE pattern over 50 bytes; the search no longer builds one.
  const longMail = "a.very.long.mailbox.name.for.accounts.payable@subsidiary.example.com";
  db.prepare("UPDATE invoices SET client_email=?, client_name=? WHERE id='id011'").run(longMail, "வெண்ணிலா ராஜன் என்டர்பிரைசஸ் பிரைவேட் லிமிடெட்");
  r = await get("?q=" + encodeURIComponent(longMail.slice(0, 60)));
  check("search: a 60-character query still finds its invoice", r.invoices.length === 1 && r.invoices[0].id === "id011", `${r.invoices.length}`);
  r = await get("?q=" + encodeURIComponent("வெண்ணிலா ராஜன் என்டர்பிரைசஸ்"));
  check("search: so does a long name in Tamil", r.invoices.length === 1 && r.invoices[0].id === "id011", `${r.invoices.length}`);
  const sql = readFileSync(new URL("../src/index.js", import.meta.url), "utf8") + readFileSync(new URL("../src/customers.js", import.meta.url), "utf8");
  check("search: no user-typed LIKE pattern is left in the list or customer queries", !/LIKE \?/.test(sql));
  r = await get("?limit=abc&before=xyz");
  check("list: nonsense parameters fall back to the defaults", r.invoices.length === 200);
}

console.error = quiet;
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
