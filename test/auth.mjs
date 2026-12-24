// Sign-in and the session gate, through the real router and the real schema.
//
// Pinned: a write carrying the session cookie is refused unless it comes from
// our own origin; sign-in links are capped per address and overall; a link
// mints exactly one session however many requests race on it; a malformed
// cookie from another app on the parent domain does not take the API down; an
// unexpected throw is logged, not echoed; the cron clears dead sign-in rows.
//
//   node test/auth.mjs
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { parseCookies, sameOrigin, sign } from "../src/lib.js";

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
  ASSETS: { fetch: async () => new Response("asset") },
};

// Resend is the only outbound call on these paths; capture instead of sending.
const sent = [];
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), body: JSON.parse(init.body) });
  return new Response(JSON.stringify({ id: "em_" + sent.length }), { status: 200 });
};
const quiet = console.error; const logged = [];
console.error = (...a) => logged.push(a.join(" "));

const call = (path, { method = "GET", headers = {}, body } = {}) =>
  worker.fetch(new Request(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil() {} });

// A signed-in account to aim the cross-origin requests at.
db.prepare("INSERT INTO users (id,email,created_at) VALUES ('u1','owner@example.com',1)").run();
db.prepare("INSERT INTO businesses (id,user_id,biz_name,is_default,created_at) VALUES ('b1','u1','Acme',1,1)").run();
db.prepare("INSERT INTO sessions (id,user_id,created_at,expires_at) VALUES ('sid1','u1',1,?)").run(Date.now() + 60_000);
const cookie = "inv_session=" + encodeURIComponent(await sign("sid1", env.AUTH_SIGNING_KEY));
const invoice = { number: "INV-1", clName: "Priya", items: [{ description: "Work", qty: 1, rate: 100 }] };
const count = (t) => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;

// ── origin check ───────────────────────────────────────────────────
{
  const req = (h) => new Request(BASE + "/api/invoices", { method: "POST", headers: h });
  const u = new URL(BASE + "/api/invoices");
  check("origin: our own origin passes", sameOrigin(req({ origin: BASE }), env, u));
  check("origin: a sibling subdomain is refused", !sameOrigin(req({ origin: "https://other.example.com" }), env, u));
  check("origin: a look-alike prefix is refused", !sameOrigin(req({ origin: BASE + ".evil.test" }), env, u));
  check("origin: 'null' is refused", !sameOrigin(req({ origin: "null" }), env, u));
  check("origin: no Origin, Sec-Fetch-Site same-site is refused", !sameOrigin(req({ "sec-fetch-site": "same-site" }), env, u));
  check("origin: no Origin, Sec-Fetch-Site same-origin passes", sameOrigin(req({ "sec-fetch-site": "same-origin" }), env, u));
  check("origin: neither header (not a browser) passes", sameOrigin(req({}), env, u));

  let r = await call("/api/invoices", { method: "POST", headers: { cookie, origin: "https://other.example.com", "content-type": "text/plain" }, body: invoice });
  check("cross-origin POST with the session cookie: 403, nothing written", r.status === 403 && count("invoices") === 0, `${r.status}`);
  r = await call("/api/auth/logout", { method: "POST", headers: { cookie, origin: "https://other.example.com" } });
  check("cross-origin logout: 403, session kept", r.status === 403 && count("sessions") === 1, `${r.status}`);
  r = await call("/api/invoices", { method: "POST", headers: { cookie, origin: BASE }, body: invoice });
  const made = await r.json();
  check("same-origin POST still saves", r.status === 200 && made.ok && count("invoices") === 1, `${r.status}`);
  r = await call("/api/invoices/" + made.id, { method: "DELETE", headers: { cookie, origin: "https://other.example.com" } });
  check("cross-origin DELETE: 403, invoice kept", r.status === 403 && count("invoices") === 1, `${r.status}`);
  r = await call("/api/invoices", { headers: { cookie, origin: "https://other.example.com" } });
  check("a GET is not subject to the check", r.status === 200);
  // Signature-authorised service routes sit above it and must not be caught.
  r = await call("/api/ingest/order", { method: "POST", headers: { origin: "https://shop.example.com" }, body: {} });
  check("service routes are untouched by the origin check", r.status !== 403 && !(await r.text()).includes("cross-origin"), `${r.status}`);
  r = await call("/api/pay/start", { method: "POST", headers: { origin: "https://elsewhere.example.com" }, body: {} });
  check("token/public pay routes are untouched by it too", r.status !== 403, `${r.status}`);
}

