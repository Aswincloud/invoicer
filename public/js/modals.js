/* modals.js — the Settings modal and the My Invoices dashboard.
   Part of the client; see core.js for the load order. Shares the global scope with the other parts. */
"use strict";
/* ── settings / per-user invoice defaults ──────────────────────── */
const SET_FIELDS = {  // modal field id -> defaults key
  setCurrency:"currency", setPrefix:"prefix", setTaxMode:"taxMode",
  setTaxRate:"taxRate", setDiscount:"discount", setDueDays:"dueDays", setNotes:"notes",
  setPackaging:"packaging", setPackagingLabel:"packagingLabel",
  setLabelSender:"labelSender", setLabelAddr:"labelAddr", setLabelPhone:"labelPhone",
};
const SET_BIZ = { setBizName:"bizName", setBizEmail:"bizEmail", setBizAddr:"bizAddr",
  setBizPhone:"bizPhone", setBizGst:"bizGst", setBizUdyam:"bizUdyam", setBizPay:"bizPay",
  setQrUrl:"qrUrl", setQrCaption:"qrCaption", setUpiVpa:"upiVpa", setPayQr:"payQr" };

// Apply saved defaults to a fresh invoice. Only fills fields the user left at
// their generic default, so it never clobbers something already typed.
function applyDefaults(d){
  if(!d) return;
  if(d.currency) $("currency").value = d.currency;
  if(d.taxMode)  $("taxMode").value  = d.taxMode;
  if(d.taxRate!=="" && d.taxRate!=null) $("taxRate").value = d.taxRate;
  if(d.discount!=="" && d.discount!=null) $("discount").value = d.discount;
  if(d.packaging!=="" && d.packaging!=null) $("packaging").value = d.packaging;
  if(d.packagingLabel!=null && d.packagingLabel!=="") $("packagingLabel").value = d.packagingLabel;
  if(d.notes && !$("notes").value) $("notes").value = d.notes;
  if(d.dueDays!=="" && d.dueDays!=null){
    const n=parseInt(d.dueDays,10); if(Number.isFinite(n)) $("dueDate").value = todayISO(n);
  }
  if(d.prefix && !CURRENT_ID){
    // Rewrite the auto number to carry the user's prefix — but never while an
    // existing invoice is open: renumbering a saved document loses it.
    freshInvoiceNumber().then(nu => { if(!CURRENT_ID) { $("invNo").value = nu; render(); } });
  }
  render();
}

function openSettings(){
  if(!ME) return;
  $("setMsg").textContent=""; $("setMsg").className="msg";
  // The business currently filling the form. saveSettings writes to that one,
  // so reading the account default here would show one business's details and
  // save them over another's.
  const active = activeBiz();
  const b = (active && active.biz) || ME.biz || {};
  const d = (active && active.defaults) || ME.defaults || {};
  for(const [id,k] of Object.entries(SET_BIZ)) $(id).value = b[k]||"";
  for(const [id,k] of Object.entries(SET_FIELDS)) $(id).value = (d[k]!=null?d[k]:"");
  syncLogoUI(); syncSignUI();   // current logo + signature in the modal
  $("setModal").hidden=false;
}
function closeSettings(){ $("setModal").hidden=true; }

