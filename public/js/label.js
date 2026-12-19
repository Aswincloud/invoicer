/* label.js — the 4x6 shipping label (Helett H30C Lite, 203 dpi, TSPL).
   Part of the client; loaded after export.js (see core.js for the order).
   Shares the global scope with the other parts.

   Drawn on a canvas at the printer's own resolution — 812 x 1218 dots — so
   every glyph lands on whole dots, then cut to pure black/white (no dithering:
   text must stay solid on a thermal head). "Print label" sends that 1-bit
   bitmap through /api/print/label to the relay on the office LAN, which wraps
   it in TSPL and queues it on the label printer, the same way ~/awb prints
   Amazon/Flipkart labels. "Shipping label" in the Download menu saves the same
   picture as a 4x6 PDF, for a check before printing or as a fallback.

   What it says: who it goes to (name, address, PIN in large type, mobile),
   which order (invoice no., date, contents), PREPAID when the invoice is paid,
   and who it is from. No prices: a label is read by everyone who handles the
   parcel. */
"use strict";

const LABEL_W = 812, LABEL_H = 1218;   // 4 x 6 in at 203 dpi
const LABEL_FONT = 'Arial, "Helvetica Neue", Helvetica, sans-serif';

function labelLines(ctx, text, maxW){
  // Word-wrap one paragraph; a single word wider than the box is cut by letters.
  const out = [];
  for(const para of String(text || "").split(/\r?\n/)){
    let line = "";
    for(const word of para.split(/\s+/).filter(Boolean)){
      const next = line ? line + " " + word : word;
      if(ctx.measureText(next).width <= maxW){ line = next; continue; }
      if(line) out.push(line);
      line = word;
      while(ctx.measureText(line).width > maxW && line.length > 1){
        let k = line.length - 1;
        while(k > 1 && ctx.measureText(line.slice(0, k)).width > maxW) k--;
        out.push(line.slice(0, k)); line = line.slice(k);
      }
    }
    if(line) out.push(line);
  }
  return out;
}

/* The fields the label needs, from the editor. null + a reason when the
   invoice has no one to ship to. */
function labelData(){
  const name = fld("clName"), addr = $("clAddr").value.trim();
  if(!name || !addr) return { why: "Add the client's name and address first — the label is printed from them." };
  // The large PIN box only when the address holds exactly one PIN-shaped
  // number: with two ("… 560001, Landmark 123456") guessing could put the wrong
  // one in the biggest type on the label. The full address prints either way.
  const pins = [...new Set((addr.match(/\b[1-9]\d{2}\s?\d{3}\b/g) || []).map((x) => x.replace(/\s/g, "")))];
  const pin = pins.length === 1 ? pins[0] : "";
  // Counted from the described rows only: an untouched editor row (qty 1,
  // rate 0) is not something in the box.
  const items = readItems().filter((i) => i.desc);
  const units = itemUnits(items);
  let contents = items.map((i) => i.desc).join(", ");
  if(contents.length > 90) contents = contents.slice(0, 87).trimEnd() + "…";
  return {
    name, addr, pin, phone: fld("clPhone"),
    number: fld("invNo"), date: fld("issueDate") ? fmtDate(fld("issueDate")) : "",
    contents, units, paid: fld("status").toUpperCase() === "PAID",
    from: { name: fld("bizName"), addr: $("bizAddr").value.trim(), phone: fld("bizPhone") },
  };
}

/* Draw the label onto a fresh canvas. Returns the canvas (white background,
   black ink, already thresholded to pure black/white). */
