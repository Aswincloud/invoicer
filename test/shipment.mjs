// The shipment follow-ups are sent as Meta TEMPLATES, and a template is a fixed
// sentence with numbered holes. Put the params in the wrong order and the
// customer reads "your order Delhivery from INV-3201 has shipped via Aswin" —
// and it goes out anyway, because Meta only checks the count. So the param
// order is pinned here against the template text, and the preview is pinned to
// use the very same params, so what Aswin confirms is what is sent.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CARRIERS, carrierName, isCarrier, isLinkOnly, normalizeAwb, trackUrl, shopCourier, trackShipment,
  shippedParams, deliveredParams, buildShippedMessage, buildDeliveredMessage, shippedButtonParam,
  previewText, isDelivered, deliveredAtFrom,
} from "../src/shipment.js";
import { toE164 } from "../src/wa.js";

const env = { SHIPTRACK_BASE_URL: "https://shiptrack.aswincloud.com" };
const inv = { number: "INV-AC-2026-3201", client_name: "Priya", biz_name: "Aswin3DPrints", client_phone: "916380157944" };

test("carriers: the ShipTrack ids, with display names for the message", () => {
  assert.deepEqual(CARRIERS.map((c) => c.id), ["bluedart", "delhivery", "dtdc", "shiprocket", "stcourier", "tpc"]);
  assert.equal(carrierName("stcourier"), "ST Courier");
  assert.equal(carrierName("STCOURIER"), "ST Courier", "case-insensitive");
  assert.equal(carrierName("dtdc"), "DTDC");
  assert.equal(carrierName("indiapost"), "", "unknown carrier has no name");
  assert.equal(isCarrier("tpc"), true);
  assert.equal(isCarrier("India Post"), false, "free text is not a carrier");
});

test("normalizeAwb: tidies what a person types, refuses garbage", () => {
  assert.equal(normalizeAwb(" ek 1234 5678 9in "), "EK123456789IN");
  assert.equal(normalizeAwb("1234-5678"), "1234-5678");
  assert.equal(normalizeAwb("ab"), "", "too short");
  assert.equal(normalizeAwb("has spaces inside?!"), "", "punctuation refused");
  assert.equal(normalizeAwb(null), "");
});

test("trackUrl: the customer's link into ShipTrack, encoded", () => {
  assert.equal(trackUrl(env, "stcourier", "ST 123"), "https://shiptrack.aswincloud.com/track/stcourier/ST%20123");
  assert.equal(trackUrl(env, "", "X"), "", "no carrier, no link");
});

test("shipped params: name, number, business, COURIER NAME, tracking — the template's order", () => {
  assert.deepEqual(shippedParams(inv, "delhivery", "1234567890123"),
    ["Priya", "INV-AC-2026-3201", "Aswin3DPrints", "Delhivery", "1234567890123"]);
  const m = buildShippedMessage(env, { to: "916380157944", inv, courier: "delhivery", awb: "1234567890123" });
  assert.equal(m.template.name, "order_shipped_link");
  assert.equal(m.template.language.code, "en");
  assert.equal(m.to, "916380157944");
  assert.equal(m.template.components[0].type, "body");
  assert.deepEqual(m.template.components[0].parameters.map((p) => p.text),
    ["Priya", "INV-AC-2026-3201", "Aswin3DPrints", "Delhivery", "1234567890123"]);
});

test("shipped button: the template's URL button gets the ShipTrack path as its dynamic suffix", () => {
  const m = buildShippedMessage(env, { to: "916380157944", inv, courier: "delhivery", awb: "1234567890123" });
  assert.equal(m.template.components.length, 2, "body + one button");
  const btn = m.template.components[1];
  assert.deepEqual({ type: btn.type, sub_type: btn.sub_type, index: btn.index }, { type: "button", sub_type: "url", index: "0" });
  assert.equal(btn.parameters[0].text, "delhivery/1234567890123",
    "suffix after https://shiptrack.aswincloud.com/track/ — the prefix lives on the template");
  assert.equal(env.SHIPTRACK_BASE_URL + "/track/" + btn.parameters[0].text, trackUrl(env, "delhivery", "1234567890123"),
    "prefix + suffix is exactly the customer's tracking link, no doubled /track/");
  assert.equal(shippedButtonParam(env, "stcourier", "ST 123"), "stcourier/ST%20123", "encoded like the link");
  // A template created with a shorter fixed prefix: configure it and the suffix grows to match.
  assert.equal(shippedButtonParam({ ...env, WA_SHIPPED_BUTTON_BASE: "https://shiptrack.aswincloud.com/" }, "tpc", "PON1"),
    "track/tpc/PON1");
  // A prefix that does not match sends the whole link rather than a wrong one.
  assert.equal(shippedButtonParam({ ...env, WA_SHIPPED_BUTTON_BASE: "https://example.com/" }, "tpc", "PON1"),
    "https://shiptrack.aswincloud.com/track/tpc/PON1");
});

