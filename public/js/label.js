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

   What it says, top to bottom: FROM (the business), the order ID, then TO —
   the client's name, full address and mobile in the largest type that fits.
   Nothing else: no prices, contents or payment status. */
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
  return {
    name, addr, phone: fld("clPhone"), number: fld("invNo"),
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

  // ── FROM (top) ── every line kept, a return address missing its PIN is no
  // use; the type shrinks, and a business address too long is refused.
  const from = d.from;
  // The name is wrapped at its own (larger) size, the rest at fs; the first
  // size whose wrapped lines fit wins. `fit` records an actual fit, so the
  // loop running out can never be mistaken for one.
  let fit = null;
  for(let fs = 28; fs >= 18 && !fit; fs -= 2){
    font(fs + 4, 800); const nameL = labelLines(ctx, from.name, W);
    font(fs, 700); const restL = [...labelLines(ctx, from.addr, W), ...(from.phone ? ["Ph: " + from.phone] : [])];
    const h = nameL.length * (fs + 11) + restL.length * (fs + 7);
    if(h <= 260) fit = { fs, nameL, restL };
  }
  if(!fit) throw new Error("The business name and address are too long to fit on a 4×6 label. Shorten them in Business details and try again.");
  let y = M;
  font(26, 800); text("FROM", M, y); y += 36;
  font(fit.fs + 4, 800); for(const l of fit.nameL){ text(l, M, y); y += fit.fs + 11; }
  font(fit.fs, 700); for(const l of fit.restL){ text(l, M, y); y += fit.fs + 7; }

  // ── order ID ──
  y += 14;
  ctx.fillRect(M, y, W, 4); y += 20;
  font(30, 700); text("ORDER", M, y);
  const numRoom = W - 130, num = d.number || "—";
  let ns = 44;
  for(; ns > 22; ns -= 2){ font(ns, 800); if(ctx.measureText(num).width <= numRoom) break; }
  font(ns, 800);
  if(ctx.measureText(num).width > numRoom) throw new Error("The invoice number is too long to fit on the label.");
  text(num, M + 130, y + (44 - ns) / 2 - 8);
  y += 60;

  // ── TO (bottom, the rest of the label) ──
  ctx.fillRect(M, y, W, 62);
  ctx.fillStyle = "#fff"; font(40, 800); text("SHIP TO", M + 18, y + 12);
  ctx.fillStyle = "#000";
  y += 62 + 22;
  // The largest size at which ALL of name, address and mobile fit. Nothing is
  // ever cut off — a courier cannot deliver to half an address — so if even
  // the smallest size does not fit, the label is refused with a reason.
  const room = LABEL_H - M - y;
  let size = 56, layout = null;
  for(; size >= 20; size -= 2){
    font(Math.round(size * 1.3), 800);
    const nameLines = labelLines(ctx, d.name, W);
    font(size, 700);
    const addrLines = labelLines(ctx, d.addr, W);
    const lh = Math.round(size * 1.22), nlh = Math.round(size * 1.3 * 1.18);
    const h = nameLines.length * nlh + 10 + addrLines.length * lh + (d.phone ? 14 + lh : 0);
    if(h <= room){ layout = { nameLines, addrLines, lh, nlh }; break; }
  }
  if(!layout) throw new Error("The name and address are too long to fit on a 4×6 label. Shorten the address (it prints exactly as typed) and try again.");
  font(Math.round(size * 1.3), 800);
  for(const l of layout.nameLines){ text(l, M, y); y += layout.nlh; }
  y += 10;
  font(size, 700);
  for(const l of layout.addrLines){ text(l, M, y); y += layout.lh; }
  if(d.phone){ y += 14; font(size, 800); text("Ph: " + d.phone, M, y); }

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