// ── cookies ────────────────────────────────────────────────────────
{
  const c = parseCookies(new Request(BASE, { headers: { cookie: "other=50%; a=b%20c; inv_session=x.y" } }));
  check("cookies: a malformed value is kept raw, the rest still parse", c.other === "50%" && c.a === "b c" && c.inv_session === "x.y", JSON.stringify(c));
  const r = await call("/api/me", { headers: { cookie: "tracker=100%; " + cookie } });
  const me = await r.json();
  check("cookies: another app's bad cookie does not break the session", r.status === 200 && me.user?.email === "owner@example.com", `${r.status}`);
}

// ── sign-in links ──────────────────────────────────────────────────
const ask = (email) => call("/api/auth/request", { method: "POST", headers: { origin: BASE }, body: { email } });
{
  sent.length = 0;
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await ask("New@Example.com")).status);
  check("links: three per address, the fourth is 429", codes.join() === "200,200,200,429", codes.join());
  check("links: the refused request sent no email and stored no token", sent.length === 3 && count("login_tokens") === 3);
  check("links: another address is not affected", (await ask("second@example.com")).status === 200);

  // A send that fails must not use up one of the address's three.
  {
    const real = globalThis.fetch;
    globalThis.fetch = async () => new Response("provider down", { status: 500 });
    const codes2 = [];
    for (let i = 0; i < 4; i++) codes2.push((await ask("unlucky@example.com")).status);
    globalThis.fetch = real;
    check("links: failed sends leave no token and never lock the address", codes2.join() === "502,502,502,502" &&
      db.prepare("SELECT COUNT(*) n FROM login_tokens WHERE email='unlucky@example.com'").get().n === 0, codes2.join());
    check("links: …so the next real attempt goes through", (await ask("unlucky@example.com")).status === 200);
  }

  // The provider being unreachable is the same failure, not a crash.
  {
    const real = globalThis.fetch;
    globalThis.fetch = async () => { throw new TypeError("network connection lost"); };
    const r = await ask("offline@example.com");
    globalThis.fetch = real;
    check("links: an unreachable email service is a 502 and leaves no token", r.status === 502 &&
      db.prepare("SELECT COUNT(*) n FROM login_tokens WHERE email='offline@example.com'").get().n === 0, `${r.status}`);
  }

  // Race two requests on one link: exactly one session.
  const token = db.prepare("SELECT token FROM login_tokens WHERE email='new@example.com' LIMIT 1").get().token;
  const before = count("sessions");
  // Opening the link signs nobody in and spends nothing: scanners and link
  // previews fetch every URL in an email, and that used to use the link up.
  const confirmPost = (tok, headers = { origin: BASE }) => worker.fetch(new Request(BASE + "/api/auth/verify", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams({ token: tok }).toString() }), env, { waitUntil() {} });
  {
    const s0 = count("sessions");
    const pages = [];
    for (let i = 0; i < 3; i++) pages.push(await call("/api/auth/verify?token=" + token));
    const html = await pages[2].text();
    check("verify: opening the link (three times, as a scanner would) is a page, not a sign-in",
      pages.every((p) => p.status === 200 && !p.headers.get("set-cookie")) && count("sessions") === s0 &&
      db.prepare("SELECT used_at FROM login_tokens WHERE token=?").get(token).used_at == null);
    check("verify: the page names the account and posts the token back to us",
      html.includes("new@example.com") && html.includes('method="post" action="/api/auth/verify"') && html.includes(`value="${token}"`));
    check("verify: the page is uncacheable, unindexed and leaks no referrer",
      pages[2].headers.get("cache-control") === "no-store" && pages[2].headers.get("referrer-policy") === "same-origin" && /noindex/.test(pages[2].headers.get("x-robots-tag") || ""));
    const x = await confirmPost(token, { origin: "https://other.example.com" });
    check("verify: another site cannot press the button", x.status === 403 && count("sessions") === s0 &&
      db.prepare("SELECT used_at FROM login_tokens WHERE token=?").get(token).used_at == null, `${x.status}`);
    // What a browser sends when a page's referrer policy hides the origin.
    const nul = await confirmPost(token, { origin: "null" });
    check("verify: an opaque origin is refused too", nul.status === 403 && count("sessions") === s0, `${nul.status}`);
    const hostile = await call("/api/auth/verify?token=" + encodeURIComponent('"><script>alert(1)</script>'));
    check("verify: a made-up token is a redirect, and never echoed", hostile.status === 302 && hostile.headers.get("location") === "/?auth=invalid");
  }
  const [a, b] = await Promise.all([confirmPost(token), confirmPost(token)]);
  const locs = [a, b].map((r) => r.headers.get("location")).sort();
  check("verify: two requests racing on one link mint one session", count("sessions") === before + 1 && locs.join() === "/?auth=invalid,/?auth=ok", locs.join());
  check("verify: only the winner gets a cookie", [a, b].filter((r) => r.headers.get("set-cookie")).length === 1);
  check("verify: the address was lowercased into one account", db.prepare("SELECT COUNT(*) n FROM users WHERE email='new@example.com'").get().n === 1);
  check("verify: a used link is refused, as a page and as a post", (await call("/api/auth/verify?token=" + token)).headers.get("location") === "/?auth=invalid" &&
    (await confirmPost(token)).headers.get("location") === "/?auth=invalid");
  {
    // The dashboard's own JSON shape works too, and a JSON post from elsewhere does not.
    await ask("json@example.com");
    const tk = db.prepare("SELECT token FROM login_tokens WHERE email='json@example.com'").get().token;
    const r2 = await call("/api/auth/verify", { method: "POST", headers: { origin: BASE }, body: { token: tk } });
    check("verify: a same-origin JSON post signs in as well", r2.status === 303 && r2.headers.get("location") === "/?auth=ok" && !!r2.headers.get("set-cookie"), `${r2.status}`);
    const r3 = await call("/api/auth/verify", { method: "POST", headers: { origin: BASE }, body: {} });
    check("verify: a post with no token is refused", r3.headers.get("location") === "/?auth=invalid" && !r3.headers.get("set-cookie"));
  }

  // The overall ceiling: 40 an hour across every address.
  db.exec("DELETE FROM login_tokens");
  const t = Date.now();
  const ins = db.prepare("INSERT INTO login_tokens (token,email,created_at,expires_at) VALUES (?,?,?,?)");
  for (let i = 0; i < 39; i++) ins.run("t" + i, `x${i}@example.com`, t - 1000, t + 1000);
  check("links: under the overall ceiling a new address is served", (await ask("fresh@example.com")).status === 200);
  const r = await ask("fresh2@example.com");
  check("links: at the overall ceiling the next is 429 with Retry-After", r.status === 429 && r.headers.get("retry-after") === "900", `${r.status}`);
  db.exec("UPDATE login_tokens SET created_at = created_at - 3700000");
  check("links: the ceiling lifts once the hour has passed", (await ask("fresh2@example.com")).status === 200);
}