test("delivered params: name, number, business", () => {
  assert.deepEqual(deliveredParams(inv), ["Priya", "INV-AC-2026-3201", "Aswin3DPrints"]);
  const m = buildDeliveredMessage(env, { to: "916380157944", inv });
  assert.equal(m.template.name, "order_delivered_new");
  assert.equal(m.template.components.length, 1, "body only — the template has no header or button");
});

test("template names can be overridden from env, defaults match the WABA", () => {
  const m = buildShippedMessage({ WA_TEMPLATE_SHIPPED: "order_shipped_v2", WA_TEMPLATE_LANG: "en_IN" },
                                { to: "1", inv, courier: "tpc", awb: "A1B2" });
  assert.equal(m.template.name, "order_shipped_v2");
  assert.equal(m.template.language.code, "en_IN");
});

test("blank customer name and business fall back rather than sending 'Hi ,'", () => {
  assert.deepEqual(deliveredParams({ number: "X" }), ["there", "X", "us"]);
});

test("previewText: the template sentence with the same params the send uses", () => {
  const p = shippedParams(inv, "stcourier", "ST99");
  const text = previewText("shipped", p, { buttonUrl: trackUrl(env, "stcourier", "ST99") });
  assert.match(text, /^Hi Priya, good news! 🎉\nYour order INV-AC-2026-3201 from Aswin3DPrints has been shipped via ST Courier\.\n📦 Tracking ID: ST99\nYou can track your package using the button below\./,
    "line breaks as on the template, so the preview reads like the phone");
  assert.match(text, /\n\n\[ Track your package \] → https:\/\/shiptrack\.aswincloud\.com\/track\/stcourier\/ST99$/,
    "the button and the link it opens are part of what Aswin confirms");
  const d = previewText("delivered", deliveredParams(inv));
  assert.match(d, /^Hi Priya, your order INV-AC-2026-3201 from Aswin3DPrints has been delivered successfully\. 🎉\nWe hope you enjoy your purchase!\n/);
  assert.equal(d.includes("{{"), false, "every hole filled");
  assert.equal(d.includes("["), false, "delivered has no button");
  // The invoice preview leads with the document header the template carries,
  // so the owner sees the PDF is part of what is sent.
  assert.match(previewText("invoice", ["Priya", "INV-1", "Aswin3DPrints"]),
    /^📄 \(invoice PDF attached\)\n\nHi Priya, thank you for your order! 🎉\nYour order INV-1 from Aswin3DPrints has been confirmed successfully\.\n/);
  assert.equal(previewText("nonsense", []), "");
});

test("isDelivered / deliveredAtFrom: only a successful 'delivered' counts, dated by the courier", () => {
  assert.equal(isDelivered({ ok: true, status: "delivered" }), true);
  assert.equal(isDelivered({ ok: true, status: "out_for_delivery" }), false);
  assert.equal(isDelivered({ ok: false, error: "not_found" }), false);
  assert.equal(isDelivered(null), false);
  const t = deliveredAtFrom({ ok: true, status: "delivered", lastEvent: { timestamp: "2026-09-18T10:00:00Z" } });
  assert.equal(t, Date.parse("2026-09-18T10:00:00Z"));
  const nowish = deliveredAtFrom({ ok: true, status: "delivered", lastEvent: { timestamp: "garbage" } });
  assert.ok(Math.abs(nowish - Date.now()) < 5000, "unparseable courier time falls back to now");
});

test("bot lookup keys on the same phone shape the invoice stores", () => {
  // The invoice stores toE164(clPhone). Chatwoot hands the bot "+916380157944".
  assert.equal(toE164("+916380157944"), "916380157944");
  assert.equal(toE164("916380157944"), "916380157944");
  assert.equal(toE164("06380157944"), "916380157944");
  assert.equal(toE164("6380157944"), "916380157944");
  assert.equal(toE164("12345"), "", "ambiguous numbers match nobody");
});

// The cron looks the business name up by its real column. This once read
// `SELECT name FROM businesses` - no such column - and every automatic
// delivered message went out as "from us". Pin the SQL to the schema.
import { readFileSync } from "node:fs";
{
  const src = readFileSync(new URL("../src/shipment.js", import.meta.url), "utf8");
  const ddl = readFileSync(new URL("../migrations/0010_businesses.sql", import.meta.url), "utf8");
  const cols = [...ddl.matchAll(/^\s*([a-z_]+)\s+(TEXT|INTEGER|REAL)/gmi)].map((m) => m[1]);
  const selects = [...src.matchAll(/SELECT\s+([a-z_]+)\s+FROM\s+businesses/gi)].map((m) => m[1]);
  console.log("\n— the cron's business lookup uses a real column —");
  console.log(selects.length ? "PASS" : "FAIL", " it selects something from businesses", selects);
  for (const c of selects)
    console.log(cols.includes(c) ? "PASS" : "FAIL", ` businesses.${c} exists in the schema`);
  if (!selects.length || selects.some((c) => !cols.includes(c))) process.exitCode = 1;
}

