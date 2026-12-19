// POST /api/print/label — the 4x6 shipping label (public/js/label.js draws it,
// tejprint-relay.py prints it). Pinned: the same gates as receipt printing, a
// bitmap whose length must match its stated size, and a body signed so the
// relay can verify it and route it to the label printer (kind "label").
import { printLabel } from "../src/print.js";
import { hmacHex } from "../src/lib.js";
let failed = 0;
const check = (l, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${l}${d ? "   " + d : ""}`); if (!c) failed++; };

const ENV = { PRINT_ENABLED: "true", PRINT_RELAY_SECRET: "relaysecret", PRINT_RELAY_URL: "https://print.example/print", INVOICE_OWNER_EMAIL: "owner@x.in" };
const OWNER = { email: "owner@x.in" };
const WB = 102, H = 1218;
const bitmap = (n = WB * H) => Buffer.alloc(n, 0xff).toString("base64");
let sent = [];
globalThis.fetch = async (url, init) => { sent.push({ url, init }); return new Response('{"ok":true}', { status: 200 }); };
const call = async (env, user, b) => { const r = await printLabel(env, user, b); return [r.status, await r.json()]; };

sent = [];
let [st, j] = await call(ENV, OWNER, { widthBytes: WB, height: H, bitmapBase64: bitmap(), name: "INV-AC-2026-1111" });
check("owner, valid 4x6 bitmap: 200 and one relay call", st === 200 && j.ok && sent.length === 1, `${st} ${JSON.stringify(j)}`);
const body = JSON.parse(sent[0].init.body);
check("relay body says kind label, with size, name and a fresh timestamp", body.kind === "label" && body.widthBytes === WB && body.height === H && body.name === "INV-AC-2026-1111" && Math.abs(Date.now() - body.ts) < 5000);
check("signed over the exact bytes sent", sent[0].init.headers["x-print-signature"] === await hmacHex(sent[0].init.body, "relaysecret"));
check("goes to the same relay as receipts", sent[0].url === ENV.PRINT_RELAY_URL);

sent = [];
[st] = await call({ ...ENV, PRINT_ENABLED: "false" }, OWNER, { widthBytes: WB, height: H, bitmapBase64: bitmap() });
check("kill switch: 503, nothing sent", st === 503 && sent.length === 0);
[st] = await call(ENV, { email: "stranger@x.in" }, { widthBytes: WB, height: H, bitmapBase64: bitmap() });
check("not on the allow-list: 403, nothing sent", st === 403 && sent.length === 0);
[st] = await call({ ...ENV, PRINT_RELAY_SECRET: "" }, OWNER, { widthBytes: WB, height: H, bitmapBase64: bitmap() });
check("no relay secret: fails closed, nothing sent", st === 503 && sent.length === 0);
[st] = await call(ENV, OWNER, { widthBytes: WB, height: H, bitmapBase64: bitmap(WB * H - 1) });
check("bitmap shorter than its size: 400", st === 400 && sent.length === 0);
[st] = await call(ENV, OWNER, { widthBytes: 200, height: H, bitmapBase64: bitmap(200 * H) });
check("wider than the print head: 400", st === 400 && sent.length === 0);
[st] = await call(ENV, OWNER, { widthBytes: WB, height: 5000, bitmapBase64: bitmap(WB * 5000) });
check("taller than a label: 400", st === 400 && sent.length === 0);
[st] = await call(ENV, OWNER, { widthBytes: WB, height: H, bitmapBase64: "<script>" + bitmap().slice(8) });
check("not base64: 400", st === 400 && sent.length === 0);
[st, j] = await call(ENV, OWNER, { widthBytes: WB, height: H, bitmapBase64: bitmap(), name: 'x"\n<img>' + "y".repeat(80) });
check("job name sanitised and clamped", st === 200 && /^[\w .#/-]{0,40}$/.test(JSON.parse(sent[0].init.body).name));
globalThis.fetch = async () => new Response('{"ok":false,"error":"label printer not accepting jobs"}', { status: 502 });
[st, j] = await call(ENV, OWNER, { widthBytes: WB, height: H, bitmapBase64: bitmap() });
check("relay's own error reaches the button", st === 502 && /not accepting/.test(j.error), JSON.stringify(j));

console.log(failed ? `\n${failed} FAILED` : "\nall passed"); process.exit(failed ? 1 : 0);
