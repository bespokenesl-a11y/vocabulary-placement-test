/*
 * student-session.js — fetch helper for the student pages (index.html, retest.html).
 * Same approach as staff-session.js in bespoken-training (PR #13).
 *
 * Supabase access tokens last about an hour. The refresh token saved in
 * bt-session gets a new one without asking the student to sign in again.
 *
 *   var authFetch = StudentSession.createAuthFetch({ url, anonKey, storageKey });
 *   authFetch("/rest/v1/...", { method: "PATCH", body: ... })  // Promise<Response>
 *
 * Before a request: if the access token expires within 60 seconds, renew first.
 * After a request: on 401, or an expired-JWT error, renew once and retry once.
 * If renewal is refused, the promise rejects with an Error whose
 * sessionExpired is true. Unlike the staff pages this never navigates away,
 * so the page can keep the student's results on screen and offer sign-in.
 *
 * StudentSession.pending keeps a scored result that has not been saved yet
 * (localStorage, per page, per student, 7 days) so it can be re-sent after
 * the student signs in again.
 *
 * Never log tokens.
 */
(function(){
  "use strict";

  var EARLY_REFRESH_SECONDS = 60;
  var EXPIRED_BODY = /JWT expired|token is expired|bad_jwt/i;
  var EXPIRED_MESSAGE = "Your session expired. Please sign in again to save.";

  function decodeExp(token){
    try {
      var part = String(token).split(".")[1];
      if (!part) return null;
      part = part.replace(/-/g, "+").replace(/_/g, "/");
      while (part.length % 4) part += "=";
      var payload = JSON.parse(atob(part));
      return typeof payload.exp === "number" ? payload.exp : null;
    } catch(e){ return null; }
  }

  function expiredError(){
    var e = new Error(EXPIRED_MESSAGE);
    e.sessionExpired = true;
    return e;
  }

  function createAuthFetch(cfg){
    var SUPABASE_URL = cfg.url;
    var ANON_KEY = cfg.anonKey;
    var STORAGE_KEY = cfg.storageKey || "bt-session";

    var refreshing = null;   // one renewal at a time, shared by parallel requests

    function loadSession(){
      try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"); }
      catch(e){ return null; }
    }

    function expiresSoon(session){
      var exp = session && decodeExp(session.access_token);
      if (!exp) return false;  // unknown: let the server decide
      return exp - Date.now() / 1000 < EARLY_REFRESH_SECONDS;
    }

    // Resolves to the new session, or null if renewal was refused.
    // Rejects if the server could not be reached (not an expired session).
    function refreshSession(){
      if (refreshing) return refreshing;
      var before = loadSession();
      refreshing = (function(){
        if (!before || !before.refresh_token) return Promise.resolve(null);
        return fetch(SUPABASE_URL + "/auth/v1/token?grant_type=refresh_token", {
          method: "POST",
          headers: { "apikey": ANON_KEY, "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: before.refresh_token })
        }).then(function(res){
          if (!res.ok) {
            // Another tab may have renewed with this same token already.
            var now = loadSession();
            if (now && now.access_token && now.access_token !== before.access_token && !expiresSoon(now)) return now;
            return null;
          }
          return res.json().then(function(data){
            if (!data || !data.access_token) return null;
            var next = {};
            for (var k in before) next[k] = before[k];
            next.access_token = data.access_token;
            next.refresh_token = data.refresh_token || before.refresh_token;
            if (data.expires_in) next.expires_in = data.expires_in;
            next.issued_at = Date.now();
            localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
            return next;
          });
        });
      })();
      var clear = function(){ refreshing = null; };
      refreshing.then(clear, clear);
      return refreshing;
    }

    function send(path, opts, session){
      var headers = {
        "apikey": ANON_KEY,
        "Authorization": "Bearer " + ((session && session.access_token) || ""),
        "Content-Type": "application/json"
      };
      if (opts.headers){ for (var k in opts.headers){ headers[k] = opts.headers[k]; } }
      var init = {};
      for (var o in opts){ if (o !== "headers") init[o] = opts[o]; }
      init.headers = headers;
      return fetch(SUPABASE_URL + path, init);
    }

    function looksExpired(res){
      if (res.ok) return Promise.resolve(false);
      if (res.status === 401) return Promise.resolve(true);
      return res.clone().text().then(function(t){ return EXPIRED_BODY.test(t || ""); })
        .catch(function(){ return false; });
    }

    return function authFetch(path, opts){
      opts = opts || {};
      var session = loadSession();
      if (!session || !session.access_token) return Promise.reject(expiredError());
      var refreshed;  // undefined: not tried; session: renewed; false: refused
      var ready = expiresSoon(session)
        ? refreshSession().then(function(next){ refreshed = next || false; return next || session; },
                                function(){ return session; })  // offline: try the old token anyway
        : Promise.resolve(session);

      return ready.then(function(current){
        return send(path, opts, current).then(function(res){
          return looksExpired(res).then(function(expired){
            if (!expired) return res;
            if (refreshed) return res;                         // already renewed: no loop
            if (refreshed === false) throw expiredError();     // renewal already refused
            return refreshSession().then(function(next){
              if (!next) throw expiredError();
              return send(path, opts, next);
            });
          });
        });
      });
    };
  }

  // ---- a scored result waiting to be saved ----
  var PENDING_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
  var pending = {
    put: function(key, userId, data){
      try { localStorage.setItem(key, JSON.stringify({ user_id: userId, saved_at: Date.now(), data: data })); }
      catch(e){ /* storage full or blocked: the result is still in memory on this page */ }
    },
    get: function(key, userId){
      try {
        var p = JSON.parse(localStorage.getItem(key) || "null");
        if (!p || p.user_id !== userId) return null;
        if (Date.now() - (p.saved_at || 0) > PENDING_MAX_AGE_MS){ localStorage.removeItem(key); return null; }
        return p.data;
      } catch(e){ return null; }
    },
    clear: function(key){ try { localStorage.removeItem(key); } catch(e){} }
  };

  window.StudentSession = {
    createAuthFetch: createAuthFetch,
    pending: pending,
    EXPIRED_MESSAGE: EXPIRED_MESSAGE
  };
})();