// Verifying a quoted invoice from a phone that is not on it. The comparison is
// code, on what the customer typed, against what is printed on the invoice.
import { amountsIn, hintMatches } from "../src/shipment.js";
{
  const inv = { client_name: "Vennila R", total: 1299.5, biz_name: "Aswin3DPrints" };
  const cases = [
    ["full name",             hintMatches(inv, ["my name is Vennila R"]),        "name"],
    ["first name only",       hintMatches(inv, ["vennila"]),                     "name"],
    ["name inside a sentence",hintMatches(inv, ["it was billed to VENNILA"]),    "name"],
    ["exact amount",          hintMatches(inv, ["1299.50"]),                     "amount"],
    ["rounded amount",        hintMatches(inv, ["it was 1300 rupees"]),          "amount"],
    ["amount with symbol",    hintMatches(inv, ["₹1,299.5"]),                   "amount"],
    // The biller is public knowledge - website, every receipt - so quoting it
    // must NOT verify anyone. It used to.
    ["biller, spaced (no longer a factor)",    hintMatches(inv, ["Aswin 3D Prints"]),    ""],
    ["biller, lowercase (no longer a factor)", hintMatches(inv, ["from aswin3dprints"]), ""],
    ["wrong name",            hintMatches(inv, ["Priya"]),                       ""],
    ["wrong amount",          hintMatches(inv, ["500"]),                         ""],
    ["nothing typed",         hintMatches(inv, []),                              ""],
    ["two-letter name never matches", hintMatches({ client_name: "Al", total: 0, biz_name: "" }, ["al"]), ""],
    ["short biller never matches",    hintMatches({ client_name: "", total: 0, biz_name: "Ab" }, ["ab"]), ""],
    ["order date is not an amount",   hintMatches({ client_name: "", total: 2026, biz_name: "" }, ["ordered on 19/9/2026"]), "amount"],
    // The name is matched as whole words, never as letters found inside others.
    ["a name inside another word is not the name", hintMatches({ client_name: "Ram K", total: 0 }, ["where is my program order"]), ""],
    ["…nor assembled across two words",            hintMatches({ client_name: "Anand", total: 0 }, ["an and then"]), ""],
    ["the short first name still matches as a word", hintMatches({ client_name: "Ram K", total: 0 }, ["this is Ram, where is it?"]), "name"],
    ["full name typed without the space",          hintMatches(inv, ["VennilaR"]), "name"],
    ["one billed word typed as two",               hintMatches({ client_name: "Senthilkumar", total: 0 }, ["Senthil Kumar here"]), "name"],
    ["full name across punctuation",               hintMatches({ client_name: "Hitesh Ubhe", total: 0 }, ["name: hitesh, ubhe"]), "name"],
    // The quoted invoice number is not evidence of knowing the amount.
    ["the invoice's own number is not its amount", hintMatches({ client_name: "", total: 2026, number: "INV-AC-2026-5732" }, ["status of inv-ac-2026-5732 please"]), ""],
    ["…but the amount beside it still counts",     hintMatches({ client_name: "", total: 2026, number: "INV-AC-2026-5732" }, ["INV-AC-2026-5732, I paid 2026"]), "amount"],
    // One message cannot carry a list of guesses.
    ["a spray of figures is not an amount",        hintMatches({ client_name: "", total: 700 }, ["100 200 300 400 500 600 700 800 900"]), ""],
    ["…across several messages either",            hintMatches({ client_name: "", total: 700 }, ["100 200 300", "400 500 600", "700 800"]), ""],
    ["an amount among a phone, a pincode and a date still matches",
       hintMatches({ client_name: "", total: 1299.5 }, ["9876543210", "605001", "paid 1300 on 19/9"]), "amount"],
    ["the same figure repeated is one candidate",  hintMatches({ client_name: "", total: 350 }, ["350", "350", "350", "350", "350", "350", "350 rupees"]), "amount"],
    // …nor a list of names: the ceiling that applies to figures applies to words.
    ["a long list of names is not a name",         hintMatches(inv, [Array.from({ length: 60 }, (_, i) => "name" + i).join(" ") + " vennila"]), ""],
    ["an ordinary chatty message still matches",   hintMatches(inv, ["hello, I ordered a dragon print last week and it has not come yet", "it was billed to Vennila, can you check where it is please"]), "name"],
    // A title that opens the billed name is not the customer's name.
    ["a title alone does not verify",              hintMatches({ client_name: "Mrs Lakshmi Narayanan", total: 0 }, ["my mrs asked me to check"]), ""],
    ["…the name after the title does",             hintMatches({ client_name: "Mrs Lakshmi Narayanan", total: 0 }, ["this is lakshmi"]), "name"],
    ["…and so does the whole name, title included", hintMatches({ client_name: "Dr Anand", total: 0 }, ["Dr Anand here"]), "name"],
    ["a title with only an initial after it is still the name", hintMatches({ client_name: "Sri R", total: 0 }, ["this is sri"]), "name"],
    ["given names that look like titles still match",           hintMatches({ client_name: "Selvi R", total: 0 }, ["hi this is selvi"]), "name"],
  ];
  console.log("\n— quoted-invoice verification —");
  let bad = 0;
  for (const [name, got, want] of cases) { const ok = got === want; bad += !ok; console.log(ok ? "PASS" : "FAIL", ` ${name}`, ok ? "" : `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`); }
  console.log(JSON.stringify(amountsIn("₹1,299.00 and 350 or 2 items")) === "[1299,350,2]" ? "PASS" : "FAIL", " amountsIn parses separators");
  if (bad) process.exitCode = 1;
}

