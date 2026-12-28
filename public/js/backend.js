/* backend.js — sign-in, the auth modal, save/email wiring (wireBackend).
   Part of the client; see core.js for the load order. Shares the global scope with the other parts. */
"use strict";
// brand SVGs (inline, currentColor where sensible)
const PROVIDER_SVG = {
  google:'<svg viewBox="0 0 24 24"><path fill="#4285F4" d="M22.5 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.9a5 5 0 0 1-2.2 3.3v2.7h3.6c2.1-1.9 3.2-4.8 3.2-7.9z"/><path fill="#34A853" d="M12 23c2.9 0 5.4-1 7.2-2.6l-3.6-2.7c-1 .7-2.3 1.1-3.6 1.1-2.8 0-5.1-1.9-6-4.4H2.3v2.8A11 11 0 0 0 12 23z"/><path fill="#FBBC05" d="M6 14.4a6.6 6.6 0 0 1 0-4.2V7.4H2.3a11 11 0 0 0 0 9.8L6 14.4z"/><path fill="#EA4335" d="M12 5.4c1.6 0 3 .5 4.1 1.6l3.1-3.1A11 11 0 0 0 2.3 7.4L6 10.2c.9-2.6 3.2-4.8 6-4.8z"/></svg>',
  github:'<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2A10 10 0 0 0 8.8 21.5c.5.1.7-.2.7-.5v-1.7c-2.8.6-3.4-1.3-3.4-1.3-.5-1.2-1.1-1.5-1.1-1.5-.9-.6.1-.6.1-.6 1 .1 1.5 1 1.5 1 .9 1.6 2.4 1.1 3 .8.1-.6.3-1.1.6-1.4-2.2-.300000000000004-4.5-1.1-4.5-5a4 4 0 0 1 1-2.7c-.1-.3-.5-1.3.1-2.7 0 0 .8-.3 2.7 1a9.4 9.4 0 0 1 5 0c1.9-1.3 2.7-1 2.7-1 .6 1.4.2 2.4.1 2.7a4 4 0 0 1 1 2.7c0 3.9-2.3 4.7-4.5 5 .3.3.6.9.6 1.9v2.8c0 .3.2.6.7.5A10 10 0 0 0 12 2z"/></svg>',
  microsoft:'<svg viewBox="0 0 24 24"><path fill="#F25022" d="M2 2h9.5v9.5H2z"/><path fill="#7FBA00" d="M12.5 2H22v9.5h-9.5z"/><path fill="#00A4EF" d="M2 12.5h9.5V22H2z"/><path fill="#FFB900" d="M12.5 12.5H22V22h-9.5z"/></svg>',
};
const PROVIDER_LABEL = {google:"Continue with Google",github:"Continue with GitHub",microsoft:"Continue with Microsoft"};

let ME=null;
async function refreshMe(){
  try{ ME=(await api("/me")).user; }catch(e){ ME=null; }
  const on=!!ME;
  // Remember the identity we're signed in as (covers SSO too), so the login
  // modal can prefill it next time — independent of the business email.
  if(on && ME.email){ try{ localStorage.setItem(LOGIN_EMAIL_KEY, ME.email.toLowerCase()); }catch(_){} }
  $("who").textContent = on ? ME.email : "";
  $("btnAuth").textContent = on ? "Sign out" : "Sign in";
  $("btnSave").hidden = !on;
  // Sending is allow-listed per account on the server (src/access.js); the
  // button follows so a non-owner never sees an action that would 403.
  $("btnEmail").hidden = !(on && ME.features && ME.features.email);
  // Only when the server can actually send one - the button is gated on the
  // secrets being set, the same way printing is.
  $("waWrap").hidden = !(on && ME.features && ME.features.whatsapp);
  // Printing goes through the account (and an allowlist on the server), so the
  // button only makes sense signed in. "POS receipt" stays visible either way.
  $("btnPosPrint").hidden = !on;
  $("btnLabelPrint").hidden = !on;
  $("btnSettings").hidden = !on;
  $("btnInvoices").hidden = !on;
  syncBizHint();
  // The account's businesses replace whatever the device had cached. Signed out,
  // BIZ_LIST is empty and the form keeps working off localStorage exactly as it
  // did before any of this existed.
  BIZ_LIST = on ? (ME.businesses || []) : [];
  ACTIVE_BIZ = on ? (ME.defaultBusinessId || (BIZ_LIST[0] || {}).id || null) : null;
  renderBizPicker();

  if(on && BIZ_LIST.length){
    applyBiz(ACTIVE_BIZ);
  } else if(on && ME.biz){
    // An account with no businesses should not exist after migration 0010, but
    // falling back to the flat profile beats blanking somebody's letterhead.
    BIZ_FIELDS.forEach(f=>{ if(ME.biz[f]) $(f).value=ME.biz[f]; });
    if(typeof ME.biz.bizLogo==="string" && ME.biz.bizLogo) BIZ_LOGO=safeImgSrc(ME.biz.bizLogo);
    if(typeof ME.biz.bizSign==="string") BIZ_SIGN=ME.biz.bizSign;
    saveBiz(); syncLogoUI(); syncSignUI();
    applyDefaults(ME.defaults);
  }
  render();
}

