/*
 * idle-timeout.js — signs STUDENTS out after a period with no activity, so a
 * shared or unattended computer is not left signed in.
 *
 * Load it on student pages only, before the page's own scripts (so it can see
 * a session handoff in the address bar before the page removes it):
 *   <script src="idle-timeout.js"></script>
 * Never on the staff pages (staff-login, admin, trainer, record-studio).
 *
 * Staff are never signed out: on startup it reads the signed-in person's
 * profile (is_admin, is_trainer) with their own token, and for an admin or
 * trainer it does nothing at all — also when they "View as this student" or
 * run a trainer demo round. If the role cannot be determined it keeps the
 * timer off and tries once more a little later.
 *
 * Activity: mouse, click, key, scroll, touch, a question answered
 * (IdleTimeout.activity()), an audio recording in progress, audio playing.
 * Not background network calls or session renewal.
 *
 * The last activity time is kept in localStorage (bt-last-activity), so all
 * tabs of the same site share one clock, and it is checked again when a tab
 * becomes visible or the computer wakes from sleep.
 *
 * A page with work in progress can register a saver, which runs before the
 * sign-out:
 *   IdleTimeout.setSaver({
 *     hasWork: function(){ return true/false; },
 *     save:    function(){ return Promise<boolean>; },   // true when saved
 *     leave:   function(){ ... }                         // optional, just before leaving
 *   });
 * If the save fails the student stays on the page with a message.
 *
 * Never log tokens.
 */