test("shopCourier: what a person typed in the shop, mapped to ShipTrack when it can be", () => {
  for (const [raw, id, name] of [
    ["Blue Dart", "bluedart", "Blue Dart"], ["bluedart", "bluedart", "Blue Dart"], ["BLUE-DART", "bluedart", "Blue Dart"],
    ["Delhivery", "delhivery", "Delhivery"], ["Shiprocket", "shiprocket", "Shiprocket"],
    ["ST Courier", "stcourier", "ST Courier"], ["st courier", "stcourier", "ST Courier"],
    ["TPC", "tpc", "The Professional Couriers"], ["The Professional Couriers", "tpc", "The Professional Couriers"],
    ["DTDC", "dtdc", "DTDC"], ["dtdc courier", "dtdc", "DTDC"],
  ]) assert.deepEqual(shopCourier(raw), { id, name }, raw);
  // Unknown to ShipTrack: named as typed, no carrier id.
  assert.deepEqual(shopCourier("India Post"), { id: "", name: "India Post" });
  assert.deepEqual(shopCourier("  local courier "), { id: "", name: "local courier" });
  assert.deepEqual(shopCourier(""), { id: "", name: "" });
  assert.deepEqual(shopCourier(null), { id: "", name: "" });
});

test("buildShippedMessage: an unknown courier is named in the body and buttoned to other/<awb>", () => {
  const msg = buildShippedMessage(env, { to: "919876543210", inv, courier: "", courierName: "India Post", awb: "D456" });
  const body = msg.template.components.find((c) => c.type === "body");
  assert.equal(body.parameters[3].text, "India Post", "the courier the customer was told about");
  const btn = msg.template.components.find((c) => c.type === "button");
  assert.equal(btn.parameters[0].text, "other/D456",
    "ShipTrack's unknown-carrier page — honest, and never a doubled or broken link");
  // A known carrier is unchanged by the new argument.
  const known = buildShippedMessage(env, { to: "919876543210", inv, courier: "bluedart", awb: "BD1" });
  assert.equal(known.template.components.find((c) => c.type === "body").parameters[3].text, "Blue Dart");
  assert.equal(known.template.components.find((c) => c.type === "button").parameters[0].text, "bluedart/BD1");
});

test("DTDC: link-only — a real Track button, no live status", async () => {
  assert.equal(isCarrier("dtdc"), true);
  assert.equal(isLinkOnly("dtdc"), true);
  assert.equal(isLinkOnly("DTDC"), true, "case-insensitive");
  assert.equal(isLinkOnly("bluedart"), false);
  // The button lands on ShipTrack's /track/dtdc/<awb>, which forwards to dtdc.com.
  assert.equal(trackUrl(env, "dtdc", "C5000946201"), "https://shiptrack.aswincloud.com/track/dtdc/C5000946201");
  const msg = buildShippedMessage(env, { to: "919876543210", inv, courier: "dtdc", awb: "C5000946201" });
  assert.equal(msg.template.components.find((c) => c.type === "body").parameters[3].text, "DTDC");
  assert.equal(msg.template.components.find((c) => c.type === "button").parameters[0].text, "dtdc/C5000946201");
  // Never asks ShipTrack for status: there is none to get.
  const realFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error("must not fetch"); };
  try {
    assert.deepEqual(await trackShipment(env, "dtdc", "C5000946201"), { ok: false, error: "link_only" });
    assert.equal(called, false);
  } finally { globalThis.fetch = realFetch; }
});