async function saveSettings(){
  const msg=$("setMsg"); msg.className="msg"; msg.textContent="Saving…";
  const biz={}; for(const [id,k] of Object.entries(SET_BIZ)) biz[k]=$(id).value;
  biz.bizLogo = BIZ_LOGO;
  biz.bizSign = BIZ_SIGN;
  const defaults={}; for(const [id,k] of Object.entries(SET_FIELDS)) defaults[k]=$(id).value;
  try{
    // businessId, or this edits whichever business is DEFAULT rather than the
    // one currently filling the form. Fields this modal does not know about —
    // the shop link, the QR caption, the signature — are simply absent, and
    // the server now leaves absent fields alone instead of blanking them.
    await api("/profile",{method:"PUT",
      body:JSON.stringify({...biz, businessId: ACTIVE_BIZ, defaults})});
    ME.biz={...ME.biz,...biz}; ME.defaults=defaults;
    // reflect business fields into the live form + localStorage immediately
    BIZ_FIELDS.forEach(f=>{ if(biz[f]!=null) $(f).value=biz[f]; });
    if(biz.qrUrl!=null) $("bizQrUrl").value = biz.qrUrl;
    if(biz.qrCaption!=null) $("bizQrCaption").value = biz.qrCaption;
    if(biz.upiVpa!=null) $("bizUpiVpa").value = biz.upiVpa;
    if(biz.payQr!=null) $("bizPayQr").value = biz.payQr;
    saveBiz();
    // The QR is encoded server-side, so a shop link changed here only becomes
    // printable once it has been saved and read back.
    await refreshBusinesses();
    render();
    msg.className="msg ok"; msg.textContent="Saved ✓";
    setTimeout(closeSettings, 700);
  }catch(e){ msg.className="msg err"; msg.textContent="Save failed: "+e.message; }
}

function wireSettings(){
  $("btnSettings").onclick = openSettings;
  $("setClose").onclick = closeSettings;
  $("setModal").onclick = (e)=>{ if(e.target===$("setModal")) closeSettings(); };
  // Escape closes, as it already does for the sign-in and WhatsApp dialogs.
  document.addEventListener("keydown", (e) => {
    if(e.key !== "Escape") return;
    if(!$("setModal").hidden) closeSettings();
    if(!$("invModal").hidden) closeInvoices();
  });
  $("setSave").onclick = saveSettings;
}
document.addEventListener("DOMContentLoaded", wireSettings);

/* Keyboard focus for every dialog (sign-in, WhatsApp, Settings, My Invoices).

   They are shown and hidden by flipping `hidden` on their scrim from several
   places, so this watches that attribute rather than asking each opener to
   remember. Opening moves focus into the dialog - it used to stay on the
   button behind the scrim, where Tab walked the page underneath and Enter
   pressed things nobody could see. Tab is kept inside while it is open, and
   closing hands focus back to whatever opened it. */
function wireDialogFocus(){
  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const stops = (scrim) => [...scrim.querySelectorAll(FOCUSABLE)].filter(visible);
  const openers = new WeakMap();

  document.querySelectorAll(".modal-scrim").forEach((scrim) => {
    const dialog = scrim.querySelector('[role="dialog"]') || scrim;
    if(!dialog.hasAttribute("tabindex")) dialog.setAttribute("tabindex", "-1");

    new MutationObserver(() => {
      if(!scrim.hidden){
        if(!scrim.contains(document.activeElement)) openers.set(scrim, document.activeElement);
        // The dialog itself, not its first control: a screen reader then reads
        // the title, and nothing is activated by a stray Enter. An opener that
        // focuses a field of its own (sign-in's email box) still wins.
        if(!scrim.contains(document.activeElement)) dialog.focus({preventScroll:true});
      } else {
        const back = openers.get(scrim); openers.delete(scrim);
        const lost = !document.activeElement || document.activeElement === document.body || scrim.contains(document.activeElement);
        if(back && lost && document.contains(back) && visible(back)) back.focus({preventScroll:true});
      }
    }).observe(scrim, {attributes:true, attributeFilter:["hidden"]});

    scrim.addEventListener("keydown", (e) => {
      if(e.key !== "Tab") return;
      const list = stops(scrim);
      if(!list.length){ e.preventDefault(); return; }
      const first = list[0], last = list[list.length-1], at = document.activeElement;
      if(e.shiftKey && (at === first || at === dialog)){ e.preventDefault(); last.focus(); }
      else if(!e.shiftKey && at === last){ e.preventDefault(); first.focus(); }
    });
  });
}
document.addEventListener("DOMContentLoaded", wireDialogFocus);

/* ── My Invoices dashboard ─────────────────────────────────────── */
function invAmt(cur, total){
  const n = Number(total)||0;
  const loc = cur === "₹" ? "en-IN" : "en-US";
  return (cur ? cur+" " : "") + n.toLocaleString(loc, {minimumFractionDigits:2, maximumFractionDigits:2});
}
function invDate(s){ return s || "—"; }