async function openAuthModal(){
  $("authMsg").textContent=""; $("authMsg").className="msg";
  // load configured providers -> render SSO buttons
  const box=$("ssoButtons"); box.innerHTML="";
  $("ssoDivider").hidden = true;
  // Prefill the LOGIN email (the identity you sign in as), NOT the business
  // email printed on invoices — they're different. Use the last email you
  // logged in with, remembered locally.
  let last=""; try{ last=localStorage.getItem(LOGIN_EMAIL_KEY)||""; }catch(e){}   // storage can be blocked
  $("magicEmail").value = (ME && ME.email) || last;
  // Shown before the provider list is fetched, not after: on a slow connection
  // the click looked dead, and pressing again queued a second set of buttons.
  $("authModal").hidden=false;
  setTimeout(()=>$("magicEmail").focus(),50);
  const turn = openAuthModal.turn = (openAuthModal.turn||0)+1;
  let provs=[];
  try{ provs=(await api("/auth/providers")).providers||[]; }catch(e){}
  if(turn !== openAuthModal.turn) return;      // a newer open owns the list
  box.innerHTML="";
  provs.forEach(p=>{
    // broker returns {id,name}; tolerate a bare "id" string too.
    const id = typeof p==="string" ? p : p.id;
    const name = (typeof p==="object" && p.name) ? ("Continue with "+p.name) : (PROVIDER_LABEL[id]||id);
    const a=document.createElement("a");
    a.className="btn"; a.href="/api/auth/oauth/"+encodeURIComponent(id);
    // The icon is one of our own constants; the label comes from the auth
    // broker's JSON, so it goes in as text, never as markup.
    a.innerHTML=(Object.prototype.hasOwnProperty.call(PROVIDER_SVG,id) ? PROVIDER_SVG[id] : "");
    const label=document.createElement("span"); label.textContent=name; a.appendChild(label);
    box.appendChild(a);
  });
  $("ssoDivider").hidden = provs.length===0;
}
function closeAuthModal(){ $("authModal").hidden=true; }