// ── access policy ──────────────────────────────────────────────────
// ACCESS_MODE governs who may sign in. The OAuth callback always applied it;
// the magic link has to as well, or "owners only" is only for OAuth.
{
  db.exec("DELETE FROM login_tokens");
  const strict = { ...env, ACCESS_MODE: "owners", OWNER_EMAILS: "owner@example.com" };
  const askAs = (e, email) => worker.fetch(new Request(BASE + "/api/auth/request",
    { method: "POST", headers: { origin: BASE }, body: JSON.stringify({ email }) }), e, { waitUntil() {} });
  sent.length = 0;
  let r = await askAs(strict, "stranger@example.com");
  check("policy: owners-only refuses a stranger's magic link", r.status === 403 && sent.length === 0 && count("login_tokens") === 0, `${r.status}`);
  r = await askAs(strict, "Owner@Example.com");
  check("policy: owners-only still serves an owner", r.status === 200 && sent.length === 1, `${r.status}`);
  r = await askAs({ ...env, ACCESS_MODE: "public" }, "anyone@example.com");
  check("policy: public mode serves anyone, as before", r.status === 200, `${r.status}`);

  // A link sent while the site was open, opened after it was restricted.
  const t = Date.now(), usersBefore = count("users"), sessionsBefore = count("sessions");
  db.prepare("INSERT INTO login_tokens (token,email,created_at,expires_at) VALUES ('early','stranger@example.com',?,?)").run(t, t + 60_000);
  r = await worker.fetch(new Request(BASE + "/api/auth/verify", { method: "POST",
    headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: "token=early" }), strict, { waitUntil() {} });
  check("policy: a link issued before the restriction creates no account and no session",
    r.headers.get("location") === "/?auth=denied" && !r.headers.get("set-cookie") &&
    count("users") === usersBefore && count("sessions") === sessionsBefore, r.headers.get("location"));

  // Valid JSON that is not an object is an ordinary 400, not a 500.
  for (const raw of ["null", "[1]", "7", '{"email":5}']) {
    r = await worker.fetch(new Request(BASE + "/api/auth/request", { method: "POST", headers: { origin: BASE }, body: raw }), env, { waitUntil() {} });
    check(`body: ${raw} is a 400`, r.status === 400, `${r.status}`);
  }
  db.exec("DELETE FROM login_tokens");
}

