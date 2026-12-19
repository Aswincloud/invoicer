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
    // FROM: the label sender set in Settings (name, address, phone — e.g.
    // "Aswin" and his own number), each falling back to the business's.
    from: (() => {
      const df = (activeBiz() || {}).defaults || {}, t = (v) => String(v || "").trim();
      return { name: t(df.labelSender) || fld("bizName"), addr: t(df.labelAddr) || $("bizAddr").value.trim(), phone: t(df.labelPhone) || fld("bizPhone") };
    })(),
  };
}

/* Draw the label onto a fresh canvas. Returns the canvas (white background,
   black ink, already thresholded to pure black/white). */
function drawLabel(d){
  // Names and addresses in block capitals: one uniform look however the
  // customer typed it ("arcot", "ARCOT", "Arcot"), as Indian courier labels
  // and India Post's block-letter convention expect. Phone numbers and the
  // order ID are left as they are.
  const UP = (v) => String(v || "").toUpperCase();
  d = { ...d, name: UP(d.name), addr: UP(d.addr), from: { ...d.from, name: UP(d.from.name), addr: UP(d.from.addr) } };
  const cv = document.createElement("canvas");
  cv.width = LABEL_W; cv.height = LABEL_H;
  const ctx = cv.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, LABEL_W, LABEL_H);
  ctx.fillStyle = "#000"; ctx.strokeStyle = "#000"; ctx.textBaseline = "top";
  const M = 28, W = LABEL_W - 2 * M;
  const font = (px, weight = 700) => { ctx.font = `${weight} ${px}px ${LABEL_FONT}`; };
  const text = (s, x, y) => ctx.fillText(s, x, y);

  // FROM (top) and SHIP TO (bottom) are sized together: FROM's type is about
  // 80% of SHIP TO's, so the sender reads clearly but the recipient is always
  // the larger. Both shrink together until everything fits; nothing is ever
  // cut off — a courier cannot deliver to half an address, and a return
  // address without its PIN is no use — so if even the smallest size does not
  // fit, the label is refused with a reason.
  const from = d.from, num = d.number || "—";
  const ORDER_H = 4 + 20 + 60, BAND_H = 62 + 22, FROM_HEAD = 36;
  const measure = (size) => {
    const fs = Math.max(18, Math.round(size * 0.8));
    font(fs + 4, 800); const fName = labelLines(ctx, from.name, W);
    font(fs, 700); const fRest = [...labelLines(ctx, from.addr, W), ...(from.phone ? ["Ph: " + from.phone] : [])];
    const fromH = FROM_HEAD + fName.length * (fs + 11) + fRest.length * (fs + 7) + 14;
    font(Math.round(size * 1.3), 800); const tName = labelLines(ctx, d.name, W);
    font(size, 700); const tAddr = labelLines(ctx, d.addr, W);
    const lh = Math.round(size * 1.22), nlh = Math.round(size * 1.3 * 1.18);
    const toH = tName.length * nlh + 10 + tAddr.length * lh + (d.phone ? 14 + lh : 0);
    const total = fromH + ORDER_H + BAND_H + toH;
    return { fs, fName, fRest, tName, tAddr, lh, nlh, total, fits: M + total <= LABEL_H - M };
  };
  let size = 56, L = null;
  for(; size >= 20; size -= 2){ const m = measure(size); if(m.fits){ L = m; break; } }
  if(!L) throw new Error("The addresses are too long to fit on a 4×6 label. Shorten the client's or the business address (they print exactly as typed) and try again.");

  // ── FROM (top) ── The whole block — FROM, ORDER, SHIP TO — sits in the
  // middle of the label, with equal space above and below it.
  let y = M + Math.floor((LABEL_H - 2 * M - L.total) / 2);
  font(26, 800); text("FROM", M, y); y += FROM_HEAD;
  font(L.fs + 4, 800); for(const l of L.fName){ text(l, M, y); y += L.fs + 11; }
  font(L.fs, 700); for(const l of L.fRest){ text(l, M, y); y += L.fs + 7; }

  // ── order ID ──
  y += 14;
  ctx.fillRect(M, y, W, 4); y += 20;
  font(30, 700); text("ORDER", M, y);
  const numRoom = W - 130;
  let ns = 44;
  for(; ns > 22; ns -= 2){ font(ns, 800); if(ctx.measureText(num).width <= numRoom) break; }
  font(ns, 800);
  if(ctx.measureText(num).width > numRoom) throw new Error("The invoice number is too long to fit on the label.");
  text(num, M + 130, y + (44 - ns) / 2 - 8);
  y += 60;

  // ── SHIP TO (bottom) ──
  ctx.fillRect(M, y, W, 62);
  ctx.fillStyle = "#fff"; font(40, 800); text("SHIP TO", M + 18, y + 12);
  ctx.fillStyle = "#000";
  y += BAND_H;
  font(Math.round(size * 1.3), 800);
  for(const l of L.tName){ text(l, M, y); y += L.nlh; }
  y += 10;
  font(size, 700);
  for(const l of L.tAddr){ text(l, M, y); y += L.lh; }
  if(d.phone){ y += 14; font(size, 800); text("Ph: " + d.phone, M, y); }

  // Pure black/white at the printer's own threshold (as ~/awb/app/printer.py).
  const img = ctx.getImageData(0, 0, LABEL_W, LABEL_H), px = img.data;
  for(let i = 0; i < px.length; i += 4){
    const v = (px[i] * 299 + px[i + 1] * 587 + px[i + 2] * 114) / 1000 < 160 ? 0 : 255;
    px[i] = px[i + 1] = px[i + 2] = v; px[i + 3] = 255;
  }
  // Centre on the ink, not on line boxes: the space a line reserves under
  // its glyphs left the bottom margin ~3 mm larger than the top. Find the
  // first and last rows with any black and shift the picture so the blank
  // space above and below is equal.
  let top = -1, bottom = -1;
  for(let yy = 0; yy < LABEL_H && top < 0; yy++)
    for(let xx = 0; xx < LABEL_W; xx++) if(px[(yy * LABEL_W + xx) * 4] === 0){ top = yy; break; }
  for(let yy = LABEL_H - 1; yy >= 0 && bottom < 0; yy--)
    for(let xx = 0; xx < LABEL_W; xx++) if(px[(yy * LABEL_W + xx) * 4] === 0){ bottom = yy; break; }
  const shift = top < 0 ? 0 : Math.round((LABEL_H - 1 - bottom - top) / 2);
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, LABEL_W, LABEL_H);
  ctx.putImageData(img, 0, shift);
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