/* The list is fetched a page at a time and can be searched. It used to be the
   newest 200 with no way past them, so an older invoice could not be reopened
   at all once the account had more.

   Every load takes a number and only the newest may touch the list: typing
   fires requests that can come back out of order. */
const INV_PAGE = 50;
let invLoadSeq = 0, invSearchTimer = null;

async function loadInvoices(append){
  const box = $("invList");
  const seq = ++invLoadSeq;
  const q = $("invSearch").value.trim();
  const last = append ? box.lastInvoice : null;
  const moreBtn = box.querySelector(".inv-more");
  if(append && moreBtn){ moreBtn.disabled = true; moreBtn.textContent = "Loading…"; }
  if(!append) box.innerHTML = `<div class="inv-loading" role="status">${q ? "Searching…" : "Loading…"}</div>`;
  try{
    const qs = new URLSearchParams({ limit: String(INV_PAGE) });
    if(q) qs.set("q", q);
    if(last){ qs.set("before", String(last.created_at)); qs.set("beforeId", last.id); }
    const r = await api("/invoices?"+qs);
    if(seq !== invLoadSeq) return;
    renderInvoiceList(r.invoices || [], { append: !!append, more: !!r.more, q });
  }catch(e){
    if(seq !== invLoadSeq) return;
    if(append && moreBtn){ moreBtn.disabled = false; moreBtn.textContent = "Couldn't load — try again"; }
    else box.innerHTML = `<div class="inv-empty">Couldn't load invoices: ${esc(e.message)}</div>`;
  }
}

async function openInvoices(){
  if(!ME) return;
  $("invSearch").value = "";
  $("invModal").hidden = false;
  await loadInvoices(false);
}
function closeInvoices(){ $("invModal").hidden = true; invLoadSeq++; clearTimeout(invSearchTimer); }

function renderInvoiceList(list, { append = false, more = false, q = "" } = {}){
  const box = $("invList");
  const old = box.querySelector(".inv-more"); if(old) old.remove();
  if(!append){
    box.innerHTML = ""; box.lastInvoice = null;
    if(!list.length){
      // Built with textContent: the search text is whatever was typed.
      const empty = document.createElement("div"); empty.className = "inv-empty";
      if(q) empty.textContent = "No invoices match “"+q+"”.";
      else empty.innerHTML = `No saved invoices yet.<br>Create one, then hit <b>Save</b>.`;
      box.appendChild(empty);
      return;
    }
  }
  if(list.length) box.lastInvoice = list[list.length-1];
  const tail = () => {
    if(!more) return;
    const b = document.createElement("button");
    b.type = "button"; b.className = "btn ghost inv-more"; b.textContent = "Show older invoices";
    b.onclick = () => loadInvoices(true);
    box.appendChild(b);
  };
  list.forEach(inv => {
    const st = (inv.status||"").toUpperCase();
    const row = document.createElement("div");
    row.className = "inv-row";
    row.innerHTML =
      `<div class="inv-main">
         <div class="inv-num">${esc(inv.number||"(no number)")}</div>
         <div class="inv-sub">
           <span class="inv-who">${esc(inv.client_name||"—")} · ${esc(invDate(inv.issue_date))}</span>
           ${st?`<span class="inv-badge ${esc(st)}">${esc(st)}</span>`:""}</div>
       </div>
       <div class="inv-right">
         <span class="inv-amt">${esc(invAmt(inv.currency, inv.total))}</span>
         <div class="inv-acts">
           <button class="btn ghost open">Open</button>
           <button class="btn ghost link">Copy link</button>
           <button class="btn ghost email">Email</button>
           <button class="btn ghost del">Delete</button>
         </div>
       </div>`;
    row.querySelector(".open").onclick  = () => { if(okToReplaceForm()) openInvoiceInEditor(inv.id); };
    row.querySelector(".link").onclick  = (e) => copyPayLink(inv, e.currentTarget);
    row.querySelector(".email").onclick = () => emailSavedInvoice(inv);
    row.querySelector(".del").onclick   = () => deleteSavedInvoice(inv, row);
    box.appendChild(row);
  });
  tail();
}