// ── HEAD on the Worker's own pages ─────────────────────────────────
{
  let r = await call("/i/not-a-real-token", { method: "HEAD" });
  check("head: a share link answers HEAD itself (was handed to the static assets)", r.status === 404 && r.headers.get("x-robots-tag") === "noindex, nofollow", `${r.status}`);
  r = await call("/pay", { method: "HEAD" });
  check("head: /pay answers HEAD like GET", r.status === 200 && /text\/html/.test(r.headers.get("content-type") || ""), `${r.status}`);
}

// ── errors ─────────────────────────────────────────────────────────
{
  logged.length = 0;
  const broken = { ...env, DB: { prepare() { throw new Error("D1_ERROR: no such column: secret_col"); } } };
  const r = await worker.fetch(new Request(BASE + "/api/me", { headers: { cookie } }), broken, { waitUntil() {} });
  const body = await r.text();
  check("errors: a throw is a bare 500, the detail stays out of the response", r.status === 500 && !body.includes("secret_col") && !body.includes("D1_ERROR"), body);
  check("errors: the detail is logged", logged.some((l) => l.includes("secret_col") && l.includes("/api/me")));
  const tok = "0123456789abcdef0123456789abcdef";
  await worker.fetch(new Request(`${BASE}/u/${tok}`), broken, { waitUntil() {} });
  check("errors: a share token in the path is masked in the log", !logged.some((l) => l.includes(tok)) && logged.some((l) => l.includes("/u/<token>")));
}

// ── response headers ───────────────────────────────────────────────
{
  let r = await call("/api/me");
  check("headers: an API answer is nosniff, unframeable and never cached",
    r.headers.get("x-content-type-options") === "nosniff" && r.headers.get("cache-control") === "no-store" &&
    r.headers.get("x-frame-options") === "SAMEORIGIN" && /frame-ancestors 'self'/.test(r.headers.get("content-security-policy") || ""));
  r = await call("/api/auth/providers");
  check("headers: a handler's own cache-control is kept", r.headers.get("cache-control") === "max-age=300" && r.headers.get("x-content-type-options") === "nosniff");
  r = await call("/i/not-a-real-token");
  check("headers: a share page keeps the path out of cross-site referrers", r.status === 404 && r.headers.get("referrer-policy") === "strict-origin-when-cross-origin" && r.headers.get("x-robots-tag") === "noindex, nofollow");
  r = await call("/api/auth/verify?token=nope");
  check("headers: a redirect still redirects", r.status === 302 && r.headers.get("location") === "/?auth=invalid" && r.headers.get("x-content-type-options") === "nosniff");
  const asset = new Response("asset");
  r = await worker.fetch(new Request(BASE + "/styles.css"), { ...env, ASSETS: { fetch: async () => asset } }, { waitUntil() {} });
  check("headers: a static file is handed back untouched (public/_headers covers it)", r === asset);
  const rules = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");
  check("headers: the static rules carry a CSP, nosniff and a frame rule",
    /^\/\*$/m.test(rules) && /^\s+Content-Security-Policy: .*frame-ancestors 'self'/m.test(rules) && /^\s+X-Content-Type-Options: nosniff$/m.test(rules));
}

// ── cron sweep ─────────────────────────────────────────────────────
{
  const t = Date.now(), day = 24 * 60 * 60 * 1000;
  db.exec("DELETE FROM login_tokens");
  db.prepare("INSERT INTO sessions (id,user_id,created_at,expires_at) VALUES ('dead','u1',1,?)").run(t - 1000);
  const ins = db.prepare("INSERT INTO login_tokens (token,email,created_at,expires_at) VALUES (?,?,?,?)");
  ins.run("old", "a@example.com", t - 3 * day, t - 2 * day);
  ins.run("lapsed-today", "a@example.com", t - 3600_000, t - 1800_000);
  ins.run("live", "a@example.com", t, t + 900_000);
  // Only the auth sweep is under test; the other two cron jobs get an env that
  // gives them nothing to do and are allowed to fail quietly.
  const jobs = [];
  await worker.scheduled({}, env, { waitUntil: (p) => jobs.push(Promise.resolve(p).catch(() => {})) });
  await Promise.all(jobs);
  const left = db.prepare("SELECT token FROM login_tokens ORDER BY token").all().map((r) => r.token).join();
  check("sweep: expired sessions go, live ones stay", !db.prepare("SELECT 1 FROM sessions WHERE id='dead'").get() && !!db.prepare("SELECT 1 FROM sessions WHERE id='sid1'").get());
  check("sweep: links a day past expiry go, recent ones stay", left === "lapsed-today,live", left);
}

console.error = quiet;
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