/* Hover (or keyboard focus) on Print label shows a small preview of the label
   for the invoice in the editor, drawn by the same drawLabel the printer gets.
   If the label cannot be printed yet (no address, too long), the popover says
   why instead. Rebuilt on every show, so it always matches the current fields. */
function wireLabelPreview(){
  const btn = $("btnLabelPrint");
  if(!btn) return;
  const pop = document.createElement("div");
  pop.id = "labelPop"; pop.className = "label-pop"; pop.hidden = true;
  pop.setAttribute("role", "tooltip");
  document.body.appendChild(pop);
  btn.setAttribute("aria-describedby", "labelPop");
  let timer = null;
  const show = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      pop.innerHTML = "";
      const d = labelData();
      let msg = d.why || "";
      if(!msg){
        try{
          const cv = drawLabel(d);
          cv.className = "label-pop-cv";
          cv.setAttribute("aria-label", "Preview of the 4×6 shipping label");
          pop.appendChild(cv);
        }catch(e){ msg = e.message || String(e); }
      }
      if(msg){ const p = document.createElement("p"); p.className = "label-pop-msg"; p.textContent = msg; pop.appendChild(p); }
      // Under the button, kept inside the viewport.
      pop.hidden = false;
      const r = btn.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
      const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2));
      const below = r.bottom + 8, above = r.top - 8 - h;
      pop.style.left = left + "px";
      pop.style.top = (below + h <= window.innerHeight - 8 || above < 8 ? below : above) + "px";
    }, 180);
  };
  const hide = () => { clearTimeout(timer); pop.hidden = true; };
  btn.addEventListener("mouseenter", show);
  btn.addEventListener("focus", show);
  btn.addEventListener("mouseleave", hide);
  btn.addEventListener("blur", hide);
  btn.addEventListener("click", hide);
  document.addEventListener("keydown", (e) => { if(e.key === "Escape") hide(); });
  window.addEventListener("scroll", hide, { passive: true });
}
document.addEventListener("DOMContentLoaded", wireLabelPreview);
