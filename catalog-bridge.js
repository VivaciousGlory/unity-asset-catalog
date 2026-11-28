/**
 * Unity Asset Catalog: bridge between the GitHub Pages site and the Apps Script backend.
 *
 * Your existing index.html calls google.script.run.getCatalog() / getThumbs(). On GitHub Pages
 * those don't exist, so this file provides them: it shows a "Sign in with Google" screen, then
 * sends each call to the Apps Script with the visitor's sign-in, and caches the answers in the
 * browser so repeat visits are fast.
 *
 * Add it as the FIRST script inside <head> of index.html:
 *     <script src="catalog-bridge.js"></script>
 *
 * Fill in the two values below.
 */
(function () {
  'use strict';

  var CONFIG = {
    // From Google Cloud Console > Google Auth Platform > Clients
    clientId: '380084324088-l8uk1jeqjgjhbhvcdlvci4hbve41kn31.apps.googleusercontent.com',
    // Your Apps Script web app link (Deploy > Manage deployments), ending in /exec
    apiUrl: 'https://script.google.com/macros/s/AKfycbx8iJ4uCU2wzBT4A3WxO4_RQLmoEjZ5PTtZtrsiCAFpg5bpMmL4V3PsCtwt4GYlg58/exec'
  };
  // When the page is opened through the one short link, the Cloudflare worker sets
  // window.UAC_CONFIG = {apiUrl, noSignIn: true}: no sign-in, the worker adds the key.
  var PAGE_CFG = window.UAC_CONFIG || {};
  if (PAGE_CFG.apiUrl) CONFIG.apiUrl = PAGE_CFG.apiUrl;
  var NO_SIGNIN = PAGE_CFG.noSignIn === true;

  // On GitHub Pages the catalog data (data.js) and screenshots (thumbs/) are published next to the
  // page, so it needs no server and no sign-in: leave google.script undefined and let index.html
  // load them directly. (The Cloudflare link sets UAC_CONFIG.apiUrl and keeps using the server.)
  if (PAGE_CFG.static === true || (/\.github\.io$/.test(location.hostname) && !PAGE_CFG.apiUrl)) return;

  var THUMB_MAX_AGE = 7 * 24 * 3600 * 1000; // keep screenshots in the browser for a week
  var TOKEN_KEY = 'uac:token';

  /* ---------- small IndexedDB store (falls back to "no cache" if the browser blocks it) ---------- */

  var dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise(function (resolve) {
        try {
          var req = indexedDB.open('unity-asset-catalog', 1);
          req.onupgradeneeded = function () { req.result.createObjectStore('kv'); };
          req.onsuccess = function () { resolve(req.result); };
          req.onerror = function () { resolve(null); };
        } catch (e) { resolve(null); }
      });
    }
    return dbPromise;
  }
  function dbGetMany(keys) {
    return db().then(function (d) {
      if (!d || !keys.length) return {};
      return new Promise(function (resolve) {
        var out = {};
        try {
          var store = d.transaction('kv', 'readonly').objectStore('kv');
          var left = keys.length;
          keys.forEach(function (k) {
            var r = store.get(k);
            r.onsuccess = function () { if (r.result !== undefined) out[k] = r.result; if (--left === 0) resolve(out); };
            r.onerror = function () { if (--left === 0) resolve(out); };
          });
        } catch (e) { resolve(out); }
      });
    });
  }
  function dbGet(key) { return dbGetMany([key]).then(function (o) { return o[key]; }); }
  function dbSetMany(entries) {
    return db().then(function (d) {
      if (!d) return;
      try {
        var store = d.transaction('kv', 'readwrite').objectStore('kv');
        Object.keys(entries).forEach(function (k) { store.put(entries[k], k); });
      } catch (e) { /* storage full or blocked: skip caching */ }
    });
  }

  /* ---------- sign-in ---------- */

  var token = null;
  var waiting = [];

  // Two kinds of token: a Google sign-in token (lasts ~1 hour, this tab only) and the catalog's
  // own "remember me" pass starting with "s1." (lasts 30 days, saved on this device).
  var SESSION_KEY = 'uac:session';
  function payload(t) {
    try {
      var p = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      while (p.length % 4) p += '=';
      return JSON.parse(atob(p));
    } catch (e) { return {}; }
  }
  function tokenExpiry(t) {
    var p = payload(t);
    return t.indexOf('s1.') === 0 ? Number(p.x) || 0 : (p.exp || 0) * 1000;
  }
  function tokenEmail(t) { var p = payload(t); return p.e || p.email || ''; }
  function validToken(t) { return !!t && tokenExpiry(t) - Date.now() > 2 * 60 * 1000; }

  try {
    var savedSession = localStorage.getItem(SESSION_KEY);
    var savedToken = sessionStorage.getItem(TOKEN_KEY);
    if (validToken(savedSession)) token = savedSession;
    else if (validToken(savedToken)) token = savedToken;
  } catch (e) {}

  function rememberSession(s) {
    if (!s || s.indexOf('s1.') !== 0) return;
    token = s;
    try { localStorage.setItem(SESSION_KEY, s); sessionStorage.removeItem(TOKEN_KEY); } catch (e) {}
  }

  function getToken() {
    if (NO_SIGNIN) return Promise.resolve('link');
    if (validToken(token)) return Promise.resolve(token);
    token = null;
    if (!gate || gate.style.display !== 'flex') showGate(); // keep any message already on screen
    return new Promise(function (resolve) { waiting.push(resolve); });
  }

  function onCredential(resp) {
    token = resp.credential;
    try { sessionStorage.setItem(TOKEN_KEY, token); } catch (e) {}
    hideGate();
    waiting.splice(0).forEach(function (resolve) { resolve(token); });
  }

  function signOut(message) {
    token = null;
    try { sessionStorage.removeItem(TOKEN_KEY); localStorage.removeItem(SESSION_KEY); } catch (e) {}
    if (window.google && google.accounts && google.accounts.id) google.accounts.id.disableAutoSelect();
    showGate(message);
  }

  /* ---------- sign-in screen ---------- */

  var gate = null, gateMsg = null, gateBtn = null, gisReady = false;

  function buildGate() {
    if (gate) return;
    gate = document.createElement('div');
    gate.setAttribute('style',
      'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;' +
      'background:#111;color:#eee;font:15px -apple-system,Segoe UI,Roboto,sans-serif;padding:16px');
    gate.innerHTML =
      '<div style="max-width:420px;width:100%;text-align:center;background:#1b1b1b;border:1px solid #2c2c2c;border-radius:14px;padding:32px 24px">' +
      '<h2 style="margin:0 0 8px;font-size:22px">Unity Asset Catalog</h2>' +
      '<p style="margin:0 0 20px;color:#aaa">Sign in with the Google account the catalog folder is shared with.</p>' +
      '<div data-btn style="display:flex;justify-content:center;min-height:44px"></div>' +
      '<p data-msg style="margin:18px 0 0;color:#f2a65a;display:none"></p></div>';
    gateMsg = gate.querySelector('[data-msg]');
    gateBtn = gate.querySelector('[data-btn]');
    gate.style.display = 'none';
    (document.body || document.documentElement).appendChild(gate);
  }

  function showGate(message) {
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', function () { if (!validToken(token)) showGate(message); });
      return;
    }
    buildGate();
    var sameAsShown = gate.style.display === 'flex' && gateMsg.textContent === (message || '') && gateBtn.childNodes.length;
    gate.style.display = 'flex';
    gateMsg.style.display = message ? 'block' : 'none';
    gateMsg.textContent = message || '';
    if (gisReady && !sameAsShown) { // several waiting calls ask for sign-in at once: only set it up once
      gateBtn.innerHTML = '';
      google.accounts.id.renderButton(gateBtn, { theme: 'filled_black', size: 'large', shape: 'pill', text: 'signin_with' });
      if (!message) google.accounts.id.prompt(); // one-tap / automatic sign-in for returning visitors
    }
  }

  function hideGate() { if (gate) gate.style.display = 'none'; }

  function loadGoogleSignIn() {
    var s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = function () {
      attachScriptApi(); // in case the sign-in library replaced window.google
      google.accounts.id.initialize({
        client_id: CONFIG.clientId,
        callback: onCredential,
        auto_select: true,            // returning visitors are signed in automatically
        cancel_on_tap_outside: false,
        use_fedcm_for_prompt: true
      });
      gisReady = true;
      if (!validToken(token)) showGate(gateMsg && gateMsg.textContent);
    };
    s.onerror = function () { showGate('Could not load Google sign-in. Check your connection and reload.'); };
    (document.head || document.documentElement).appendChild(s);
  }

  /* ---------- calling the Apps Script ---------- */

  function call(fn, args, authFailures) {
    authFailures = authFailures || 0;
    return getToken().then(function (t) {
      return fetch(CONFIG.apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // "simple" request: no CORS preflight
        body: JSON.stringify({ fn: fn, args: args, token: t })
      }).then(function (r) { return r.json(); });
    }).then(function (data) {
      if (data.ok) { rememberSession(data.session); return data.result; }
      if (NO_SIGNIN) throw new Error('The catalog link was rejected (' + (data.error || 'error') + '). The link code may have changed.');
      if (data.error === 'auth') {
        if (authFailures >= 2) throw new Error('Sign-in was rejected by the catalog server (check that CLIENT_ID matches in Code.gs and catalog-bridge.js).');
        signOut('Please sign in again.');
        return call(fn, args, authFailures + 1);
      }
      if (data.error === 'denied') {
        signOut('The catalog isn\'t shared with ' + (data.email || 'this account') +
          '. Sign in with a different account, or ask the owner to share the folder with you.');
        return call(fn, args, authFailures);
      }
      throw new Error(data.message || data.error || 'Unknown error from the catalog server');
    });
  }

  /** Catalog: reuse the copy saved in this browser unless the server says it changed. */
  function getCatalog() {
    return dbGet('catalog').then(function (saved) {
      return call('getCatalogIfChanged', [saved ? saved.version : null]).then(function (res) {
        if (res === null && saved) return saved.text;
        if (res === null) return call('getCatalog', []);
        dbSetMany({ catalog: res });
        return res.text;
      });
    });
  }

  /** Screenshots: serve from this browser when saved, fetch only the missing ones. */
  function getThumbs(names) {
    names = (names || []).slice(0, 12);
    var keys = names.map(function (n) { return 'thumb:' + n; });
    return dbGetMany(keys).then(function (saved) {
      var out = {}, missing = [], now = Date.now();
      names.forEach(function (n) {
        var s = saved['thumb:' + n];
        if (s && now - s.at < THUMB_MAX_AGE) out[n] = s.url; else missing.push(n);
      });
      if (!missing.length) return out;
      return call('getThumbs', [missing]).then(function (fresh) {
        var toSave = {};
        Object.keys(fresh || {}).forEach(function (n) {
          out[n] = fresh[n];
          toSave['thumb:' + n] = { url: fresh[n], at: now };
        });
        dbSetMany(toSave);
        return out;
      });
    });
  }

  var handlers = { getCatalog: getCatalog, getThumbs: getThumbs };

  /* ---------- google.script.run look-alike ---------- */

  function runner(onSuccess, onFailure, userObject) {
    return new Proxy({}, {
      get: function (_, prop) {
        if (prop === 'withSuccessHandler') return function (f) { return runner(f, onFailure, userObject); };
        if (prop === 'withFailureHandler') return function (f) { return runner(onSuccess, f, userObject); };
        if (prop === 'withUserObject') return function (o) { return runner(onSuccess, onFailure, o); };
        if (typeof prop !== 'string' || prop === 'then') return undefined;
        return function () {
          var args = Array.prototype.slice.call(arguments);
          var p = handlers[prop] ? handlers[prop].apply(null, args) : call(prop, args);
          p.then(function (result) {
            if (onSuccess) onSuccess(result, userObject);
          }, function (err) {
            if (onFailure) onFailure(err instanceof Error ? err : new Error(String(err)), userObject);
            else console.error('[catalog]', prop, err);
          });
        };
      }
    });
  }

  var scriptApi = {
    run: runner(null, null, undefined),
    host: { close: function () {}, setHeight: function () {}, setWidth: function () {}, editor: { focus: function () {} } },
    url: {
      getLocation: function (cb) {
        var params = {}, parameters = {};
        new URLSearchParams(location.search).forEach(function (v, k) {
          if (!(k in params)) params[k] = v;
          (parameters[k] = parameters[k] || []).push(v);
        });
        cb({ hash: location.hash.replace(/^#/, ''), parameter: params, parameters: parameters });
      }
    }
  };

  function attachScriptApi() {
    window.google = window.google || {};
    if (window.google.script !== scriptApi) window.google.script = scriptApi;
  }

  /* ---------- start ---------- */

  attachScriptApi();
  if (!NO_SIGNIN) {
    loadGoogleSignIn();
    if (!validToken(token)) showGate();
  }

  // Small "Switch account" link, bottom-left (only on the sign-in version)
  if (!NO_SIGNIN) document.addEventListener('DOMContentLoaded', function () {
    var a = document.createElement('a');
    a.href = '#';
    a.textContent = 'Switch account';
    a.setAttribute('style', 'position:fixed;left:10px;bottom:8px;z-index:2147483646;font:12px sans-serif;color:#888;opacity:.7');
    a.title = tokenEmail(token || '') || '';
    a.onclick = function (e) { e.preventDefault(); signOut(''); location.reload(); };
    document.body.appendChild(a);
  });
})();