(function(){
  "use strict";

  var IDLE_MINUTES = 30;
  var WARN_SECONDS = 120;

  // Where a signed-out student goes. RETURN_HERE adds return_to=<this page>.
  var SIGN_IN_URL = "https://bespokenesl-a11y.github.io/bespoken-training/index.html";
  var RETURN_HERE = true;

  var SUPABASE_URL = "https://zqcwhsxaawmrckbglcim.supabase.co";
  var ANON_KEY = "sb_publishable_0x-TxeUzQaB1_rsP7bnrRw_jBR9icOD"; // public (publishable) key

  var SESSION_KEY = "bt-session";
  var LAST_KEY = "bt-last-activity";
  var OUT_KEY = "bt-idle-signed-out";     // broadcast: one tab signed out
  var NUDGE_KEY = "bt-idle-nudge";         // broadcast: check the clock now
  var TAB_PREFIX = "bt-idle-tab-";         // one entry per open tab: has unsaved work?

  var IDLE_MS = Math.round(IDLE_MINUTES * 60000);
  var WARN_MS = Math.min(WARN_SECONDS * 1000, IDLE_MS);
  var TICK_MS = 5000;                      // routine check (browsers slow this in hidden tabs)
  var WRITE_EVERY_MS = Math.min(5000, Math.max(500, Math.floor(IDLE_MS / 10)));
  var ROLE_RETRY_MS = 20000;
  var WORKER_FRESH_MS = 3 * 60000;         // a tab entry older than this is ignored
  var WAIT_FOR_OTHER_TABS_MS = 45000;      // longest wait for another tab to save its work
  var NETWORK_TIMEOUT_MS = 8000;

  var TAB_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);

  function duration(seconds){
    seconds = Math.round(seconds);
    if (seconds >= 60 && seconds % 60 === 0){
      var m = seconds / 60;
      return m + (m === 1 ? " minute" : " minutes");
    }
    return seconds + (seconds === 1 ? " second" : " seconds");
  }
  var WARN_TEXT = "You'll be signed out in " + duration(WARN_MS / 1000) +
    " because there has been no activity. Stay signed in?";
  var SIGNED_OUT_TEXT = "You were signed out after " + duration(IDLE_MS / 1000) +
    " of inactivity. Please sign in again.";
  var SAVE_FAILED_TEXT = "We could not save your progress. Please sign in again to continue.";

  // ---- storage helpers ----
  function lsGet(k){ try { return localStorage.getItem(k); } catch(e){ return null; } }
  function lsSet(k, v){ try { localStorage.setItem(k, v); } catch(e){} }
  function lsDel(k){ try { localStorage.removeItem(k); } catch(e){} }

  function readSession(){
    try {
      var o = JSON.parse(lsGet(SESSION_KEY) || "null");
      var s = o && (o.access_token ? o : (o.currentSession || o.session));
      return s && s.access_token ? s : null;
    } catch(e){ return null; }
  }
  function jwtSub(token){
    try {
      var part = String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      while (part.length % 4) part += "=";
      return JSON.parse(atob(part)).sub || null;
    } catch(e){ return null; }
  }
  function uidOf(s){
    return (s && s.user && s.user.id) || (s && jwtSub(s.access_token)) || null;
  }
  function getLast(){
    var v = parseInt(lsGet(LAST_KEY), 10);
    return isFinite(v) ? v : null;
  }

  // ---- state ----
  var role = "none";         // none | checking | student | staff | unknown
  var roleRetried = false;
  var lastUid;               // undefined until the first check
  var lastWrite = 0;
  var warningShown = false;
  var signingOut = false;
  var outSeen = false;       // another tab already signed out
  var saver = null;
  var timer = null;

  function touch(){
    var now = Date.now();
    lastWrite = now;
    lsSet(LAST_KEY, String(now));
  }

  // Arriving through a session handoff (or an email sign-in link) counts as activity.
  var arrivedWithTokens = /(^|[#&])(bt_access_token|access_token)=/.test(location.hash || "");

  // ---- activity ----
  function pastDeadline(){
    var last = getLast();
    return last !== null && Date.now() - last >= IDLE_MS;
  }
  // Called for every input event. Activity after the deadline does not bring
  // the session back (e.g. touching the trackpad after waking the laptop).
  function onActivity(){
    if (role === "staff" || warningShown || signingOut) return;
    if (Date.now() - lastWrite < WRITE_EVERY_MS) return;
    if (readSession() && pastDeadline()){ check(); return; }
    touch();
  }
  ["mousemove", "mousedown", "click", "keydown", "wheel", "touchstart", "pointerdown"].forEach(function(t){
    window.addEventListener(t, onActivity, { capture: true, passive: true });
  });
  window.addEventListener("scroll", onActivity, { capture: true, passive: true });

  // Audio playing or being recorded keeps the session going.
  var mediaEls = [];
  var recorders = [];
  try {
    var origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function(){
      if (mediaEls.indexOf(this) === -1) mediaEls.push(this);
      return origPlay.apply(this, arguments);
    };
  } catch(e){}
  try {
    if (window.MediaRecorder){
      var origStart = MediaRecorder.prototype.start;
      MediaRecorder.prototype.start = function(){
        if (recorders.indexOf(this) === -1) recorders.push(this);
        return origStart.apply(this, arguments);
      };
    }
  } catch(e){}
  function mediaActive(){
    var active = false;
    mediaEls = mediaEls.filter(function(el){
      var playing = !el.paused && !el.ended;
      if (playing) active = true;
      return playing;
    });
    recorders = recorders.filter(function(r){
      var rec = r.state === "recording" || r.state === "paused";
      if (r.state === "recording") active = true;
      return rec;
    });
    var dom = document.querySelectorAll ? document.querySelectorAll("audio, video") : [];
    for (var i = 0; i < dom.length; i++){ if (!dom[i].paused && !dom[i].ended) active = true; }
    try { if (window.speechSynthesis && speechSynthesis.speaking) active = true; } catch(e){}
    return active;
  }

  // ---- role (staff are exempt) ----
  function checkRole(uid){
    var s = readSession();
    if (!s || uidOf(s) !== uid) return;
    role = "checking";
    withTimeout(fetch(SUPABASE_URL + "/rest/v1/profiles?id=eq." + encodeURIComponent(uid) + "&select=is_admin,is_trainer", {
      headers: { "apikey": ANON_KEY, "Authorization": "Bearer " + s.access_token }
    })).then(function(res){
      if (!res.ok) throw new Error("status " + res.status);
      return res.json();
    }).then(function(rows){
      if (lastUid !== uid) return;
      var p = Array.isArray(rows) && rows[0];
      if (!p) throw new Error("no profile");
      role = (p.is_admin || p.is_trainer) ? "staff" : "student";
      if (role === "staff"){ hideDialog(); lsDel(TAB_PREFIX + TAB_ID); }
      check();
    }).catch(function(){
      if (lastUid !== uid) return;
      role = "unknown";           // timer stays off
      if (!roleRetried){
        roleRetried = true;
        setTimeout(function(){ if (lastUid === uid && role === "unknown") checkRole(uid); }, ROLE_RETRY_MS);
      }
    });
  }

  function onSessionChange(uid, firstCheck){
    var signedIn = uid && (firstCheck ? arrivedWithTokens : true);
    lastUid = uid;
    roleRetried = false;
    hideDialog();
    if (!uid){ role = "none"; return; }
    if (signedIn) touch();        // a new sign-in starts the clock fresh
    role = "checking";
    checkRole(uid);
  }

  // ---- the clock ----
  function schedule(ms){
    clearTimeout(timer);
    timer = setTimeout(check, Math.max(250, Math.min(ms, TICK_MS)));
  }

  function check(){
    var s = readSession();
    var uid = s ? uidOf(s) : null;
    if (lastUid === undefined || uid !== lastUid) onSessionChange(uid, lastUid === undefined);
    if (role !== "student" || signingOut){ schedule(TICK_MS); return; }

    var now = Date.now();
    var last = getLast();
    if (last === null || last > now + 60000){ touch(); last = Date.now(); }
    if (!warningShown && now - last < IDLE_MS && mediaActive()){ touch(); last = Date.now(); }
    writeTabEntry();

    var left = last + IDLE_MS - now;
    if (left <= 0){ expire(); return; }
    if (left <= WARN_MS){
      showWarning(left);
      schedule(Math.min(1000, left));
    } else {
      if (warningShown) hideDialog();
      schedule(left - WARN_MS);
    }
  }

  // ---- other tabs with unsaved work ----
  function hasWork(){
    try { return !!(saver && saver.hasWork()); } catch(e){ return false; }
  }
  function writeTabEntry(work){
    if (role !== "student") return;
    lsSet(TAB_PREFIX + TAB_ID, JSON.stringify({ work: work === undefined ? hasWork() : work, seen: Date.now() }));
  }
  function otherTabsWithWork(){
    var n = 0, now = Date.now();
    try {
      for (var i = localStorage.length - 1; i >= 0; i--){
        var k = localStorage.key(i);
        if (!k || k.indexOf(TAB_PREFIX) !== 0 || k === TAB_PREFIX + TAB_ID) continue;
        var e = JSON.parse(localStorage.getItem(k) || "null");
        if (!e || now - (e.seen || 0) > WORKER_FRESH_MS){ localStorage.removeItem(k); continue; }
        if (e.work) n++;
      }
    } catch(e){}
    return n;
  }
  function waitForOtherTabs(){
    var until = Date.now() + WAIT_FOR_OTHER_TABS_MS;
    if (otherTabsWithWork()) lsSet(NUDGE_KEY, String(Date.now()));   // wake them so they save
    return new Promise(function(resolve){
      (function poll(){
        if (outSeen || !otherTabsWithWork() || Date.now() >= until) return resolve();
        setTimeout(poll, 1000);
      })();
    });
  }

  // ---- signing out ----
  function withTimeout(p){
    return Promise.race([p, new Promise(function(_, reject){
      setTimeout(function(){ reject(new Error("timeout")); }, NETWORK_TIMEOUT_MS);
    })]);
  }
  function logout(token){
    // scope=local: ends this browser's session only, not the student's other devices.
    return withTimeout(fetch(SUPABASE_URL + "/auth/v1/logout?scope=local", {
      method: "POST",
      headers: { "apikey": ANON_KEY, "Authorization": "Bearer " + token }
    }));
  }
  // Revokes the refresh token. If the access token has already expired, get a
  // fresh one first so the sign-out is accepted.
  function revoke(s){
    if (!s || !s.access_token) return Promise.resolve();
    return logout(s.access_token).then(function(res){
      if (res.ok || !(res.status === 401 || res.status === 403) || !s.refresh_token) return;
      return withTimeout(fetch(SUPABASE_URL + "/auth/v1/token?grant_type=refresh_token", {
        method: "POST",
        headers: { "apikey": ANON_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: s.refresh_token })
      })).then(function(r){
        if (!r.ok) return null;
        return r.json().then(function(d){ return d && d.access_token ? logout(d.access_token) : null; });
      });
    }).catch(function(){});
  }
  function clearTokens(){
    lsDel(SESSION_KEY);
    lsDel(LAST_KEY);
    lsDel(TAB_PREFIX + TAB_ID);
    [window.localStorage, window.sessionStorage].forEach(function(store){
      try {
        for (var i = store.length - 1; i >= 0; i--){
          var k = store.key(i);
          if (k && /^sb-.+-auth-token$/.test(k)) store.removeItem(k);
        }
      } catch(e){}
    });
  }
  function signInUrl(){
    var u = SIGN_IN_URL + (SIGN_IN_URL.indexOf("?") === -1 ? "?" : "&") + "signed_out=idle";
    if (RETURN_HERE) u += "&return_to=" + encodeURIComponent(location.href.split("#")[0]);
    return u;
  }
  function leave(){
    try { if (saver && saver.leave) saver.leave(); } catch(e){}
    location.href = signInUrl();
  }
  function runSaver(){
    if (!hasWork()) return Promise.resolve(true);
    return Promise.resolve().then(function(){ return saver.save(); })
      .then(function(ok){ return ok === true; }, function(){ return false; });
  }

  // The deadline has passed in this tab.
  function expire(){
    if (signingOut) return;
    signingOut = true;
    clearTimeout(timer);
    if (warningShown) setDialog("saving");
    var saved;
    runSaver().then(function(ok){
      saved = ok;
      writeTabEntry(false);
      return waitForOtherTabs();
    }).then(function(){
      if (outSeen) return;
      return revoke(readSession());
    }).then(function(){
      clearTokens();
      if (!outSeen) lsSet(OUT_KEY, JSON.stringify({ at: Date.now(), by: TAB_ID }));
      if (saved) leave(); else setDialog("failed");
    });
  }

  // Another tab signed out.
  function followSignOut(){
    outSeen = true;
    if (signingOut || role === "staff") return;
    signingOut = true;
    clearTimeout(timer);
    clearTokens();
    runSaver().then(function(ok){ if (ok) leave(); else setDialog("failed"); });
  }

  // ---- the dialog ----
  var dlg = null, countEl = null, titleEl = null, textEl = null, btn = null, countRow = null;
  var dialogMode = null, returnFocus = null;

  function injectStyle(){
    if (document.getElementById("bt-idle-style")) return;
    var st = document.createElement("style");
    st.id = "bt-idle-style";
    st.textContent =
      ".bt-idle{border:0;border-radius:14px;padding:24px 24px 20px;max-width:420px;width:calc(100% - 32px);" +
        "background:#ffffff;color:#1b1f2a;font:16px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;" +
        "box-shadow:0 18px 50px rgba(0,0,0,.45);}" +
      ".bt-idle:not([open]){display:none;}" +
      ".bt-idle.bt-idle-fallback{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:2147483647;margin:0;}" +
      ".bt-idle::backdrop{background:rgba(10,12,20,.6);}" +
      ".bt-idle h2{margin:0 0 8px;font:600 1.2rem/1.3 Georgia,serif;color:#1b1f2a;}" +
      ".bt-idle p{margin:0 0 12px;}" +
      ".bt-idle .bt-idle-count{color:#454c5e;font-size:15px;}" +
      ".bt-idle .bt-idle-count strong{color:#1b1f2a;font-variant-numeric:tabular-nums;}" +
      ".bt-idle button{font:inherit;font-weight:600;min-height:44px;padding:10px 18px;border-radius:10px;" +
        "border:1px solid #1d3fb8;background:#1d3fb8;color:#ffffff;cursor:pointer;}" +
      ".bt-idle button:hover{background:#16318f;}" +
      ".bt-idle button:focus-visible{outline:3px solid #f0a500;outline-offset:2px;}" +
      ".bt-idle button[hidden]{display:none;}";
    (document.head || document.documentElement).appendChild(st);
  }

  function buildDialog(){
    if (dlg) return;
    injectStyle();
    dlg = document.createElement("dialog");
    dlg.id = "bt-idle-dialog";
    dlg.className = "bt-idle";
    dlg.setAttribute("role", "alertdialog");
    dlg.setAttribute("tabindex", "-1");
    dlg.setAttribute("aria-labelledby", "bt-idle-title");
    dlg.setAttribute("aria-describedby", "bt-idle-text");
    dlg.innerHTML =
      '<h2 id="bt-idle-title"></h2>' +
      '<p id="bt-idle-text"></p>' +
      '<p class="bt-idle-count" id="bt-idle-count-row">Time left: <strong id="bt-idle-count" role="timer" aria-live="off"></strong></p>' +
      '<button type="button" id="bt-idle-btn"></button>';
    document.body.appendChild(dlg);
    titleEl = dlg.querySelector("#bt-idle-title");
    textEl = dlg.querySelector("#bt-idle-text");
    countEl = dlg.querySelector("#bt-idle-count");
    countRow = dlg.querySelector("#bt-idle-count-row");
    btn = dlg.querySelector("#bt-idle-btn");
    btn.addEventListener("click", onButton);
    // Escape means "Stay signed in" during the warning; otherwise the dialog stays.
    dlg.addEventListener("cancel", function(e){
      e.preventDefault();
      if (dialogMode === "warning") staySignedIn();
    });
  }

  function openDialog(){
    if (dlg.open) return;
    returnFocus = document.activeElement;
    if (typeof dlg.showModal === "function"){
      try { dlg.showModal(); } catch(e){ dlg.setAttribute("open", ""); dlg.classList.add("bt-idle-fallback"); }
    } else {
      dlg.setAttribute("open", "");
      dlg.classList.add("bt-idle-fallback");
    }
  }

  function setDialog(mode, msLeft){
    if (!document.body) return;
    buildDialog();
    dialogMode = mode;
    btn.hidden = false;
    btn.disabled = false;
    countRow.hidden = mode !== "warning";
    if (mode === "warning"){
      titleEl.textContent = "Are you still there?";
      textEl.textContent = WARN_TEXT;
      btn.textContent = "Stay signed in";
      updateCount(msLeft);
    } else if (mode === "saving"){
      titleEl.textContent = "Signing you out";
      textEl.textContent = "Saving your progress first. This takes a moment.";
      btn.hidden = true;
    } else if (mode === "failed"){
      titleEl.textContent = "Please sign in again";
      textEl.textContent = SAVE_FAILED_TEXT;
      btn.textContent = "Sign in again";
    }
    openDialog();
    if (mode === "saving") dlg.focus(); else btn.focus();
  }

  function updateCount(msLeft){
    var s = Math.max(0, Math.ceil(msLeft / 1000));
    countEl.textContent = Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2);
  }

  function showWarning(msLeft){
    if (warningShown && dialogMode === "warning"){ updateCount(msLeft); return; }
    warningShown = true;
    setDialog("warning", msLeft);
  }

  function hideDialog(){
    warningShown = false;
    dialogMode = null;
    if (!dlg || !dlg.open) return;
    if (typeof dlg.close === "function" && !dlg.classList.contains("bt-idle-fallback")) dlg.close();
    else dlg.removeAttribute("open");
    dlg.classList.remove("bt-idle-fallback");
    if (returnFocus && returnFocus.focus && document.contains(returnFocus)){
      try { returnFocus.focus(); } catch(e){}
    }
    returnFocus = null;
  }

  function staySignedIn(){
    if (signingOut) return;
    touch();
    hideDialog();
    check();
  }

  function onButton(){
    if (dialogMode === "warning") staySignedIn();
    else if (dialogMode === "failed") leave();
  }

  // ---- events ----
  window.addEventListener("storage", function(e){
    if (e.storageArea && e.storageArea !== window.localStorage) return;
    if (e.key === OUT_KEY){ if (e.newValue) followSignOut(); return; }
    if (e.key === LAST_KEY || e.key === SESSION_KEY || e.key === NUDGE_KEY || e.key === null){
      if (!signingOut) check();
    }
  });
  document.addEventListener("visibilitychange", function(){
    if (document.visibilityState === "visible" && !signingOut) check();
  });
  window.addEventListener("focus", function(){ if (!signingOut) check(); });
  window.addEventListener("pageshow", function(){ if (!signingOut) check(); });
  window.addEventListener("pagehide", function(){ lsDel(TAB_PREFIX + TAB_ID); });
  setInterval(function(){ if (!signingOut) check(); }, 60000);   // safety net after sleep

  check();

  window.IdleTimeout = {
    IDLE_MINUTES: IDLE_MINUTES,
    WARN_SECONDS: WARN_SECONDS,
    signedOutMessage: SIGNED_OUT_TEXT,
    setSaver: function(s){ saver = s || null; if (role === "student") writeTabEntry(); },
    activity: function(){
      if (role === "staff" || warningShown || signingOut) return;
      if (readSession() && pastDeadline()){ check(); return; }
      touch();
    },
    // For tests and support: the current state, without tokens.
    _state: function(){ return { role: role, warningShown: warningShown, signingOut: signingOut, last: getLast() }; }
  };
})();