/* Copy the invoice's public pay link to the clipboard.

   The token is minted server-side on first use, so an invoice that is never
   shared never gets a link. Falls back to a prompt() when the clipboard is
   unavailable — it needs a secure context and permission, and losing the link
   entirely because of that would defeat the button. */
async function copyPayLink(inv, btn){
  const was = btn.textContent;
  btn.disabled = true; btn.textContent = "…";
  try{
    const { url } = await api("/invoices/"+inv.id+"/share", { method:"POST" });
    try{
      await navigator.clipboard.writeText(url);
      btn.textContent = "Copied ✓";
    }catch(_){
      // Not an error worth alerting over — show them the link so they can copy
      // it by hand.
      prompt("Copy this pay link:", url);
      btn.textContent = was;
    }
  }catch(e){
    alert("Couldn't create the link: " + (e.message || e));
    btn.textContent = was;
  }finally{
    btn.disabled = false;
    setTimeout(() => { btn.textContent = was; }, 2000);
  }
}

// Opening an invoice replaces the form. With edits to another saved invoice
// still unsaved they used to vanish without a word.
function okToReplaceForm(){
  return !hasUnsavedEdits() ||
    confirm("The invoice in the editor has changes that are not saved yet.\n\nOK — discard them and continue\nCancel — go back so you can save first");
}

// Load a saved invoice back into the editor form + preview.
// Resolves true when the invoice is in the form, false when it could not be
// loaded - callers that go on to SEND what is in the form must check.
async function openInvoiceInEditor(id){
  try{
    const { inv, items } = await api("/invoices/"+id);
    // The letterhead of the business that ISSUED it. The preview, the PDF and
    // the thermal receipt are all drawn from the form, so with another business
    // selected a reopened invoice showed - and emailed as its attachment - the
    // wrong name, GSTIN, logo and payment details. CURRENT_ID is cleared first
    // so this reads as a switch, not as an edit of the invoice being replaced.
    CURRENT_ID = null;
    if(inv.business_id && inv.business_id !== ACTIVE_BIZ && BIZ_LIST.some(b => b.id === inv.business_id))
      applyBiz(inv.business_id, {defaults:false});
    // client + invoice fields
    $("invNo").value    = inv.number || "";
    $("issueDate").value= inv.issue_date || "";
    $("dueDate").value  = inv.due_date || "";
    $("currency").value = inv.currency || "₹";
    // A saved invoice's tax mode is a decision already made — don't re-infer
    // over it, or reopening an old invoice could silently change its tax kind.
    $("taxMode").value  = inv.tax_mode || "gst";
    TOUCHED.add("taxMode");
    $("taxRate").value  = inv.tax_rate ?? "";
    $("discount").value = inv.discount_pct ?? "";
    $("shipping").value = inv.shipping ? String(inv.shipping) : "";
    setShippingMode(inv.shipping_mode || "");
    // The saved fee and its saved label — not the business default, which may
    // have changed since this invoice went out.
    $("packaging").value = inv.packaging ? String(inv.packaging) : "";
    $("packagingLabel").value = inv.packaging_label || "";
    // Restore the saved setting rather than the default: an invoice stored with
    // exact paise must not gain a round-off line just because it was reopened.
    $("roundOff").checked = !!inv.round_off;
    // Absent on rows from before the column existed: those were all printed
    // with the QR, so absent reads as on.
    $("payQrOn").checked = inv.show_pay_qr == null ? true : !!inv.show_pay_qr;
    // Clear the target and render directly (not update()): a saved invoice's
    // rates are settled figures, and auto-solve must never rewrite them.
    $("targetTotal").value = ""; $("solveMsg").textContent = "";
    $("taxModeAuto").textContent = "";
    $("status").value   = (inv.status || "UNPAID");
    // Not a form field — written by the Razorpay webhook, carried so the
    // preview and the thermal receipt can print it. Keyed to this invoice's
    // number so it cannot leak onto a different invoice (Save always inserts a
    // new row rather than updating this one).
    CURRENT_ID = inv.id || id;   // subsequent saves update this row
    PAY_REF = inv.rzp_payment_id || inv.paid_at
      ? { number: (inv.number || "").trim(), id: inv.rzp_payment_id || "", at: inv.paid_at || 0 }
      : null;
    $("upiRef").value = inv.upi_ref || "";
    $("amountReceived").value = +inv.amount_received ? inv.amount_received : "";
    LOCKED_PAID = (String(inv.status || "").toUpperCase() === "PAID" || inv.rzp_payment_id)
      ? { ref: inv.upi_ref || "", rzp: !!inv.rzp_payment_id } : null;
    $("notes").value    = inv.notes || "";
    $("clName").value   = inv.client_name || "";
    $("clEmail").value  = inv.client_email || "";
    // Stored as E.164 digits; shown with the plus so it reads as a number.
    $("clPhone").value  = inv.client_phone ? "+" + inv.client_phone : "";
    $("clAddr").value   = inv.client_addr || "";
    $("clGst").value    = inv.client_gst || "";
    $("giftCode").value = inv.gift_code || "";
    $("giftAmount").value = inv.gift_amount ? String(inv.gift_amount) : "";
    $("giftOn").checked = !!(inv.gift_code || "").trim();
    syncGift();
    // line items
    $("items").innerHTML = "";
    (items.length ? items : [{description:"",qty:1,rate:""}]).forEach(it =>
      addItem(it.description||"", String(it.qty ?? ""), it.rate!=null ? String(it.rate) : ""));
    render();
    SAVED_FORM = JSON.stringify(collect());   // what the server holds; see core.js
    closeInvoices();
    window.scrollTo({top:0, behavior:"smooth"});
    return true;
  }catch(e){ alert("Couldn't open invoice: "+e.message); return false; }
}