function drawLabel(d){
  const cv = document.createElement("canvas");
  cv.width = LABEL_W; cv.height = LABEL_H;
  const ctx = cv.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, LABEL_W, LABEL_H);
  ctx.fillStyle = "#000"; ctx.strokeStyle = "#000"; ctx.textBaseline = "top";
  const M = 28, W = LABEL_W - 2 * M;
  const font = (px, weight = 700) => { ctx.font = `${weight} ${px}px ${LABEL_FONT}`; };
  const text = (s, x, y) => ctx.fillText(s, x, y);
  const rule = (y, h = 6) => ctx.fillRect(M, y, W, h);

  // Bottom-up: the FROM block and the order block have fixed sizes; the
  // address gets whatever is left and shrinks its type until it fits.
  // FROM keeps every line too — a return address missing its PIN is no use.
  const from = d.from;
  let fs = 26, fromLines = [];
  for(; fs >= 18; fs -= 2){
    font(fs, 700);
    fromLines = [from.name, ...labelLines(ctx, from.addr, W), from.phone ? "Ph: " + from.phone : ""].filter(Boolean);
    if(fromLines.length * (fs + 6) <= 230) break;
  }
  if(fromLines.length * (fs + 6) > 230) throw new Error("The business address is too long to fit on a 4×6 label. Shorten it in Business details and try again.");
  const fl = fs + 6;
  const fromH = 40 + fromLines.length * fl;
  const fromY = LABEL_H - M - fromH;
  const orderH = 190;
  const orderY = fromY - 24 - orderH;

  // ── SHIP TO band ──
  let y = M;
  ctx.fillRect(M, y, W, 62);
  ctx.fillStyle = "#fff"; font(40, 800); text("SHIP TO", M + 18, y + 12);
  if(d.paid){ font(40, 800); const t = "PREPAID"; text(t, M + W - 18 - ctx.measureText(t).width, y + 12); }
  ctx.fillStyle = "#000";
  y += 62 + 22;

  // Name, address, PIN and phone: the largest size at which ALL of it fits
  // above the order block. Nothing is ever cut off — a courier cannot deliver
  // to half an address — so if even the smallest size does not fit, the label
  // is refused with a reason instead of printed short.
  const room = orderY - 24 - y;
  let size = 46, layout = null;
  for(; size >= 20; size -= 2){
    font(Math.round(size * 1.35), 800);
    const nameLines = labelLines(ctx, d.name, W);
    font(size, 700);
    const addrLines = labelLines(ctx, d.addr, W);
    const lh = Math.round(size * 1.22), nlh = Math.round(size * 1.35 * 1.18);
    const pinH = d.pin ? Math.round(size * 1.6) + 18 : 0;
    const phoneH = d.phone ? lh + 10 : 0;
    const h = nameLines.length * nlh + 10 + addrLines.length * lh + 14 + pinH + phoneH;
    if(h <= room){ layout = { nameLines, addrLines, lh, nlh, h }; break; }
  }
  if(!layout) throw new Error("The name and address are too long to fit on a 4×6 label. Shorten the address (it prints exactly as typed) and try again.");
  font(Math.round(size * 1.35), 800);
  for(const l of layout.nameLines){ text(l, M, y); y += layout.nlh; }
  y += 10;
  font(size, 700);
  for(const l of layout.addrLines){ text(l, M, y); y += layout.lh; }
  y += 14;
  if(d.pin){
    const ps = Math.round(size * 1.6);
    font(ps, 800);
    const label = "PIN " + d.pin, w = ctx.measureText(label).width + 32;
    ctx.lineWidth = 5; ctx.strokeRect(M + 2.5, y + 2.5, w, ps + 18);
    text(label, M + 16, y + 11);
    y += ps + 18 + 14;
  }
  if(d.phone){ font(size, 800); text("Ph: " + d.phone, M, y); }

  // ── order ──
  rule(orderY, 6);
  let oy = orderY + 22;
  font(30, 700); text("ORDER", M, oy);
  font(30, 700); const dateW = d.date ? ctx.measureText(d.date).width : 0;
  if(d.date) text(d.date, M + W - dateW, oy);
  // The number gets the width between ORDER and the date, shrinking to fit;
  // never drawn over the date or off the label.
  const numRoom = W - 130 - (dateW ? dateW + 24 : 0), num = d.number || "—";
  let ns = 44;
  for(; ns > 22; ns -= 2){ font(ns, 800); if(ctx.measureText(num).width <= numRoom) break; }
  font(ns, 800);
  if(ctx.measureText(num).width > numRoom) throw new Error("The invoice number is too long to fit on the label.");
  text(num, M + 130, oy + (44 - ns) / 2 - 8);
  oy += 62;
  font(30, 700);
  const what = (d.units ? `${fmtUnits(d.units)} item${d.units === 1 ? "" : "s"}` : "") + (d.contents ? (d.units ? ": " : "") + d.contents : "");
  for(const l of labelLines(ctx, what, W).slice(0, 3)){ text(l, M, oy); oy += 36; }

  // ── FROM ──
  rule(fromY - 12, 3);
  let fy = fromY + 6;
  font(26, 800); text("FROM", M, fy); fy += 34;
  fromLines.forEach((l, i) => { font(i === 0 ? fs + 4 : fs, i === 0 ? 800 : 700); text(l, M, fy); fy += fl; });

  // Pure black/white at the printer's own threshold (as ~/awb/app/printer.py).
  const img = ctx.getImageData(0, 0, LABEL_W, LABEL_H), px = img.data;
  for(let i = 0; i < px.length; i += 4){
    const v = (px[i] * 299 + px[i + 1] * 587 + px[i + 2] * 114) / 1000 < 160 ? 0 : 255;
    px[i] = px[i + 1] = px[i + 2] = v; px[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return cv;
}

/* Canvas -> TSPL BITMAP rows: 1 bit per dot, MSB first, 1 = no dot (white),
   0 = black. Width padded to whole bytes. */
function labelBitmap(cv){
  const wb = Math.ceil(cv.width / 8), h = cv.height;
  const px = cv.getContext("2d").getImageData(0, 0, cv.width, h).data;
  const out = new Uint8Array(wb * h).fill(0xff);
  for(let y = 0; y < h; y++)
    for(let x = 0; x < cv.width; x++)
      if(px[(y * cv.width + x) * 4] < 128) out[y * wb + (x >> 3)] &= ~(0x80 >> (x & 7));
  let bin = "";
  for(let i = 0; i < out.length; i += 0x8000) bin += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
  return { widthBytes: wb, height: h, bitmapBase64: btoa(bin) };
}

async function printShippingLabel(){
  await withBusy($("btnLabelPrint"), "Printing…", async (done) => {
    const d = labelData();
    if(d.why){ alert(d.why); return; }
    let bm;
    try{ bm = labelBitmap(drawLabel(d)); }
    catch(e){ alert(e.message || e); return; }
    try{
      await api("/print/label", { method: "POST", body: JSON.stringify({ ...bm, name: d.number || d.name }) });
      done("Label sent ✓");
    }catch(e){
      console.warn("label print failed:", e);
      // The relay may have printed even if its answer never got back (a
      // timeout, a dropped connection), so this cannot promise nothing came
      // out; retrying blindly risks two labels.
      alert("The label may not have printed.\n\n" + (e.message || e) +
            "\n\nCheck the label printer before trying again, so you don't end up with two. " +
            "Download ▾ → Shipping label gives you the PDF.");
    }
  });
}

async function downloadShippingLabel(){
  const d = labelData();
  if(d.why){ alert(d.why); return; }
  const cv = drawLabel(d);                 // throws, with a reason, if it cannot fit
  await ensurePdfLibs();
  const doc = new window.jspdf.jsPDF({ unit: "in", format: [4, 6], orientation: "portrait" });
  doc.addImage(cv.toDataURL("image/png"), "PNG", 0, 0, 4, 6);
  doc.save(`label-${(d.number || d.name).replace(/[^A-Za-z0-9._-]+/g, "-")}.pdf`);
}
