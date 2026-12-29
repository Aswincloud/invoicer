// Amount in words, dates, and place of supply.
//
// Words on an invoice are the check against a figure being altered after issue,
// so getting the Indian grouping right matters: 1234567 is "Twelve Lakh Thirty
// Four Thousand...", never "One Million...".

import { numberToWords, amountInWords, fmtDate, placeOfSupply, computeTotals, plain } from "../src/invoice-html.js";

let failed = 0;
const eq = (label, got, want) => {
  const ok = got === want;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) { console.log(`        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`); failed++; }
};

console.log("— Indian grouping —");
eq("0", numberToWords(0), "Zero");
eq("7", numberToWords(7), "Seven");
eq("15 (teen)", numberToWords(15), "Fifteen");
eq("40", numberToWords(40), "Forty");
eq("68", numberToWords(68), "Sixty Eight");
eq("100", numberToWords(100), "One Hundred");
eq("6868", numberToWords(6868), "Six Thousand Eight Hundred Sixty Eight");
eq("100000 is a lakh", numberToWords(100000), "One Lakh");
eq("1234567 uses lakh, not million", numberToWords(1234567),
  "Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven");
eq("10000000 is a crore", numberToWords(10000000), "One Crore");
eq("crore above 999 recurses", numberToWords(12000000000),
  "One Thousand Two Hundred Crore");

console.log("\n— the invoice line —");
eq("whole rupees", amountInWords(6868, "₹"),
  "Rupees Six Thousand Eight Hundred Sixty Eight Only");
eq("with paise", amountInWords(6867.6, "₹"),
  "Rupees Six Thousand Eight Hundred Sixty Seven and Sixty Paise Only");
eq("half a paisa does not become Zero Paise", amountInWords(500.004, "₹"),
  "Rupees Five Hundred Only");
eq("rounds paise properly", amountInWords(99.999, "₹"),
  "Rupees One Hundred Only");
eq("non-₹ gets nothing", amountInWords(500, "$"), "");
eq("negative", amountInWords(-50, "₹"), "Minus Rupees Fifty Only");

console.log("\n— dates —");
eq("stored ISO date", fmtDate("2026-08-12"), "12 Aug 2026");
eq("single-digit day loses its zero", fmtDate("2026-01-05"), "5 Jan 2026");
eq("epoch ms", fmtDate(Date.UTC(2026, 7, 11, 8, 29)), "11 Aug 2026");
// An instant is dated where the business is, not in UTC: 01:00 IST on the 12th
// is 19:30 UTC on the 11th, and used to print as the 11th under "Paid".
eq("epoch ms after midnight in India is that day", fmtDate(Date.UTC(2026, 7, 11, 19, 30)), "12 Aug 2026");
eq("31 Mar 23:30 UTC is 1 Apr at the business", fmtDate(Date.UTC(2026, 2, 31, 23, 30)), "1 Apr 2026");
eq("another zone can be asked for", fmtDate(Date.UTC(2026, 7, 11, 19, 30), "UTC"), "11 Aug 2026");
eq("empty stays empty", fmtDate(""), "");
eq("null stays empty", fmtDate(null), "");
// The trap: new Date("2026-08-12") is UTC midnight, so a local-time format
// prints the 11th anywhere west of Greenwich. Must not depend on the zone.
const beforeTZ = process.env.TZ;
process.env.TZ = "America/Los_Angeles";
eq("no timezone shift on a stored date", fmtDate("2026-08-12"), "12 Aug 2026");
process.env.TZ = beforeTZ;

console.log("\n— place of supply —");
eq("Karnataka", placeOfSupply({ client_gst: "29AABCU9603R1ZM" }), "Karnataka (29)");
eq("Puducherry", placeOfSupply({ client_gst: "34ABCDE1234F1Z9" }), "Puducherry (34)");
eq("leading-zero state code", placeOfSupply({ client_gst: "07AAACX1234A1Z5" }), "Delhi (07)");
eq("no GSTIN invents nothing", placeOfSupply({ client_gst: "" }), "");
eq("junk invents nothing", placeOfSupply({ client_gst: "not-a-gstin" }), "");
eq("unknown code invents nothing", placeOfSupply({ client_gst: "99AAAAA0000A1Z5" }), "");

// The figure, the words and the amount charged are all read off one total.
// Left as a raw float (round-off unticked), each rounded it differently: 1.90
// at 5% is 1.995, which printed "1.99" beside "Rupees Two Only".
{
  const total = (rate, pct, over = {}) =>
    computeTotals({ tax_mode: "gst", tax_rate: pct, discount_pct: 0, round_off: 0, ...over }, [{ qty: 1, rate }]).total;
  eq("a total is settled to paise", total(1.90, 5), 2);
  eq("…so the figure and the words agree", [plain("₹", total(1.90, 5)), amountInWords(total(1.90, 5), "₹")].join(" / "), "2.00 / Rupees Two Only");
  eq("an ordinary total is untouched", total(100, 18), 118);
  let off = 0;
  for (let p = 100; p <= 200000; p += 5) for (const pct of [5, 12, 18, 28]) {
    const t = total(p / 100, pct);
    const figure = Math.round(Number(plain("₹", t).replace(/,/g, "")) * 100);   // as printed
    const charged = Math.round(t * 100);                                         // paise(), as in pay.js
    if (figure !== charged || Math.abs(t * 100 - charged) > 1e-6) off++;
  }
  eq("no price from 1.00 to 2,000.00 at 5/12/18/28% prints a figure that differs from the amount charged", off, 0);
  eq("round-off still lands on a whole rupee", total(1.90, 5, { round_off: 1 }), 2);
}

console.log(failed ? `\n${failed} FAILED` : "\nall pass");
process.exit(failed ? 1 : 0);