async function emailSavedInvoice(inv){
  const to = prompt("Send invoice "+(inv.number||"")+" to (client email):", inv.client_email||"");
  if(!to) return;
  if(!okToReplaceForm()) return;
  try{
    // Load this invoice into the editor so the preview (and thus the attached
    // PDF) matches exactly what we're emailing, then render + attach.
    // If it could not be loaded, stop: the form still holds some OTHER invoice,
    // and its PDF would go to this invoice's client.
    if(!await openInvoiceInEditor(inv.id)) return;
    const pdfBase64 = await tryRenderPdf();
    await api("/invoices/"+inv.id+"/email",{method:"POST",body:JSON.stringify({to, pdfBase64})});
    alert("Invoice emailed to "+to+" ✓"+(pdfBase64?" (PDF attached)":""));
  }catch(e){ alert("Email failed: "+e.message); }
}

async function deleteSavedInvoice(inv, row){
  if(!confirm("Delete invoice "+(inv.number||"")+"? This can't be undone.")) return;
  try{
    await api("/invoices/"+inv.id,{method:"DELETE"});
    // If it was the one open in the editor, Save would now PUT to an id that
    // no longer exists. The form stays as typed and becomes a new invoice.
    if(CURRENT_ID === inv.id){ detachEditor(); render(); }
    row.remove();
    // The page on screen is empty, which is not the same as there being no
    // invoices: older ones, or ones outside the search, may remain.
    if(!$("invList").querySelector(".inv-row")) loadInvoices(false);
  }catch(e){ alert("Delete failed: "+e.message); }
}

function wireInvoices(){
  $("btnInvoices").onclick = openInvoices;
  $("invSearch").addEventListener("input", () => {
    clearTimeout(invSearchTimer);
    invSearchTimer = setTimeout(() => loadInvoices(false), 250);
  });
  $("invClose").onclick = closeInvoices;
  $("invModal").onclick = (e)=>{ if(e.target===$("invModal")) closeInvoices(); };
}
document.addEventListener("DOMContentLoaded", wireInvoices);

// Closing or reloading the tab with unsaved edits to a saved invoice: let the
// browser ask first. Registered only for that case (see hasUnsavedEdits), so a
// signed-out visitor or a finished invoice never sees the prompt.
window.addEventListener("beforeunload", (e) => {
  if(!hasUnsavedEdits()) return;
  e.preventDefault(); e.returnValue = "";
});