function wireBackend(){
  $("btnTheme").onclick = () =>
    applyTheme(document.documentElement.getAttribute("data-theme")==="dark"?"light":"dark");

  $("btnAuth").onclick = async () => {
    if(ME){
      if(hasUnsavedEdits() && !confirm("This invoice has changes that are not saved yet.\n\nSign out anyway?")) return;
      await api("/auth/logout",{method:"POST"}).catch(()=>{}); ME=null;
      // The open invoice belonged to that account; whoever signs in next must
      // not have Save aimed at its id.
      detachEditor();
      return refreshMe();
    }
    openAuthModal();
  };
  $("authClose").onclick = closeAuthModal;
  $("authModal").onclick = (e)=>{ if(e.target===$("authModal")) closeAuthModal(); };
  document.addEventListener("keydown",(e)=>{ if(e.key==="Escape") closeAuthModal(); });

  $("magicSend").onclick = async () => {
    const email=$("magicEmail").value.trim();
    const msg=$("authMsg");
    if(!email){ msg.className="msg err"; msg.textContent="Enter your email."; return; }
    msg.className="msg"; msg.textContent="Sending…";
    try{ const r=await api("/auth/request",{method:"POST",body:JSON.stringify({email})});
      try{ localStorage.setItem(LOGIN_EMAIL_KEY, email.toLowerCase()); }catch(_){}
      msg.className="msg ok"; msg.textContent=r.message||"Check your email for the link."; }
    catch(e){ msg.className="msg err"; msg.textContent="Could not send: "+e.message; }
  };

  /* Save the invoice, updating the one that is open rather than making another.

     Both this and Email used to POST unconditionally, so every press created a
     row. Now: PUT when we know which invoice we are editing, POST when it is
     genuinely new — and adopt the new id, so pressing Save twice updates once
     instead of producing twins.

     (Business profile / defaults are owned by the Settings modal; do NOT PUT
     /profile here — collect() has no biz fields and would blank them out.) */
  async function persistInvoice(){
    const body = JSON.stringify(collect());
    // Which invoice the form held when the request left. If New or another
    // invoice was opened while it was in flight, the reply is about a form
    // that is no longer on screen and must not re-point the editor: the next
    // Save would have written this form over the invoice just created.
    const was = CURRENT_ID, no = $("invNo").value;
    const still = () => CURRENT_ID === was && $("invNo").value === no;
    if(was){
      const r = await api("/invoices/"+was, {method:"PUT", body});
      if(still()) SAVED_FORM = body;
      return { id: was, total: r.total };
    }
    const r = await api("/invoices", {method:"POST", body});
    if(still()){ CURRENT_ID = r.id; SAVED_FORM = body; }
    return r;
  }

  // withBusy (receipt.js): disabled while the request is out, so a double
  // press cannot send two saves - or, below, two emails.
  $("btnSave").onclick = () => withBusy($("btnSave"), "Saving…", async () => {
    // A paid invoice is locked, but its UPI reference is not part of the
    // document: record a new or corrected one on its own.
    if(CURRENT_ID && LOCKED_PAID && !LOCKED_PAID.rzp){
      const ref = cleanUpiRef($("upiRef").value);
      if(ref === null){ alert("Enter the UTR from your payment app (6 to 35 letters and digits) or a Razorpay payment id like pay_Ti9e3IaRPdRK95."); return; }
      if(ref !== LOCKED_PAID.ref){
        try{
          await api("/invoices/"+CURRENT_ID+"/upi-ref", {method:"POST", body: JSON.stringify({ upiRef: ref })});
          LOCKED_PAID.ref = ref; $("upiRef").value = ref; render();
          SAVED_FORM = JSON.stringify(collect());   // the stored invoice now has this reference
          alert(ref ? "UPI reference saved ✓  (UTR "+ref+")" : "UPI reference cleared ✓");
        }catch(e){ alert("Could not save the UPI reference: "+e.message); }
        return;
      }
    }
    if($("status").value === "PAID" && cleanUpiRef($("upiRef").value) === null){
      alert("Enter the UTR from your payment app (6 to 35 letters and digits) or a Razorpay payment id like pay_Ti9e3IaRPdRK95."); return;
    }
    try{
      const r = await persistInvoice();
      if($("status").value === "PAID") LOCKED_PAID = { ref: cleanUpiRef($("upiRef").value) || "", rzp: false };
      // Two decimals, grouped like the sheet: with round-off unticked the raw
      // number read "total ₹ 70.7646".
      alert("Saved ✓  (total "+invAmt($("currency").value, r.total)+")");
      render();   // a PUT can change nothing visible, but the status may have
    }catch(e){
      // The server refuses a paid invoice with a 409 and an explanation; show
      // that rather than burying it in "Save failed".
      alert("Save failed: "+e.message);
    }
  });
  /* Sending is not editing.

     A PAID invoice cannot be saved - updateInvoice refuses with a 409, on
     purpose, so a document the customer has paid against cannot be changed
     under them. But sending it is exactly what you do with a paid invoice. So
     an invoice that already exists is sent AS STORED, with the number typed
     into the prompt passed as a one-off override; only an invoice that has
     never been saved is saved first, because it needs an id to be sent at all.

     The first real send hit this: "WhatsApp failed: This invoice is paid and
     can no longer be edited" - the edit lock, not WhatsApp, and Meta was never
     reached. The email button had the same latent fault. */
  async function sendableId(){
    if(CURRENT_ID) return CURRENT_ID;
    const s = await persistInvoice();
    return s.id;
  }
  /* WhatsApp ▾ — three messages about this invoice, each previewed exactly as
     the customer will read it and sent only on confirmation:
       Send invoice     the paid invoice, PDF attached
       Share tracking   courier + tracking number (also records the shipment)
       Send delivered   (also stamps delivered_at)
     The preview text comes from the server, built from the SAME params the send
     uses, so there is no way for the two to disagree. */
  {
    const menu = $("waMenu"), caret = $("btnWaMore");
    const openMenu = (on) => { menu.hidden = !on; caret.setAttribute("aria-expanded", String(on)); };
    caret.onclick = (e) => { e.stopPropagation(); openMenu(menu.hidden); };
    document.addEventListener("click", (e) => { if(!$("waWrap").contains(e.target)) openMenu(false); });
    document.addEventListener("keydown", (e) => { if(e.key === "Escape") { openMenu(false); closeWa(); } });

    $("btnWa").onclick      = () => { openMenu(false); openWa("invoice"); };
    $("waInvoice").onclick  = () => { openMenu(false); openWa("invoice"); };
    $("waShipped").onclick  = () => { openMenu(false); openWa("shipped"); };
    $("waDelivered").onclick= () => { openMenu(false); openWa("delivered"); };
    $("waDelay").onclick    = () => { openMenu(false); openWa("delay"); };
    $("waClose").onclick = $("waCancel").onclick = closeWa;

    let WA = null;            // { id, kind } while the modal is open
    let previewTimer = null;

    function closeWa(){ $("waModal").hidden = true; WA = null; clearTimeout(previewTimer); }

    const TITLES = { invoice: "Send invoice on WhatsApp", shipped: "Share tracking on WhatsApp", delivered: "Send delivered on WhatsApp", delay: "Send a delay notice on WhatsApp" };

    async function openWa(kind){
      let id;
      try{ id = await sendableId(); }catch(e){ alert("Save the invoice first: "+e.message); return; }
      WA = { id, kind };
      $("waTitle").textContent = TITLES[kind];
      $("waSub").textContent = "Nothing is sent until you confirm.";
      $("waTo").value = $("clPhone").value || "";
      $("waShipFields").hidden = kind !== "shipped";
      $("waDelayFields").hidden = kind !== "delay";
      // Clear everything that belongs to the PREVIOUS invoice before the first
      // preview is requested. The preview sends these fields, and the server
      // treats a typed courier/tracking as overriding the invoice's own — so a
      // number left here from the last invoice came back as this invoice's,
      // was shown in the box, and would have been saved and sent to this
      // customer on Send (seen 22 Oct 2026).
      $("waTracking").value = ""; $("waCourier").value = "";
      $("waDelayReason").value = ""; $("waDelayUntil").value = "";
      $("waMsg").textContent = ""; $("waTrackLink").textContent = "";
      $("waPreview").textContent = "Loading preview…"; $("waPreview").classList.add("pending");
      $("waSend").disabled = true;
      $("waModal").hidden = false;
      await refreshPreview(true);
    }

    // Every preview request is numbered, and only the newest may update the
    // dialog: typing and quick fills fire requests that can return out of
    // order, and a stale reply would show old text with Send enabled.
    // One rule keeps this dialog honest: every preview request takes its own
    // number, every edit invalidates the current one (edited() below), and
    // ONLY the reply carrying the latest number may change anything — fields,
    // preview text, or Send. Older replies are dropped whole, so a slow one can
    // neither repaint old text, nor refill a box the user just cleared, nor
    // re-enable Send. The courier list is the one exception: it is static, so
    // any reply may fill it, but only once and without touching the choice.
    let previewSeq = 0, couriersLoaded = false;
    async function refreshPreview(first){
      if(!WA) return;
      const seq = ++previewSeq;
      if(first) couriersLoaded = false;
      const forId = WA.id;
      const q = new URLSearchParams({ kind: WA.kind });
      const to = $("waTo").value.trim(); if(to) q.set("to", to);
      // Not on the first request: that one asks what THIS invoice already has.
      if(WA.kind === "shipped" && !first){
        q.set("courier", $("waCourier").value || "");
        q.set("tracking", $("waTracking").value || "");
      }
      if(WA.kind === "delay"){
        q.set("reason", $("waDelayReason").value || "");
        q.set("until", $("waDelayUntil").value || "");
      }
      let p;
      try{ p = await api("/invoices/"+WA.id+"/whatsapp/preview?"+q); }
      catch(e){
        if(seq !== previewSeq || !WA || WA.id !== forId) return;
        $("waPreview").textContent = ""; $("waMsg").textContent = "Couldn't build the preview: "+e.message;
        $("waSend").disabled = true;    // no preview, no send
        return;
      }
      // A reply for a dialog since closed, or reopened on another invoice, is dropped.
      if(!WA || WA.id !== forId) return;
      // The courier list is static, so it is filled from whichever reply comes
      // first; dropping it with a stale reply left the select empty.
      if(WA.kind === "shipped" && !couriersLoaded && Array.isArray(p.carriers)){
        couriersLoaded = true;
        const sel = $("waCourier"), keep = sel.value; sel.innerHTML = "";
        const opt0 = document.createElement("option"); opt0.value = ""; opt0.textContent = "Choose courier…"; sel.appendChild(opt0);
        for(const c of p.carriers){ const o = document.createElement("option"); o.value = c.id; o.textContent = c.name; sel.appendChild(o); }
        sel.value = keep;               // the list only; the choice is set below
      }
      if(seq !== previewSeq) return;     // everything after this is the latest reply only
      // First open, nothing edited since (any edit would have moved previewSeq):
      // fill from THIS invoice's own stored row — p.shipment, never p.tracking,
      // which echoes whatever was sent in.
      if(first && WA.kind === "shipped"){
        $("waCourier").value = (p.shipment && p.shipment.courier) || "";
        $("waTracking").value = (p.shipment && p.shipment.tracking_id) || "";
        // The preview just shown was built without those fields; ask again
        // with them so the text, the link and Send all match the boxes.
        if($("waTracking").value || $("waCourier").value){ refreshPreview(false); return; }
      }
      if(first && p.to && !$("waTo").value) $("waTo").value = p.to;
      $("waPreview").textContent = p.text;
      $("waPreview").classList.toggle("pending", !p.canSend);
      $("waTrackLink").textContent = p.trackUrl ? "Customer's tracking link: "+p.trackUrl : "";
      const s = p.shipment || {};
      // An unpaid invoice goes out as a payment request (Pay online / Pay by UPI
      // buttons); its "already sent" is the request's own timestamp.
      const already = WA.kind === "invoice" ? (p.request ? s.wa_request_at : s.wa_sent_at)
                    : WA.kind === "shipped" ? s.wa_shipped_at
                    : WA.kind === "delay" ? s.wa_delay_at : s.wa_delivered_at;
      $("waTitle").textContent = p.request ? "Request payment on WhatsApp" : TITLES[WA.kind];
      $("waSub").textContent = already
        ? "Already sent "+new Date(already).toLocaleString("en-IN")+". Sending again will send it again."
        : p.request ? "Unpaid, so this goes as a payment request: invoice PDF plus a Pay online button."
        : (p.pdf ? "The invoice PDF is attached to the message." : "Nothing is sent until you confirm.");
      $("waMsg").textContent = p.canSend ? "" : p.why;
      $("waSend").disabled = !p.canSend;
    }

    // Re-preview as the fields change, lightly debounced so typing a tracking
    // number does not fire a request per keystroke.
    // Send stays off from the first keystroke until the preview for those exact
    // fields has come back, so a message is never sent unseen.
    // Any edit: the reply in flight is now stale, and Send waits for the next.
    const edited = () => { ++previewSeq; $("waSend").disabled = true; clearTimeout(previewTimer); };
    const queue = () => { edited(); previewTimer = setTimeout(() => refreshPreview(false), 350); };
    $("waCourier").onchange = () => { edited(); refreshPreview(false); };
    $("waTracking").oninput = queue;
    $("waTo").oninput = queue;
    $("waDelayReason").oninput = queue;
    $("waDelayUntil").oninput = queue;
    document.querySelectorAll("#waDelayFields [data-reason]").forEach((b) => {
      b.onclick = () => { $("waDelayReason").value = b.dataset.reason; edited(); refreshPreview(false); };
    });

    $("waSend").onclick = async () => {
      if(!WA) return;
      const body = { kind: WA.kind, to: $("waTo").value.trim() };
      if(WA.kind === "shipped"){ body.courier = $("waCourier").value; body.tracking = $("waTracking").value; }
      if(WA.kind === "delay"){ body.reason = $("waDelayReason").value; body.until = $("waDelayUntil").value; }
      $("waSend").disabled = true; $("waMsg").textContent = "Sending…";
      try{
        const r = await api("/invoices/"+WA.id+"/whatsapp",{method:"POST",body:JSON.stringify(body)});
        $("waMsg").textContent = "";
        closeWa();
        alert("Sent on WhatsApp to "+(r.to||body.to)+" ✓"+(r.shopSync ? "\n\n"+r.shopSync : ""));
      }catch(e){
        // The server's message already begins "WhatsApp failed:" - do not
        // prefix it twice.
        $("waMsg").textContent = /^whatsapp failed/i.test(e.message||"") ? e.message : "WhatsApp failed: "+e.message;
        $("waSend").disabled = false;
      }
    };
  }
  $("btnEmail").onclick = () => withBusy($("btnEmail"), "Sending…", async () => {
    const to = prompt("Send invoice to (client email):", $("clEmail").value||"");
    if(!to) return;
    try{
      // The email body is the STORED invoice; the attachment is drawn from the
      // form. With edits that were never saved the two disagree, so settle it
      // first: save them (when the invoice can still be edited), or attach the
      // server's own PDF of the stored invoice instead of the form's.
      let formPdf = true;
      if(CURRENT_ID && SAVED_FORM !== null && JSON.stringify(collect()) !== SAVED_FORM){
        if(LOCKED_PAID) formPdf = false;
        else {
          if(!confirm("This invoice has changes that are not saved yet.\n\nOK — save them and email the updated invoice\nCancel — go back without sending")) return;
          await persistInvoice();
          // As Save does: once stored as PAID the invoice is locked.
          if($("status").value === "PAID") LOCKED_PAID = { ref: cleanUpiRef($("upiRef").value) || "", rzp: false };
          render();
        }
      }
      const id = await sendableId();            // see sendableId: a paid invoice cannot be re-saved
      const pdfBase64 = formPdf ? await tryRenderPdf() : "";   // "" = the server renders the stored invoice
      await api("/invoices/"+id+"/email",{method:"POST",body:JSON.stringify({to, pdfBase64})});
      alert("Invoice emailed to "+to+" ✓ (PDF attached)");
    }catch(e){ alert("Email failed: "+e.message); }
  });

  const q=new URLSearchParams(location.search).get("auth");
  // Whatever the outcome, take it out of the address bar first - left there,
  // a failed sign-in showed its alert again on every reload.
  if(q) history.replaceState({},"","/");
  if(q && q.startsWith("oauth_")) alert("Sign-in failed: "+q.replace("oauth_","OAuth "));
  else if(q==="invalid") alert("That sign-in link was invalid or expired. Request a new one.");
  else if(q==="denied") alert("That email address is not allowed to sign in on this site.");
  else if(q==="config") alert("That sign-in method is not set up on this site.");
  refreshMe();
}
document.addEventListener("DOMContentLoaded", wireBackend);

