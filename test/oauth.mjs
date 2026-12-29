// The OAuth callback: who the broker's relay signs in.
//
// Accounts are matched by email, so an email the provider has NOT verified
// must never open one - the relay carries that flag and the site has to act
// on it. Also pinned: the ordinary verified sign-in, and the nonce binding.
//
//   node test/oauth.mjs
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { signRelay, signToken } from "@aswincloud/auth";
import worker from "../src/index.js";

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
const env = {
  DB: D1, APP_BASE_URL: BASE, ASSETS: { fetch: async () => new Response("asset") },
  SESSION_SECRET: "test-session-secret-0123456789abcdef", RELAY_SECRET: "test-relay-secret-0123456789abcdef",
  AUTH_BROKER_URL: "https://auth.example.com",
};
db.prepare("INSERT INTO users (id,email,created_at) VALUES ('owner','owner@example.com',1)").run();

const callback = async (claims, { nonce = "n-1", cookieNonce = nonce } = {}) => {
  const relay = await signRelay(env.RELAY_SECRET, { provider: "github", nonce, ...claims });
  const tok = await signToken(env.SESSION_SECRET, cookieNonce, "broker_nonce", 600);
  return worker.fetch(new Request(`${BASE}/api/auth/oauth/github/callback?relay=${encodeURIComponent(relay)}`,
    { headers: { cookie: "inv_oauth_nonce=" + encodeURIComponent(tok) }, redirect: "manual" }), env, { waitUntil() {} });
};
const sessions = () => db.prepare("SELECT COUNT(*) n FROM sessions").get().n;
const signedIn = (r) => (r.headers.get("set-cookie") || "").includes("inv_session=");

{
  const r = await callback({ email: "owner@example.com", providerUserId: "gh-1" });
  check("a verified email signs in to its account", r.status === 302 && r.headers.get("location") === "/?auth=ok" && sessions() === 1,
    `${r.status} ${r.headers.get("location")}`);
  check("…linked to the existing user, not a new one", db.prepare("SELECT user_id FROM oauth_identities WHERE provider_user_id='gh-1'").get()?.user_id === "owner"
    && db.prepare("SELECT COUNT(*) n FROM users").get().n === 1);
}
{
  const before = sessions();
  const r = await callback({ email: "owner@example.com", providerUserId: "gh-evil", emailVerified: false });
  check("an UNVERIFIED email is refused", r.status === 302 && r.headers.get("location") === "/?auth=oauth_unverified", `${r.status} ${r.headers.get("location")}`);
  check("…no session, no identity linked to the owner", sessions() === before && !signedIn(r)
    && !db.prepare("SELECT 1 FROM oauth_identities WHERE provider_user_id='gh-evil'").get());
  const r2 = await callback({ email: "stranger@example.com", providerUserId: "gh-new", emailVerified: false });
  check("…and none creates an account either", r2.headers.get("location") === "/?auth=oauth_unverified"
    && !db.prepare("SELECT 1 FROM users WHERE email='stranger@example.com'").get());
}
{
  const before = sessions();
  const r = await callback({ email: "owner@example.com", providerUserId: "gh-1" }, { nonce: "n-2", cookieNonce: "other" });
  check("a relay whose nonce is not this browser's is refused", r.headers.get("location") === "/?auth=oauth_state" && sessions() === before, r.headers.get("location"));
}

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
