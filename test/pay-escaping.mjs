// The public pay page embeds invoice details inside a <script> block.
//
// JSON.stringify escapes quotes but NOT `</`, so a value containing
// "</script>" closes the block early and everything after it parses as HTML —
// script execution on a page shown to a paying client.
//
// This is reachable by someone who is not the invoice owner: client_name on a
// shop-raised invoice comes straight from `customer.name` at checkout
// (src/ingest.js). So it is a regression test, not a theoretical one.

import { sharePage } from "../src/pay.js";

const HOSTILE = '</script><script>window.__pwned=1</script>';

// Minimal fakes: sharePage only needs DB.prepare().bind().first()/.all().
function fakeEnv(inv, items) {
  return {
    PAY_ENABLED: "true",
    RAZORPAY_KEY_ID: "rzp_test_x",
    RAZORPAY_KEY_SECRET: "s",
    APP_BASE_URL: "https://example.test",
    DB: {
      prepare(sql) {
        return {
          bind() {
            return {
              first: async () => (sql.includes("FROM invoices i") ? inv : null),
              all: async () => ({ results: items }),
            };
          },
        };
      },
    },
  };
}

const inv = {
  id: "inv1", number: `INV-1${HOSTILE}`, currency: "₹", status: "UNPAID",
  tax_mode: "none", tax_rate: 0,
  client_name: HOSTILE, client_email: "a@b.co",
  biz_name: `Acme${HOSTILE}`, biz_logo: "",
};
const items = [{ description: "Widget", qty: 1, rate: 500 }];

const res = await sharePage(fakeEnv(inv, items), "a".repeat(32));
const html = await res.text();

let failed = 0;
const check = (label, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? "   " + detail : ""}`);
  if (!cond) failed++;
};

check("page rendered", res.status === 200 && html.includes("<script>"));

// The ONLY </script> tags in the document must be the three real ones that
// close the Checkout include, the Pay block and the UPI QR block (2026-10-07).
// One more means a value broke out.
const closers = (html.match(/<\/script>/gi) || []).length;
check("no injected </script>", closers === 3, `found ${closers}, expected 3`);

check("hostile string is escaped in the script block",
  html.includes("\\u003c/script") || !html.includes(`${HOSTILE}`) ,
  "");

// The escaped form must still decode back to the original — escaping that
// mangles the client's name would be a different bug.
const m = html.match(/var CFG = (\{.*?\});/s);
check("CFG parses", Boolean(m));
if (m) {
  // eslint-disable-next-line no-eval — this is exactly what the browser does.
  const cfg = JSON.parse(m[1].replace(/\\u003c/g, "<"));
  check("client name round-trips intact", cfg.prefill.name === HOSTILE,
    JSON.stringify(cfg.prefill.name).slice(0, 60));
  check("business name round-trips intact", cfg.name === `Acme${HOSTILE}`);
}

// And the HTML-context interpolations (title, button label) must be escaped too.
check("title is HTML-escaped", !/<title>[^<]*<script>/i.test(html));


// ── The currency symbol and the shop link ───────────────────────────────────
//
// Both are owner-typed and both reach the public page and the invoice email.
// The symbol is free text on the API (the form's dropdown is only a default),
// and an href needs its SCHEME checked, not just its characters escaped.
{
  const MARK = '<img src=x onerror=window.__pwned=1>';
  const res2 = await sharePage(fakeEnv(
    { ...inv, number: "INV-2", client_name: "Priya", biz_name: "Acme", currency: MARK,
      qr_url: "javascript:window.__pwned=1", qr_caption: "Shop" }, items), "b".repeat(32));
  const page = await res2.text();
  check("currency page rendered", res2.status === 200 && page.includes("INV-2"));
  check("a hostile currency symbol never reaches the page as markup", !page.includes(MARK));
  check("…and is shown escaped instead", page.includes("&lt;img src=x onerror=window.__pwned=1&gt;"));
  check("a non-web shop link is printed, not linked", !/href="\s*javascript:/i.test(page) && page.includes("javascript:window.__pwned=1"));

  const { renderInvoiceEmail } = await import("../src/invoice-html.js");
  const mail = renderInvoiceEmail({ ...inv, number: "INV-3", biz_name: "Acme", client_name: "Priya", currency: MARK,
    qr_url: " https://shop.example/x?a=1&b=2 " }, items, {});
  check("email: the currency symbol is escaped too", !mail.includes(MARK));
  check("email: a web shop link is still a link", mail.includes('href="https://shop.example/x?a=1&amp;b=2"'));
  const ok = renderInvoiceEmail({ ...inv, number: "INV-4", biz_name: "Acme", client_name: "Priya", currency: "₹" }, items, {});
  check("email: an ordinary symbol renders as before", ok.includes("₹ 500.00"));
}

// ── /pay: the business name inside the page's own script ────────────────────
//
// It was HTML-escaped and dropped into a single-quoted JS string. HTML escaping
// does nothing for an apostrophe, so a business called "Aswin's Prints" was a
// syntax error in the script - the submit handler never attached and nobody
// could pay from the page.
{
  const { payLinkPage } = await import("../src/paylink.js");
  const page = async (bizName) => {
    const env = {
      INVOICE_OWNER_EMAIL: "o@example.com", PAY_ENABLED: "true", PAYLINK_ENABLED: "true", RAZORPAY_KEY_ID: "rzp_test_x", RAZORPAY_KEY_SECRET: "s",
      DB: { prepare: (sql) => ({ bind: () => ({
        first: async () => (sql.includes("FROM users") ? { id: "u1" } : sql.includes("FROM businesses") ? { id: "b1", biz_name: bizName } : null),
        all: async () => ({ results: [] }),
      }) }) },
    };
    return (await payLinkPage(env)).text();
  };
  // The page's inline script bodies, found by plain string search (any case)
  // rather than a tag-matching regex.
  const inline = (html) => {
    const low = html.toLowerCase(), out = [];
    for (let at = low.indexOf("<script>"); at !== -1; at = low.indexOf("<script>", at + 1)) {
      const end = low.indexOf("</script", at);
      if (end === -1) break;
      out.push(html.slice(at + "<script>".length, end));
    }
    return out;
  };
  const compiles = (src) => { try { new Function(src); return true; } catch { return false; } };

  for (const name of ["Aswin's Prints", "Back\\slash & Co\\", 'Quote "Works"', `Acme${HOSTILE}`, "Line Sep"]) {
    const html = await page(name);
    const scripts = inline(html);
    check(`/pay script still parses for a business named ${JSON.stringify(name)}`,
      scripts.length > 0 && scripts.every(compiles), `${scripts.length} inline script(s)`);
    check(`…and the name cannot close the script block`, !html.includes("<script>window.__pwned"));
  }
  const plain = await page("AswinCloud");
  check("/pay: an ordinary name is embedded as a JS string", plain.includes('name:o.business||"AswinCloud"'));
}

console.log(failed ? `\n${failed} FAILED` : "\nall pass");
process.exit(failed ? 1 : 0);
