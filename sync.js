/* MapMob PWA — optional Cloud Sync (sync.js)
 * =====================================================================
 * Sign in with Google or Kakao (Supabase Auth OAuth redirect), and the
 * thoughts, the five shared settings (group display names included) and the
 * photos follow the account to
 * another phone. Signed out, nothing here runs and the app stays exactly
 * the device-only app it always was.
 *
 * Design (work/mapmob-backend/sync_design.md):
 *   - The device store (localStorage + IndexedDB) is always the source of
 *     truth. The server is only the meeting point of two devices.
 *   - Zero dependencies: plain fetch() against Supabase Auth (GoTrue) and
 *     PostgREST, and the Cloudflare Worker for photo bytes (R2).
 *   - Public values only: Project URL, publishable (anon) key, Worker URL.
 *     The service_role key is never used. The session (access_token /
 *     refresh_token) lives only in this browser's localStorage
 *     ["mapmob:auth:v1"] and is never logged, never sent to GA4.
 *   - Signing out clears the session and the sync bookkeeping only. The
 *     thoughts and photos on this device stay untouched.
 *
 * Loaded as a plain classic script after the app script, so every app
 * function it hooks (saveThought, renderAll, t, mmTrack, …) is a global.
 */
(function(){
  'use strict';

  /* ---- public config (safe to ship: browser-facing values only) ---- */
  var SUPABASE_URL = 'https://oxwbhcssaomfoihwqtay.supabase.co';
  var SUPABASE_ANON_KEY = 'sb_publishable_QLBVeRLmbinLgzvuoxeJcQ_zA_xV9rU';
  var PHOTO_WORKER_URL = 'https://mapmobphotoworker.yeyoungp.workers.dev';
  var REDIRECT_URL = 'https://yeyoungp97.github.io/mapmob-pwa/';

  /* ---- local storage keys (identical to the app's own keys) ---- */
  var AUTH_KEY = 'mapmob:auth:v1';
  var SYNC_KEY = 'mapmob:sync:v1';
  var THOUGHT_PREFIX = 'mapmob:thought:';
  var TRASH_KEY = 'mapmob:trash:v1';
  var PHOTO_LS_PREFIX = 'mapmob:photo:';
  var PHOTO_DB_NAME = 'mapmob-photos';
  var PHOTO_DB_STORE = 'photos';
  var SETTING_KEYS = {
    lang: 'mapmob:lang:v1',
    autoConnect: 'mapmob:autoConnect:v1',
    recentSearches: 'mapmob:recentSearches:v1',
    onboarded: 'mapmob:onboarded:v1',
    groupNames: 'mapmob:groupNames:v1',
    emptyGroups: 'mapmob:emptyGroups:v1'
  };
  var REFRESH_MARGIN_SEC = 60;
  var SYNC_DEBOUNCE_MS = 2000;
  var PULL_PAGE_SIZE = 500;
  var PUSH_CHUNK = 100;
  var PURGED_MAX = 200;

  /* =====================================================================
     Small utilities
     ===================================================================== */

  function has(obj, key){ return Object.prototype.hasOwnProperty.call(obj, key); }

  function readJSON(key){
    try { var raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
  }
  function writeJSON(key, value){
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
  }
  function removeKey(key){ try { localStorage.removeItem(key); } catch (e) {} }
  function getItem(key){ try { return localStorage.getItem(key); } catch (e) { return null; } }
  function setItem(key, value){ try { localStorage.setItem(key, value); return true; } catch (e) { return false; } }

  function T(key, a, b, c, d){
    try { if (typeof window.t === 'function') return window.t(key, a, b, c, d); } catch (e) {}
    return key;
  }
  function track(name, params){
    try { if (typeof window.mmTrack === 'function') return window.mmTrack(name, params); } catch (e) {}
    return false;
  }
  function bucket(n){
    try { if (typeof window.mmCountBucket === 'function') return window.mmCountBucket(n); } catch (e) {}
    n = Number(n) || 0;
    return n <= 0 ? '0' : (n <= 3 ? '1-3' : '4+');
  }
  function toast(msg){
    try { if (typeof window.showToast === 'function' && msg) window.showToast(msg); } catch (e) {}
  }
  function enc(v){ return encodeURIComponent(String(v)); }

  function eachSeries(items, fn){
    var i = 0;
    function step(){
      if (i >= items.length) return Promise.resolve();
      var item = items[i++];
      return Promise.resolve().then(function(){ return fn(item); }).then(step);
    }
    return step();
  }

  function stableStringify(v){
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Object.prototype.toString.call(v) === '[object Array]'){
      return '[' + v.map(stableStringify).join(',') + ']';
    }
    var keys = Object.keys(v).sort();
    var parts = [];
    for (var i = 0; i < keys.length; i++){
      if (v[keys[i]] === undefined) continue;
      parts.push(JSON.stringify(keys[i]) + ':' + stableStringify(v[keys[i]]));
    }
    return '{' + parts.join(',') + '}';
  }

  function err(name, message, extra){
    var e = new Error(message || name);
    e.name = name;
    if (extra) for (var k in extra) { if (has(extra, k)) e[k] = extra[k]; }
    return e;
  }
  function netError(cause){ return err('NetworkError', (cause && cause.message) || 'network', { cause: cause }); }
  function authError(message, extra){ return err('AuthError', message, extra); }
  function httpError(status, detail){
    return err(status === 401 ? 'AuthError' : 'HttpError', 'http ' + status + (detail ? ' ' + String(detail).slice(0, 120) : ''), { status: status });
  }

  /* =====================================================================
     Session (Supabase Auth)
     ===================================================================== */

  function parseQuery(str){
    var out = {};
    String(str || '').split('&').forEach(function(pair){
      if (!pair) return;
      var i = pair.indexOf('=');
      var k = i < 0 ? pair : pair.slice(0, i);
      var v = i < 0 ? '' : pair.slice(i + 1);
      try { k = decodeURIComponent(k.replace(/\+/g, ' ')); } catch (e) {}
      try { v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) {}
      if (k) out[k] = v;
    });
    return out;
  }

  function b64urlDecode(part){
    var s = String(part).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    if (typeof TextDecoder !== 'undefined'){
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder().decode(bytes);
    }
    return decodeURIComponent(escape(bin));
  }

  function decodeJwt(token){
    var parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    try { return JSON.parse(b64urlDecode(parts[1])); } catch (e) { return null; }
  }

  function cleanEmail(v){
    if (v === null || v === undefined) return null;
    var s = String(v).trim();
    return s ? s : null;
  }

  /* One session shape, whether it came from the redirect hash or from a
     token refresh response: { access_token, refresh_token, expires_at,
     token_type, user: { id, email, name, provider } }. provider_token /
     provider_refresh_token from the OAuth redirect are deliberately dropped. */
  function buildSession(data, fallbackProvider){
    if (!data || !data.access_token) return null;
    var claims = decodeJwt(data.access_token) || {};
    var u = (data.user && typeof data.user === 'object') ? data.user : {};
    var meta = (u.user_metadata && typeof u.user_metadata === 'object') ? u.user_metadata : ((claims.user_metadata && typeof claims.user_metadata === 'object') ? claims.user_metadata : {});
    var app = (u.app_metadata && typeof u.app_metadata === 'object') ? u.app_metadata : ((claims.app_metadata && typeof claims.app_metadata === 'object') ? claims.app_metadata : {});
    var id = u.id || claims.sub || '';
    if (!id) return null;
    var email = cleanEmail(u.email !== undefined ? u.email : claims.email);
    var name = String(meta.name || meta.full_name || meta.nickname || '').trim();
    var provider = String(app.provider || claims.provider || fallbackProvider || '').toLowerCase();
    var expiresAt = Number(data.expires_at);
    if (!isFinite(expiresAt) || expiresAt <= 0){
      expiresAt = Math.floor(Date.now() / 1000) + (Number(data.expires_in) || 3600);
    }
    return {
      access_token: String(data.access_token),
      refresh_token: data.refresh_token ? String(data.refresh_token) : '',
      token_type: data.token_type ? String(data.token_type) : 'bearer',
      expires_at: expiresAt,
      user: { id: String(id), email: email, name: name, provider: provider }
    };
  }

  function getSession(){
    var s = readJSON(AUTH_KEY);
    if (!s || typeof s !== 'object' || !s.access_token || !s.user || !s.user.id) return null;
    return s;
  }
  function isSignedIn(){ return !!getSession(); }
  function saveSession(s){ return writeJSON(AUTH_KEY, s); }

  /* ---- OAuth redirect start (Google | Kakao through Supabase Auth) ---- */
  function oauthAuthorizeUrl(provider){
    provider = (provider === 'kakao') ? 'kakao' : 'google';
    return SUPABASE_URL + '/auth/v1/authorize?provider=' + enc(provider) + '&redirect_to=' + enc(REDIRECT_URL);
  }
  function signInWithOAuth(provider){
    provider = (provider === 'kakao') ? 'kakao' : 'google';
    var url = oauthAuthorizeUrl(provider);
    track('sync_sign_in', { provider: provider });
    try {
      window.location.assign(url);
    } catch (e) {
      try { window.location.href = url; } catch (e2) {}
    }
    return url;
  }

  /* ---- callback: #access_token=... (implicit) or ?code=... (PKCE) ---- */
  var PENDING = { code: '', verify: null, hashProvider: '' };

  function replaceUrl(newSearch, stripHash){
    try {
      var orig = location.pathname + location.search + location.hash;
      var next = location.pathname + (newSearch !== null ? newSearch : location.search) + (stripHash ? '' : location.hash);
      if (next !== orig && window.history && typeof history.replaceState === 'function'){
        history.replaceState(null, '', next);
      }
    } catch (e) {}
  }

  function dropSearchParams(names){
    try {
      var search = String(location.search || '');
      if (search.length <= 1) return;
      var kept = search.slice(1).split('&').filter(function(pair){
        if (!pair) return false;
        var k = pair.split('=')[0];
        try { k = decodeURIComponent(k); } catch (e) {}
        return names.indexOf(k) < 0;
      });
      var nextSearch = kept.length ? ('?' + kept.join('&')) : '';
      if (nextSearch !== search) replaceUrl(nextSearch, false);
    } catch (e) {}
  }

  /* Runs the moment this script is parsed — before the app boots — so the
     token is taken out of the address bar at once (history.replaceState)
     and never survives in the URL, history or a shared link. */
  function captureCallback(){
    var result = { signedIn: false, error: '', pending: false };
    try {
      var hash = String(location.hash || '');
      if (hash.length > 1){
        var hp = parseQuery(hash.slice(1));
        if (hp.access_token){
          var s = buildSession(hp);
          if (s){ saveSession(s); result.signedIn = true; PENDING.hashProvider = s.user.provider || ''; }
          replaceUrl(null, true);
          return result;
        }
        if (hp.error || hp.error_code || hp.error_description){
          result.error = String(hp.error_code || hp.error || 'auth_error');
          replaceUrl(null, true);
          return result;
        }
      }
      if (String(location.search || '').length > 1){
        var sp = parseQuery(location.search.slice(1));
        if (sp.code){
          PENDING.code = String(sp.code);
          result.pending = true;
          dropSearchParams(['code', 'state']);
          return result;
        }
        if (sp.token_hash && sp.type){
          PENDING.verify = { token_hash: String(sp.token_hash), type: String(sp.type) };
          result.pending = true;
          dropSearchParams(['token_hash', 'type']);
          return result;
        }
        if (sp.error || sp.error_code || sp.error_description){
          result.error = String(sp.error_code || sp.error || 'auth_error');
          dropSearchParams(['error', 'error_code', 'error_description']);
          return result;
        }
      }
    } catch (e) {}
    return result;
  }

  var CALLBACK = captureCallback();

  /* =====================================================================
     Network: plain fetch, auth header, one refresh-and-retry on 401
     ===================================================================== */

  function rawFetch(url, opts){
    try {
      var p = fetch(url, opts);
      return p.then(null, function(e){
        if (e && e.name === 'AuthError') throw e;
        throw netError(e);
      });
    } catch (e) {
      return Promise.reject(netError(e));
    }
  }

  function readJsonSafe(res){
    return res.json().then(function(v){ return v; }, function(){ return null; });
  }
  function readRows(res){
    return readJsonSafe(res).then(function(v){
      if (v && Object.prototype.toString.call(v) === '[object Array]') return v;
      if (v === null) return [];
      return [v];
    });
  }

  function refreshSession(){
    var s = getSession();
    if (!s) return Promise.reject(authError('not-signed-in'));
    if (!s.refresh_token){
      removeKey(AUTH_KEY);
      return Promise.reject(authError('no-refresh-token'));
    }
    return rawFetch(SUPABASE_URL + '/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      headers: { apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: s.refresh_token })
    }).then(function(res){
      if (res.status === 400 || res.status === 401 || res.status === 403){
        removeKey(AUTH_KEY);
        throw authError('refresh-rejected', { status: res.status });
      }
      if (!res.ok) throw httpError(res.status, 'refresh');
      return res.json();
    }).then(function(data){
      var ns = buildSession(data, s.user && s.user.provider);
      if (!ns) throw authError('refresh-bad-payload');
      /* keep the identity we already showed if the refresh response leaves it out */
      if (!ns.user.email && s.user) ns.user.email = s.user.email || null;
      if (!ns.user.name && s.user) ns.user.name = s.user.name || '';
      if (!ns.user.provider && s.user) ns.user.provider = s.user.provider || '';
      saveSession(ns);
      return ns;
    });
  }

  function ensureFreshToken(){
    var s = getSession();
    if (!s) return Promise.reject(authError('not-signed-in'));
    var now = Math.floor(Date.now() / 1000);
    if (s.expires_at && (s.expires_at - REFRESH_MARGIN_SEC) > now) return Promise.resolve(s);
    return refreshSession();
  }

  function authedFetch(url, opts, retried){
    opts = opts || {};
    var baseHeaders = opts.headers || {};
    return ensureFreshToken().then(function(s){
      var headers = {};
      for (var k in baseHeaders) { if (has(baseHeaders, k)) headers[k] = baseHeaders[k]; }
      headers.apikey = SUPABASE_ANON_KEY;
      headers.Authorization = 'Bearer ' + s.access_token;
      var init = { method: opts.method || 'GET', headers: headers };
      if (opts.body !== undefined && opts.body !== null && init.method !== 'GET' && init.method !== 'HEAD') init.body = opts.body;
      return rawFetch(url, init);
    }).then(function(res){
      if (res.status === 401 && !retried){
        return refreshSession().then(function(){ return authedFetch(url, opts, true); });
      }
      return res;
    });
  }

  function restUrl(path){ return SUPABASE_URL + '/rest/v1/' + path; }
  function jsonHeaders(prefer){
    var h = { 'Content-Type': 'application/json' };
    if (prefer) h.Prefer = prefer;
    return h;
  }
  function apiGet(url){
    return authedFetch(url, { method: 'GET' }).then(function(res){
      if (!res.ok) return res.text().then(function(txt){ throw httpError(res.status, txt); }, function(){ throw httpError(res.status); });
      return res.json().then(function(v){ return v; });
    });
  }
  function apiWrite(url, method, body, prefer){
    var init = { method: method, headers: jsonHeaders(prefer) };
    if (body !== undefined) init.body = JSON.stringify(body);
    return authedFetch(url, init).then(function(res){
      if (res.status === 204) return [];
      if (!res.ok) {
        return res.text().then(function(txt){ throw httpError(res.status, txt); }, function(){ throw httpError(res.status); });
      }
      return readRows(res);
    });
  }

  /* =====================================================================
     Local store views (the same keys the app itself reads and writes)
     ===================================================================== */

  function normThought(data, fallbackId){
    var t = (data && typeof data === 'object') ? data : {};
    if (!t.id && fallbackId) t.id = fallbackId;
    try {
      if (typeof window.normalizeThought === 'function' && t.id){
        return window.normalizeThought(t);
      }
    } catch (e) {}
    return t;
  }
  function thoughtUpdated(t){ return Number(t && (t.updatedAt || t.createdAt)) || 0; }

  function keySnapshot(){
    var keys = [];
    try { for (var i = 0; i < localStorage.length; i++){ var k = localStorage.key(i); if (k) keys.push(k); } } catch (e) {}
    return keys;
  }

  function localActiveMap(){
    var out = {};
    var keys = keySnapshot();
    for (var i = 0; i < keys.length; i++){
      var k = keys[i];
      if (k.indexOf(THOUGHT_PREFIX) !== 0) continue;
      try {
        var t = JSON.parse(localStorage.getItem(k));
        if (t && typeof t.id === 'string' && typeof t.text === 'string') out[String(t.id)] = t;
      } catch (e) {}
    }
    return out;
  }

  function readTrashArr(){
    var arr = readJSON(TRASH_KEY);
    if (Object.prototype.toString.call(arr) !== '[object Array]') return [];
    return arr.filter(function(e){ return e && e.thought && typeof e.thought.id === 'string'; });
  }
  function writeTrashArr(arr){ writeJSON(TRASH_KEY, arr); }
  function trashMap(){
    var out = {};
    readTrashArr().forEach(function(e){ out[String(e.thought.id)] = e; });
    return out;
  }
  function trashGet(id){
    var arr = readTrashArr();
    for (var i = 0; i < arr.length; i++) if (String(arr[i].thought.id) === String(id)) return arr[i];
    return null;
  }
  function trashUpsert(id, thought, deletedAt){
    var arr = readTrashArr();
    var entry = { thought: thought, deletedAt: Number(deletedAt) || Date.now() };
    var found = false;
    for (var i = 0; i < arr.length; i++){
      if (String(arr[i].thought.id) === String(id)){ arr[i] = entry; found = true; break; }
    }
    if (!found) arr.unshift(entry);
    writeTrashArr(arr);
  }
  function trashRemove(id){
    var arr = readTrashArr();
    var kept = arr.filter(function(e){ return String(e.thought.id) !== String(id); });
    if (kept.length === arr.length) return false;
    writeTrashArr(kept);
    return true;
  }

  function writeActiveLocal(t){
    var nt = normThought(t, t && t.id);
    return setItem(THOUGHT_PREFIX + String(nt.id), JSON.stringify(nt));
  }
  function removeActiveLocal(id){ removeKey(THOUGHT_PREFIX + String(id)); }

  function referencedLocalPhotoIds(){
    var ref = {};
    function scan(t){
      if (!t || Object.prototype.toString.call(t.photoIds) !== '[object Array]') return;
      for (var i = 0; i < t.photoIds.length; i++){ var p = String(t.photoIds[i] || ''); if (p) ref[p] = true; }
    }
    var active = localActiveMap();
    Object.keys(active).forEach(function(id){ scan(active[id]); });
    var trash = trashMap();
    Object.keys(trash).forEach(function(id){ scan(trash[id].thought); });
    return ref;
  }

  /* ---- the five shared settings (never device-only keys) ----
     Color tone was removed in v17 (2026-12-27): a tone left in an old server
     row or local key is simply ignored and never sent again.
     v26: groupNames is the { original group key: display name } map the
     person set on the insight card. It rides in the same user_settings.data
     JSON payload — no schema change — and only when the device has the key,
     so older rows and payloads without it stay exactly as they were. */
  function canonGroupNames(d){
    var out = {}, n = 0;
    if (!d || typeof d !== 'object' || Object.prototype.toString.call(d) === '[object Array]') return out;
    for (var k in d){
      if (!has(d, k)) continue;
      if (typeof d[k] !== 'string') continue;
      var key = String(k).trim();
      if (!key || key.length > 120) continue;
      var val = d[k].replace(/\s+/g, ' ').trim();
      if (val.length > 24) val = val.slice(0, 24).trim();
      if (!val) continue;
      out[key] = val;
      n++;
    }
    return out;
  }

  /* v53: empty keyword-bundle groups (mapmob:emptyGroups:v1) ride in the same
     user_settings.data JSON as groupNames — no table change. Each record is
     { id, name, keywords[], keys[], createdAt, updatedAt }; only well-formed
     ones survive and the list is capped at 200. */
  function canonEmptyGroups(d){
    var out = [];
    if (Object.prototype.toString.call(d) !== '[object Array]') return out;
    var seen = {};
    for (var i = 0; i < d.length && out.length < 200; i++){
      var r = d[i];
      if (!r || typeof r !== 'object') continue;
      if (Object.prototype.toString.call(r.keywords) !== '[object Array]') continue;
      var kws = [];
      for (var j = 0; j < r.keywords.length && j < 20; j++){
        var kw = String(r.keywords[j] === null || r.keywords[j] === undefined ? '' : r.keywords[j]).replace(/^#+/, '').replace(/\s+/g, ' ').trim();
        if (kw && kw.length <= 60) kws.push(kw);
      }
      if (!kws.length) continue;
      var keys = [];
      for (var q = 0; q < kws.length; q++){
        var fromKey = (Object.prototype.toString.call(r.keys) === '[object Array]' && r.keys[q] !== undefined) ? String(r.keys[q]) : '';
        keys.push(fromKey || String(kws[q]).toLowerCase());
      }
      var bk = keys.join('\u0000');
      if (!bk || seen[bk]) continue;
      seen[bk] = true;
      var created = Number(r.createdAt) || 0;
      out.push({
        id: String(r.id || ('eg-' + kws.join(' '))).slice(0, 80),
        name: String(r.name || kws.join(' \u00b7 ')).slice(0, 120),
        keywords: kws,
        keys: keys,
        createdAt: created,
        updatedAt: Number(r.updatedAt) || created
      });
    }
    return out;
  }

  function canonSettings(d){
    var out = {};
    if (!d || typeof d !== 'object') return out;
    if (d.lang === 'ko' || d.lang === 'en') out.lang = d.lang;
    if (typeof d.autoConnect === 'boolean') out.autoConnect = d.autoConnect;
    if (Object.prototype.toString.call(d.recentSearches) === '[object Array]'){
      var rs = [];
      for (var i = 0; i < d.recentSearches.length && rs.length < 10; i++){
        if (typeof d.recentSearches[i] === 'string' && d.recentSearches[i]) rs.push(d.recentSearches[i]);
      }
      out.recentSearches = rs;
    }
    if (d.onboarded === true) out.onboarded = true;
    if (d.groupNames !== undefined && d.groupNames !== null && typeof d.groupNames === 'object' && Object.prototype.toString.call(d.groupNames) !== '[object Array]'){
      out.groupNames = canonGroupNames(d.groupNames);
    }
    if (d.emptyGroups !== undefined && d.emptyGroups !== null){
      out.emptyGroups = canonEmptyGroups(d.emptyGroups);
    }
    return out;
  }

  function collectSettings(){
    var raw = {};
    var l = getItem(SETTING_KEYS.lang); if (l !== null) raw.lang = l;
    var ac = getItem(SETTING_KEYS.autoConnect);
    if (ac === 'true') raw.autoConnect = true; else if (ac === 'false') raw.autoConnect = false;
    var rs = getItem(SETTING_KEYS.recentSearches);
    if (rs){ try { raw.recentSearches = JSON.parse(rs); } catch (e) {} }
    var ob = getItem(SETTING_KEYS.onboarded);
    if (ob === '1' || ob === 'true') raw.onboarded = true;
    var gn = getItem(SETTING_KEYS.groupNames);
    if (gn){ try { raw.groupNames = JSON.parse(gn); } catch (e) {} }
    var eg = getItem(SETTING_KEYS.emptyGroups);
    if (eg){ try { raw.emptyGroups = JSON.parse(eg); } catch (e) {} }
    return canonSettings(raw);
  }

  function settingsEqual(a, b){ return stableStringify(canonSettings(a)) === stableStringify(canonSettings(b)); }

  function applySettingsToLocal(data){
    var c = canonSettings(data);
    var wrote = false;
    if (c.lang !== undefined){ setItem(SETTING_KEYS.lang, c.lang); wrote = true; }
    if (c.autoConnect !== undefined){ setItem(SETTING_KEYS.autoConnect, c.autoConnect ? 'true' : 'false'); wrote = true; }
    if (c.recentSearches !== undefined){ setItem(SETTING_KEYS.recentSearches, JSON.stringify(c.recentSearches)); wrote = true; }
    if (c.onboarded === true){ setItem(SETTING_KEYS.onboarded, '1'); wrote = true; }
    if (c.groupNames !== undefined){ setItem(SETTING_KEYS.groupNames, JSON.stringify(c.groupNames)); wrote = true; }
    if (c.emptyGroups !== undefined){ setItem(SETTING_KEYS.emptyGroups, JSON.stringify(c.emptyGroups)); wrote = true; }
    return wrote;
  }

  /* =====================================================================
     Sync bookkeeping — localStorage["mapmob:sync:v1"]
     ===================================================================== */

  function freshSyncState(userId){
    return {
      userId: String(userId),
      migratedFor: '',
      cursor: null,
      base: {},
      photoDirty: [],
      photoDelete: [],
      settingsBase: null,
      serverRefs: {},
      refByThought: {},
      purged: [],
      lastSyncAt: 0
    };
  }

  function loadSync(){
    var st = readJSON(SYNC_KEY);
    var s = getSession();
    var uid = s ? s.user.id : '';
    if (!st || typeof st !== 'object' || (uid && st.userId !== uid)){
      return uid ? freshSyncState(uid) : null;
    }
    if (!st.base || typeof st.base !== 'object') st.base = {};
    if (Object.prototype.toString.call(st.photoDirty) !== '[object Array]') st.photoDirty = [];
    if (Object.prototype.toString.call(st.photoDelete) !== '[object Array]') st.photoDelete = [];
    if (Object.prototype.toString.call(st.purged) !== '[object Array]') st.purged = [];
    if (!st.serverRefs || typeof st.serverRefs !== 'object') st.serverRefs = {};
    if (!st.refByThought || typeof st.refByThought !== 'object') st.refByThought = {};
    if (!st.cursor || typeof st.cursor !== 'object' || !st.cursor.updatedAt) st.cursor = null;
    if (st.settingsBase && (!st.settingsBase.updatedAt || !st.settingsBase.data)) st.settingsBase = null;
    return st;
  }
  function saveSync(st){ if (st) writeJSON(SYNC_KEY, st); }

  function setServerRefs(st, thoughtId, photoIds){
    var prev = st.refByThought ? st.refByThought[thoughtId] : null;
    if (prev && prev.length){
      for (var i = 0; i < prev.length; i++){
        var p = String(prev[i]);
        if (st.serverRefs[p]){ st.serverRefs[p] = Number(st.serverRefs[p]) - 1; if (st.serverRefs[p] <= 0) delete st.serverRefs[p]; }
      }
      delete st.refByThought[thoughtId];
    }
    if (Object.prototype.toString.call(photoIds) === '[object Array]' && photoIds.length){
      var clean = [];
      for (var j = 0; j < photoIds.length; j++){ var id = String(photoIds[j] || ''); if (id && clean.indexOf(id) < 0) clean.push(id); }
      if (clean.length){
        st.refByThought[thoughtId] = clean;
        for (var k = 0; k < clean.length; k++) st.serverRefs[clean[k]] = (Number(st.serverRefs[clean[k]]) || 0) + 1;
      }
    }
  }

  function addPurged(st, id){
    if (st.purged.indexOf(id) >= 0) return;
    st.purged.push(id);
    while (st.purged.length > PURGED_MAX) st.purged.shift();
  }

  /* =====================================================================
     Photos (this browser's IndexedDB / localStorage <-> Cloudflare Worker)
     ===================================================================== */

  function memRec(id){
    try {
      var m = window.MEDIA && window.MEDIA.mem;
      if (m && m[id] && m[id].dataUrl) return m[id];
    } catch (e) {}
    return null;
  }

  function getLocalPhoto(id){
    id = String(id || '');
    var rec = memRec(id);
    if (rec) return Promise.resolve(rec);
    var raw = getItem(PHOTO_LS_PREFIX + id);
    if (raw){
      try { var r = JSON.parse(raw); if (r && r.dataUrl) return Promise.resolve(r); } catch (e) {}
    }
    return new Promise(function(resolve){
      try {
        if (typeof indexedDB === 'undefined') return resolve(null);
        var req = indexedDB.open(PHOTO_DB_NAME, 1);
        req.onupgradeneeded = function(){ try { var db = req.result; if (!db.objectStoreNames.contains(PHOTO_DB_STORE)) db.createObjectStore(PHOTO_DB_STORE, { keyPath: 'id' }); } catch (e) {} };
        req.onerror = function(){ resolve(null); };
        req.onsuccess = function(){
          var db = req.result;
          try {
            if (!db.objectStoreNames.contains(PHOTO_DB_STORE)){ try { db.close(); } catch (e) {} return resolve(null); }
            var tx = db.transaction(PHOTO_DB_STORE, 'readonly');
            var g = tx.objectStore(PHOTO_DB_STORE).get(id);
            g.onsuccess = function(){ var v = g.result || null; try { db.close(); } catch (e) {} resolve(v && v.dataUrl ? v : null); };
            g.onerror = function(){ try { db.close(); } catch (e) {} resolve(null); };
          } catch (e) { resolve(null); }
        };
      } catch (e) { resolve(null); }
    });
  }

  function putLocalPhoto(rec){
    if (!rec || !rec.id || !rec.dataUrl) return;
    if (typeof window.photoStorePut === 'function'){
      try { window.photoStorePut(rec, function(){}); } catch (e) {}
    } else {
      setItem(PHOTO_LS_PREFIX + rec.id, JSON.stringify(rec));
    }
    try {
      if (window.MEDIA){
        if (!window.MEDIA.mem) window.MEDIA.mem = {};
        window.MEDIA.mem[rec.id] = rec;
        if (window.MEDIA.broken) delete window.MEDIA.broken[rec.id];
      }
    } catch (e) {}
  }

  function markPhotoBroken(id){
    try { if (window.MEDIA){ if (!window.MEDIA.broken) window.MEDIA.broken = {}; window.MEDIA.broken[id] = true; } } catch (e) {}
  }
  function isPhotoBroken(id){
    try { return !!(window.MEDIA && window.MEDIA.broken && window.MEDIA.broken[id]); } catch (e) { return false; }
  }

  function dataUrlParts(dataUrl){
    var s = String(dataUrl || '');
    var i = s.indexOf(',');
    if (i < 0) return null;
    var head = s.slice(0, i);
    var b64 = s.slice(i + 1);
    var mime = (head.match(/data:([^;]+)/) || [])[1] || 'image/jpeg';
    var bin;
    try { bin = atob(b64); } catch (e) { return null; }
    var bytes = new Uint8Array(bin.length);
    for (var k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
    return { bytes: bytes, mime: String(mime).toLowerCase() };
  }

  function uploadPhoto(id){
    return getLocalPhoto(id).then(function(rec){
      if (!rec || !rec.dataUrl) return { id: id, status: 'missing' };
      var parts = dataUrlParts(rec.dataUrl);
      if (!parts) return { id: id, status: 'permanent' };
      var mime = (parts.mime.indexOf('image/') === 0) ? parts.mime : 'image/jpeg';
      var body;
      try { body = new Blob([parts.bytes], { type: mime }); }
      catch (e) { body = parts.bytes; }
      return authedFetch(PHOTO_WORKER_URL + '/photos/' + enc(id), {
        method: 'PUT',
        headers: { 'Content-Type': mime },
        body: body
      }).then(function(res){
        if (res.ok) return { id: id, status: 'ok' };
        if (res.status === 413 || res.status === 415 || res.status === 400) return { id: id, status: 'permanent', code: res.status };
        return { id: id, status: 'retry', code: res.status };
      });
    });
  }

  function blobToDataUrl(blob){
    return new Promise(function(resolve, reject){
      try {
        var fr = new FileReader();
        fr.onload = function(){ resolve(String(fr.result || '')); };
        fr.onerror = function(){ reject(fr.error || new Error('read-failed')); };
        fr.readAsDataURL(blob);
      } catch (e) { reject(e); }
    });
  }

  function downloadPhoto(id){
    return authedFetch(PHOTO_WORKER_URL + '/photos/' + enc(id), { method: 'GET' }).then(function(res){
      if (res.status === 404){ markPhotoBroken(id); return { id: id, status: 'missing' }; }
      if (!res.ok) return { id: id, status: 'retry', code: res.status };
      var ct = String(res.headers.get('Content-Type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
      if (ct.indexOf('image/') !== 0) ct = 'image/jpeg';
      return res.blob().then(blobToDataUrl).then(function(dataUrl){
        if (!dataUrl || dataUrl.indexOf('data:image') !== 0) return { id: id, status: 'retry' };
        var rec = { id: id, dataUrl: dataUrl, type: ct, width: 0, height: 0, createdAt: Date.now() };
        putLocalPhoto(rec);
        return { id: id, status: 'ok' };
      });
    });
  }

  /* =====================================================================
     Server row helpers
     ===================================================================== */

  function baseFromRow(row){
    var data = normThought(row.data, row.id);
    return {
      updatedAt: thoughtUpdated(data),
      deleted: !!row.deleted_at,
      serverUpdatedAt: row.updated_at
    };
  }

  function getAllThoughts(){
    var uid = getSession().user.id;
    var all = [];
    function page(fromUpdated, fromId){
      var url = restUrl('thoughts?select=id,data,updated_at,deleted_at&user_id=eq.' + enc(uid) + '&order=updated_at.asc,id.asc&limit=' + PULL_PAGE_SIZE);
      if (fromUpdated){
        url += '&or=' + enc('(updated_at.gt."' + fromUpdated + '",and(updated_at.eq."' + fromUpdated + '",id.gt.' + fromId + '))');
      }
      return apiGet(url).then(function(rows){
        rows = rows || [];
        for (var i = 0; i < rows.length; i++) all.push(rows[i]);
        if (rows.length === PULL_PAGE_SIZE){
          var last = rows[rows.length - 1];
          return page(last.updated_at, String(last.id));
        }
        return all;
      });
    }
    return page(null, null);
  }

  function listServerPhotoIds(){
    var uid = getSession().user.id;
    var out = {};
    var offset = 0;
    var page = 1000;
    function step(){
      var url = restUrl('photo_meta?select=id&user_id=eq.' + enc(uid) + '&order=updated_at.asc,id.asc&limit=' + page + '&offset=' + offset);
      return apiGet(url).then(function(rows){
        rows = rows || [];
        for (var i = 0; i < rows.length; i++){ if (rows[i] && rows[i].id) out[String(rows[i].id)] = true; }
        if (rows.length === page && offset < 20000){ offset += page; return step(); }
        return out;
      });
    }
    return step();
  }

  /* =====================================================================
     Conflict resolution (same row, other device wrote first)
     ===================================================================== */

  function resolveThoughtConflict(st, id){
    var uid = st.userId;
    return apiGet(restUrl('thoughts?select=id,data,updated_at,deleted_at&user_id=eq.' + enc(uid) + '&id=eq.' + enc(id))).then(function(rows){
      var row = rows && rows[0];
      if (!row){
        /* gone on the server (erased elsewhere): forget the base so the local
           copy goes up again as a new row, if it still exists locally */
        delete st.base[id];
        return;
      }
      var data = normThought(row.data, id);
      var deleted = !!row.deleted_at;
      var sUpdated = thoughtUpdated(data);
      var delMs = deleted ? (Date.parse(row.deleted_at) || Date.now()) : 0;
      var rawActive = getItem(THOUGHT_PREFIX + id);
      var localActive = null;
      if (rawActive){ try { localActive = JSON.parse(rawActive); } catch (e) {} }
      var curTrash = trashGet(id);
      var localThought = localActive || (curTrash && curTrash.thought) || null;
      var lUpdated = localThought ? thoughtUpdated(localThought) : 0;

      if (localActive){
        if (!deleted){
          if (sUpdated >= lUpdated) writeActiveLocal(data); /* server newer: adopt */
          /* else: local newer → keep; the new base makes the next run PATCH again */
        } else {
          /* delete wins unless the local edit is later than the deletion */
          if (lUpdated > delMs){ /* restore on next run */ }
          else { removeActiveLocal(id); trashUpsert(id, data, delMs); }
        }
      } else if (curTrash){
        if (deleted){ trashUpsert(id, data, delMs); }
        else if (sUpdated > lUpdated){ trashRemove(id); writeActiveLocal(data); }
        /* else: local delete is newer → keep trash; next run PATCHes deleted_at again */
      } else {
        if (deleted) trashUpsert(id, data, delMs); else writeActiveLocal(data);
      }
      st.base[id] = { updatedAt: sUpdated, deleted: deleted, serverUpdatedAt: row.updated_at };
      setServerRefs(st, id, data.photoIds);
    });
  }

  /* =====================================================================
     First run for an account: 1) empty server -> upload everything
                               2) server has rows -> union merge
     ===================================================================== */

  function pushAllLocal(st, ctx){
    var uid = ctx.uid;
    var active = localActiveMap();
    var trash = trashMap();
    var refs = referencedLocalPhotoIds();
    var refIds = Object.keys(refs);
    var okPhotos = {};
    var retryPhotos = [];

    return eachSeries(refIds, function(id){
      return uploadPhoto(id).then(function(r){
        if (r.status === 'ok'){ okPhotos[id] = true; ctx.serverPhotos[id] = true; ctx.changed++; }
        else if (r.status === 'retry'){ retryPhotos.push(id); }
      });
    }).then(function(){
      var rows = [];
      Object.keys(active).forEach(function(id){
        rows.push({ id: id, user_id: uid, data: active[id], deleted_at: null });
      });
      Object.keys(trash).forEach(function(id){
        if (active[id]) return;
        var e = trash[id];
        rows.push({ id: id, user_id: uid, data: e.thought, deleted_at: new Date(Number(e.deletedAt) || Date.now()).toISOString() });
      });
      var chunks = [];
      for (var i = 0; i < rows.length; i += PUSH_CHUNK) chunks.push(rows.slice(i, i + PUSH_CHUNK));
      return eachSeries(chunks, function(batch){
        return apiWrite(restUrl('thoughts?on_conflict=user_id,id'), 'POST', batch, 'resolution=ignore-duplicates,return=minimal').then(function(){
          ctx.changed += batch.length;
        });
      }).then(function(){ return rows; });
    }).then(function(rows){
      /* photo_meta.thought_id index link: the photo row exists (Worker wrote
         it on PUT) and the thought row exists now, so the FK is satisfied */
      return eachSeries(rows, function(r){
        var pids = (r.data && Object.prototype.toString.call(r.data.photoIds) === '[object Array]') ? r.data.photoIds : [];
        var ok = pids.filter(function(p){ return !!okPhotos[String(p)]; });
        if (!ok.length) return null;
        return apiWrite(restUrl('photo_meta?user_id=eq.' + enc(uid) + '&id=in.(' + ok.map(enc).join(',') + ')'), 'PATCH', { thought_id: String(r.id) }, 'return=minimal').then(function(){}, function(){});
      });
    }).then(function(){
      var local = collectSettings();
      if (!Object.keys(local).length) return null;
      return apiWrite(restUrl('user_settings?on_conflict=user_id'), 'POST', { user_id: uid, data: local }, 'resolution=merge-duplicates,return=minimal').then(function(){}, function(){});
    }).then(function(){
      st.photoDirty = retryPhotos;
      st.photoDelete = [];
    });
  }

  function mergeFull(st, rows, ctx){
    for (var i = 0; i < rows.length; i++){
      var row = rows[i];
      var id = String(row.id);
      var deleted = !!row.deleted_at;
      var data = normThought(row.data, id);
      var sUpdated = thoughtUpdated(data);
      var delMs = deleted ? (Date.parse(row.deleted_at) || Date.now()) : 0;
      var rawActive = getItem(THOUGHT_PREFIX + id);
      var localActive = null;
      if (rawActive){ try { localActive = JSON.parse(rawActive); } catch (e) {} }
      var curTrash = trashGet(id);
      var lUpdated = localActive ? thoughtUpdated(localActive) : (curTrash ? thoughtUpdated(curTrash.thought) : 0);

      if (localActive){
        if (!deleted){
          if (sUpdated > lUpdated){ writeActiveLocal(data); ctx.changed++; ctx.uiRefresh = true; }
        } else {
          if (lUpdated > delMs){ /* local edit newer than the deletion → restore in syncOnce */ }
          else { removeActiveLocal(id); trashUpsert(id, data, delMs); ctx.changed++; ctx.uiRefresh = true; }
        }
      } else if (curTrash){
        if (deleted){
          if ((Number(curTrash.deletedAt) || 0) !== delMs || thoughtUpdated(curTrash.thought) !== sUpdated) trashUpsert(id, data, delMs);
        } else if (sUpdated >= lUpdated){
          trashRemove(id); writeActiveLocal(data); ctx.changed++; ctx.pulledNew++; ctx.uiRefresh = true;
        }
      } else {
        if (deleted){ trashUpsert(id, data, delMs); ctx.changed++; }
        else { writeActiveLocal(data); ctx.changed++; ctx.pulledNew++; ctx.uiRefresh = true; }
      }
      st.base[id] = { updatedAt: sUpdated, deleted: deleted, serverUpdatedAt: row.updated_at };
      setServerRefs(st, id, data.photoIds);
      if (row.updated_at && (!st.cursor || String(row.updated_at) > String(st.cursor.updatedAt) || (row.updated_at === st.cursor.updatedAt && id > st.cursor.id))){
        st.cursor = { updatedAt: row.updated_at, id: id };
      }
    }
  }

  function pullSettingsFirst(st, ctx){
    var uid = ctx.uid;
    return apiGet(restUrl('user_settings?select=data,updated_at&user_id=eq.' + enc(uid))).then(function(rows){
      var row = rows && rows[0];
      if (!row) return;
      var serverData = canonSettings(row.data);
      var local = collectSettings();
      if (Object.keys(local).length === 0){
        if (applySettingsToLocal(serverData)){ ctx.settingsChanged = true; ctx.changed++; }
        st.settingsBase = { updatedAt: row.updated_at, data: serverData };
      } else {
        /* local settings exist: they win on the first merge, patched with CAS on top of this base */
        st.settingsBase = { updatedAt: row.updated_at, data: serverData };
      }
    });
  }

  function migrate(st, ctx){
    var uid = ctx.uid;
    return apiGet(restUrl('thoughts?select=id&user_id=eq.' + enc(uid) + '&limit=1')).then(function(rows){
      if (!rows || rows.length === 0){
        return pushAllLocal(st, ctx).then(function(){
          return getAllThoughts().then(function(all){
            ctx.serverPhotos = ctx.serverPhotos || {};
            for (var i = 0; i < all.length; i++){
              var row = all[i];
              var id = String(row.id);
              var data = normThought(row.data, id);
              st.base[id] = baseFromRow(row);
              setServerRefs(st, id, data.photoIds);
              if (!st.cursor || String(row.updated_at) > String(st.cursor.updatedAt) || (row.updated_at === st.cursor.updatedAt && id > st.cursor.id)){
                st.cursor = { updatedAt: row.updated_at, id: id };
              }
            }
          }).then(function(){ return pullSettingsFirst(st, ctx); });
        });
      }
      return getAllThoughts().then(function(all){
        ctx.serverPhotos = ctx.serverPhotos || {};
        mergeFull(st, all, ctx);
        return pullSettingsFirst(st, ctx);
      });
    }).then(function(){
      st.migratedFor = uid;
      saveSync(st);
      return syncOnce(st, ctx);
    });
  }

  /* =====================================================================
     One sync pass: push local changes, then pull server changes
     ===================================================================== */

  function pushPhotoDeletes(st, ctx){
    var queue = (st.photoDelete || []).slice();
    if (!queue.length) return Promise.resolve();
    return eachSeries(queue, function(id){
      return authedFetch(PHOTO_WORKER_URL + '/photos/' + enc(id), { method: 'DELETE' }).then(function(res){
        if (res.ok || res.status === 404 || res.status === 400 || res.status === 410){
          st.photoDelete = st.photoDelete.filter(function(x){ return x !== id; });
        }
      });
    });
  }

  function pushPhotos(st, ctx){
    var refs = referencedLocalPhotoIds();
    return listServerPhotoIds().then(function(serverIds){
      ctx.serverPhotos = serverIds;
      var want = [];
      var seen = {};
      (st.photoDirty || []).forEach(function(id){
        if (!id || seen[id]) return;
        seen[id] = true;
        if (refs[id]) want.push(id);
      });
      Object.keys(refs).forEach(function(id){
        if (seen[id] || serverIds[id]) return;
        seen[id] = true;
        want.push(id);
      });
      st.photoDirty = (st.photoDirty || []).filter(function(id){ return !!refs[id]; });
      return eachSeries(want, function(id){
        return uploadPhoto(id).then(function(r){
          if (r.status === 'ok'){
            ctx.serverPhotos[id] = true;
            st.photoDirty = st.photoDirty.filter(function(x){ return x !== id; });
            ctx.changed++;
          } else if (r.status === 'retry'){
            if (st.photoDirty.indexOf(id) < 0) st.photoDirty.push(id);
          }
        });
      });
    });
  }

  function pushThoughts(st, ctx){
    var uid = ctx.uid;
    var active = localActiveMap();
    var trash = trashMap();
    var base = st.base;
    var ids = {};
    Object.keys(active).forEach(function(id){ ids[id] = true; });
    Object.keys(trash).forEach(function(id){ ids[id] = true; });
    Object.keys(base).forEach(function(id){ ids[id] = true; });

    var newRows = [];
    var patchOps = [];
    var deletes = [];
    Object.keys(ids).forEach(function(id){
      if (st.purged.indexOf(id) >= 0){
        if (!active[id] && !trash[id] && base[id]) delete base[id];
        return;
      }
      var a = active[id];
      var d = a ? null : trash[id];
      var b = base[id];
      if (a){
        if (!b) newRows.push({ id: id, user_id: uid, data: a, deleted_at: null });
        else if (b.deleted) patchOps.push({ id: id, body: { data: a, deleted_at: null }, kind: 'restore' });
        else if (thoughtUpdated(a) !== Number(b.updatedAt)) patchOps.push({ id: id, body: { data: a }, kind: 'edit' });
      } else if (d){
        var iso = new Date(Number(d.deletedAt) || Date.now()).toISOString();
        if (!b) newRows.push({ id: id, user_id: uid, data: d.thought, deleted_at: iso });
        else if (!b.deleted) patchOps.push({ id: id, body: { data: d.thought, deleted_at: iso }, kind: 'delete' });
      } else if (b){
        deletes.push(id);
      }
    });

    /* new rows: one INSERT batch per 100; ignore-duplicates means an id that
       already exists on the server comes back absent → conflict resolution */
    var chunks = [];
    for (var i = 0; i < newRows.length; i += PUSH_CHUNK) chunks.push(newRows.slice(i, i + PUSH_CHUNK));
    return eachSeries(chunks, function(batch){
      return apiWrite(restUrl('thoughts?on_conflict=user_id,id'), 'POST', batch, 'resolution=ignore-duplicates,return=representation').then(function(rows){
        var got = {};
        (rows || []).forEach(function(r){ if (r && r.id) got[String(r.id)] = r; });
        return eachSeries(batch, function(item){
          var r = got[item.id];
          if (r){
            base[item.id] = { updatedAt: thoughtUpdated(item.data), deleted: !!r.deleted_at, serverUpdatedAt: r.updated_at };
            setServerRefs(st, item.id, item.data.photoIds);
            ctx.pushedIds[item.id] = true;
            ctx.changed++;
          } else {
            return resolveThoughtConflict(st, item.id);
          }
        });
      });
    }).then(function(){
      /* edits / restores / soft deletes: CAS on the server updated_at we last saw */
      return eachSeries(patchOps, function(op){
        var b = base[op.id];
        if (!b || !b.serverUpdatedAt) return resolveThoughtConflict(st, op.id);
        var url = restUrl('thoughts?user_id=eq.' + enc(uid) + '&id=eq.' + enc(op.id) + '&updated_at=eq.' + enc(b.serverUpdatedAt));
        return apiWrite(url, 'PATCH', op.body, 'return=representation').then(function(rows){
          var row = rows && rows[0];
          if (row){
            base[op.id] = baseFromRow(row);
            setServerRefs(st, op.id, (row.data && row.data.photoIds) || op.body.data.photoIds);
            ctx.pushedIds[op.id] = true;
            ctx.changed++;
          } else {
            return resolveThoughtConflict(st, op.id);
          }
        });
      });
    }).then(function(){
      /* permanently deleted (Empty Trash / 30-day expiry): row leaves the server */
      return eachSeries(deletes, function(id){
        return authedFetch(restUrl('thoughts?user_id=eq.' + enc(uid) + '&id=eq.' + enc(id)), { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).then(function(res){
          if (res.ok || res.status === 404){
            delete base[id];
            setServerRefs(st, id, []);
            addPurged(st, id);
            ctx.changed++;
          }
        });
      });
    });
  }

  function linkPhotoThoughts(st, ctx){
    var uid = ctx.uid;
    var ids = Object.keys(ctx.pushedIds);
    if (!ids.length) return Promise.resolve();
    var active = localActiveMap();
    var trash = trashMap();
    return eachSeries(ids, function(tid){
      var t = active[tid] || (trash[tid] && trash[tid].thought);
      if (!t || Object.prototype.toString.call(t.photoIds) !== '[object Array]' || !t.photoIds.length) return null;
      var known = [];
      for (var i = 0; i < t.photoIds.length; i++){
        var p = String(t.photoIds[i] || '');
        if (p && ctx.serverPhotos && ctx.serverPhotos[p]) known.push(p);
      }
      if (!known.length) return null;
      var url = restUrl('photo_meta?user_id=eq.' + enc(uid) + '&id=in.(' + known.map(enc).join(',') + ')');
      return apiWrite(url, 'PATCH', { thought_id: String(tid) }, 'return=minimal').then(function(){}, function(){});
    });
  }

  function pushSettings(st, ctx){
    var uid = ctx.uid;
    var local = collectSettings();
    var sb = st.settingsBase;
    if (!sb){
      if (!Object.keys(local).length) return Promise.resolve();
      return apiWrite(restUrl('user_settings?on_conflict=user_id'), 'POST', { user_id: uid, data: local }, 'resolution=merge-duplicates,return=representation').then(function(rows){
        var row = rows && rows[0];
        if (row){ st.settingsBase = { updatedAt: row.updated_at, data: local }; ctx.changed++; }
      });
    }
    if (settingsEqual(sb.data, local)) return Promise.resolve();
    var url = restUrl('user_settings?user_id=eq.' + enc(uid) + '&updated_at=eq.' + enc(sb.updatedAt));
    return apiWrite(url, 'PATCH', { data: local }, 'return=representation').then(function(rows){
      var row = rows && rows[0];
      if (row){ st.settingsBase = { updatedAt: row.updated_at, data: local }; ctx.changed++; return; }
      /* conflict: another device changed the settings first → adopt the server's newer copy */
      return apiGet(restUrl('user_settings?select=data,updated_at&user_id=eq.' + enc(uid))).then(function(rr){
        var r = rr && rr[0];
        if (r && r.updated_at !== sb.updatedAt){
          st.settingsBase = { updatedAt: r.updated_at, data: canonSettings(r.data) };
          if (applySettingsToLocal(r.data)){ ctx.settingsChanged = true; ctx.uiRefresh = true; }
        }
      });
    });
  }

  /* ---- pull ---- */

  function applyIncremental(st, row, ctx){
    var id = String(row.id);
    var deleted = !!row.deleted_at;
    var data = normThought(row.data, id);
    var sUpdated = thoughtUpdated(data);
    var delMs = deleted ? (Date.parse(row.deleted_at) || Date.now()) : 0;
    var rawActive = getItem(THOUGHT_PREFIX + id);
    var localActive = null;
    if (rawActive){ try { localActive = JSON.parse(rawActive); } catch (e) {} }
    var curTrash = trashGet(id);

    if (deleted){
      if (localActive){
        if (thoughtUpdated(localActive) > delMs){
          /* local edit is newer than the deletion → keep it; base.deleted tells the next push to restore */
        } else {
          removeActiveLocal(id);
          trashUpsert(id, data, delMs);
          ctx.changed++; ctx.uiRefresh = true;
        }
      } else {
        var same = curTrash && (Number(curTrash.deletedAt) || 0) === delMs && thoughtUpdated(curTrash.thought) === sUpdated;
        if (!same){ trashUpsert(id, data, delMs); ctx.changed++; ctx.uiRefresh = true; }
      }
    } else {
      if (localActive){
        if (sUpdated > thoughtUpdated(localActive)){
          writeActiveLocal(data);
          ctx.changed++; ctx.uiRefresh = true;
        }
      } else {
        if (curTrash) trashRemove(id);
        writeActiveLocal(data);
        ctx.pulledNew++;
        ctx.changed++; ctx.uiRefresh = true;
      }
    }
    st.base[id] = { updatedAt: sUpdated, deleted: deleted, serverUpdatedAt: row.updated_at };
    setServerRefs(st, id, data.photoIds);
  }

  function pullThoughts(st, ctx){
    var uid = ctx.uid;
    var pageSize = PULL_PAGE_SIZE;
    if (!st.cursor){
      /* nothing tracked yet (should not happen after migrate): read from the start */
      return getAllThoughts().then(function(all){
        for (var i = 0; i < all.length; i++) applyIncremental(st, all[i], ctx);
        if (all.length){ var last = all[all.length - 1]; st.cursor = { updatedAt: last.updated_at, id: String(last.id) }; }
      });
    }
    function page(first){
      var url = restUrl('thoughts?select=id,data,updated_at,deleted_at&user_id=eq.' + enc(uid) + '&order=updated_at.asc,id.asc&limit=' + pageSize);
      if (first) url += '&updated_at=gte.' + enc(st.cursor.updatedAt);
      else url += '&or=' + enc('(updated_at.gt."' + st.cursor.updatedAt + '",and(updated_at.eq."' + st.cursor.updatedAt + '",id.gt.' + st.cursor.id + '))');
      return apiGet(url).then(function(rows){
        rows = rows || [];
        for (var i = 0; i < rows.length; i++){
          var row = rows[i];
          var id = String(row.id);
          if (first && row.updated_at === st.cursor.updatedAt && id <= st.cursor.id) continue;
          applyIncremental(st, row, ctx);
        }
        if (rows.length){
          var last = rows[rows.length - 1];
          st.cursor = { updatedAt: last.updated_at, id: String(last.id) };
        }
        if (rows.length === pageSize) return page(false);
      });
    }
    return page(true);
  }

  function pullPhotos(st, ctx){
    var active = localActiveMap();
    var need = {};
    Object.keys(active).forEach(function(id){
      var p = active[id].photoIds;
      if (Object.prototype.toString.call(p) === '[object Array]'){
        for (var i = 0; i < p.length; i++){ var pid = String(p[i] || ''); if (pid) need[pid] = true; }
      }
    });
    var list = Object.keys(need);
    return eachSeries(list, function(pid){
      if (isPhotoBroken(pid)) return null;
      return getLocalPhoto(pid).then(function(rec){
        if (rec && rec.dataUrl){
          try { if (window.MEDIA && window.MEDIA.mem && !window.MEDIA.mem[pid]) window.MEDIA.mem[pid] = rec; } catch (e) {}
          return null;
        }
        return downloadPhoto(pid).then(function(r){
          if (r.status === 'ok'){ ctx.changed++; ctx.uiRefresh = true; }
        });
      });
    });
  }

  function pullSettings(st, ctx){
    var uid = ctx.uid;
    return apiGet(restUrl('user_settings?select=data,updated_at&user_id=eq.' + enc(uid))).then(function(rows){
      var row = rows && rows[0];
      if (!row) return;
      var sb = st.settingsBase;
      var serverData = canonSettings(row.data);
      if (!sb || row.updated_at !== sb.updatedAt){
        var local = collectSettings();
        var localDirty = sb ? !settingsEqual(sb.data, local) : Object.keys(local).length > 0;
        if (!localDirty){
          if (applySettingsToLocal(serverData)){ ctx.settingsChanged = true; ctx.uiRefresh = true; ctx.changed++; }
          st.settingsBase = { updatedAt: row.updated_at, data: serverData };
        }
      }
    });
  }

  /* =====================================================================
     UI refresh after remote changes were written into the local store
     ===================================================================== */

  var applyingRemote = false;

  function refreshUi(ctx){
    applyingRemote = true;
    try {
      if (ctx && ctx.settingsChanged){
        if (window.state){
          var l = getItem(SETTING_KEYS.lang); if (l === 'ko' || l === 'en') window.state.lang = l;
          var ac = getItem(SETTING_KEYS.autoConnect);
          window.state.autoConnect = (ac === null) ? true : (String(ac) !== 'false');
        }
        if (typeof window.reloadGroupNames === 'function') window.reloadGroupNames();
        if (typeof window.applyLanguageChrome === 'function') window.applyLanguageChrome();
      }
      if (typeof window.renderAll === 'function') window.renderAll();
      if (typeof window.renderSettings === 'function') window.renderSettings();
      if (typeof window.renderTrash === 'function') window.renderTrash();
      if (window.state && window.state.detailId && !window.state.editing && typeof window.renderDetail === 'function') window.renderDetail();
      if (window.state && window.state.sheetOpen && typeof window.renderCapturePhotos === 'function') window.renderCapturePhotos();
    } catch (e) {}
    applyingRemote = false;
  }

  /* =====================================================================
     The sync loop: one at a time, debounced, retried on online / focus
     ===================================================================== */

  var status = 'idle';      /* 'idle' | 'syncing' | 'ok' | 'offline' | 'error' */
  var running = null;
  var pending = false;
  var debounceTimer = 0;
  var signedInNoticePending = false;

  function setStatus(s){ status = s; renderSyncUI(); }

  function schedule(delay){
    if (!getSession()) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function(){
      debounceTimer = 0;
      runSync();
    }, typeof delay === 'number' ? delay : SYNC_DEBOUNCE_MS);
  }

  function syncNow(){
    if (debounceTimer){ clearTimeout(debounceTimer); debounceTimer = 0; }
    return runSync();
  }

  function expireSession(){
    removeKey(AUTH_KEY);
    status = 'idle';
    renderSyncUI();
    toast(T('syncExpiredToast'));
  }

  function doSync(){
    var s0 = getSession();
    if (!s0) return Promise.resolve(false);
    status = 'syncing';
    renderSyncUI();
    var dirtyAtStart = !!signedInNoticePending;
    return ensureFreshToken().then(function(s){
      var st = loadSync();
      if (!st || st.userId !== s.user.id) st = freshSyncState(s.user.id);
      var ctx = {
        uid: s.user.id,
        changed: 0,
        pulledNew: 0,
        pushedIds: {},
        serverPhotos: {},
        settingsChanged: false,
        uiRefresh: false
      };
      var first = (st.migratedFor !== s.user.id);
      var work = first ? migrate(st, ctx) : syncOnce(st, ctx);
      return work.then(function(){
        if (ctx.settingsChanged || ctx.uiRefresh) refreshUi(ctx);
        st.lastSyncAt = Date.now();
        saveSync(st);
        status = 'ok';
        track('sync_run', { result: 'ok', count_bucket: bucket(ctx.changed) });
        if (dirtyAtStart || first){
          signedInNoticePending = false;
          if (ctx.pulledNew > 0) toast(T('syncPulledToast', ctx.pulledNew));
          else toast(T('syncSignedInToast'));
        }
        renderSyncUI();
        return true;
      });
    }).catch(function(e){
      var name = e && e.name;
      if (name === 'AuthError'){
        if (getSession()) expireSession(); else renderSyncUI();
        track('sync_run', { result: 'fail', count_bucket: '0' });
        return false;
      }
      if (name === 'NetworkError' || name === 'TypeError'){
        status = 'offline';
        track('sync_run', { result: 'fail', count_bucket: '0' });
        renderSyncUI();
        return false;
      }
      /* any other HTTP problem: keep the state, try again on the next trigger */
      status = 'error';
      track('sync_run', { result: 'fail', count_bucket: '0' });
      renderSyncUI();
      return false;
    });
  }

  function runSync(){
    if (!getSession()) return Promise.resolve(false);
    if (running){ pending = true; return running; }
    running = doSync().then(function(ok){
      running = null;
      if (pending){ pending = false; schedule(400); }
      return ok;
    }, function(){
      running = null;
      if (pending){ pending = false; schedule(400); }
      return false;
    });
    return running;
  }

  function syncOnce(st, ctx){
    var s = getSession();
    if (!s) return Promise.reject(authError('not-signed-in'));
    ctx.uid = s.user.id;
    st.userId = s.user.id;
    return pushPhotoDeletes(st, ctx)
      .then(function(){ return pushPhotos(st, ctx); })
      .then(function(){ return pushThoughts(st, ctx); })
      .then(function(){ return linkPhotoThoughts(st, ctx); })
      .then(function(){ return pushSettings(st, ctx); })
      .then(function(){ saveSync(st); return pullThoughts(st, ctx); })
      .then(function(){ return pullPhotos(st, ctx); })
      .then(function(){ return pullSettings(st, ctx); })
      .then(function(){ saveSync(st); });
  }

  function signOut(){
    var s = getSession();
    function localDone(){
      removeKey(AUTH_KEY);
      removeKey(SYNC_KEY);
      status = 'idle';
      signedInNoticePending = false;
      if (debounceTimer){ clearTimeout(debounceTimer); debounceTimer = 0; }
      pending = false;
      renderSyncUI();
      track('sync_sign_out', {});
      toast(T('syncSignedOutToast'));
      return true;
    }
    if (!s) return Promise.resolve(localDone());
    var p = rawFetch(SUPABASE_URL + '/auth/v1/logout', {
      method: 'POST',
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: 'Bearer ' + s.access_token }
    }).then(function(){ return localDone(); }, function(){ return localDone(); });
    return p;
  }

  /* =====================================================================
     Settings UI — the Cloud Sync card inside Settings
     ===================================================================== */

  function formatSyncTime(ms){
    try {
      var lang = 'en';
      try { if (typeof window.activeLang === 'function') lang = window.activeLang(); } catch (e) {}
      var d = new Date(Number(ms));
      return d.toLocaleString(lang === 'ko' ? 'ko-KR' : 'en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch (e) {
      try { return new Date(Number(ms)).toLocaleString(); } catch (e2) { return ''; }
    }
  }

  function accountLabel(s){
    if (!s || !s.user) return '';
    var u = s.user;
    if (u.email) return String(u.email);
    if (u.name) return String(u.name);
    if (String(u.provider || '').toLowerCase() === 'kakao') return T('syncAccountKakao');
    return T('syncAccountGeneric');
  }

  function $(id){ try { return document.getElementById(id); } catch (e) { return null; } }
  function setText(id, text){ var n = $(id); if (n) n.textContent = text; }

  function displayStatus(st){
    if (status === 'syncing') return 'syncing';
    if (status === 'offline') return 'waiting';
    if (status === 'error') return 'error';
    if (status === 'ok') return 'ok';
    if (st && st.lastSyncAt) return 'ok';
    if (st && ((st.photoDirty && st.photoDirty.length) || (st.photoDelete && st.photoDelete.length) || !st.migratedFor)) return 'waiting';
    return 'never';
  }

  function renderSyncUI(){
    /* the drawer's backup box reads the same sign-in state (PWA v16) */
    try { if (typeof window.renderDrawerBackupCta === 'function') window.renderDrawerBackupCta(); } catch (e) {}
    var card = $('settingsSyncCard');
    if (!card) return;
    var s = getSession();
    var outBox = $('syncSignedOut');
    var inBox = $('syncSignedIn');
    var sub = $('syncSub');
    var ctx = null;
    try { ctx = (typeof window.activeLang === 'function') ? window.activeLang() : 'en'; } catch (e) {}

    setText('syncTitle', T('syncTitle'));
    if (s){
      msgModel = null;
      if (outBox) outBox.hidden = true;
      if (inBox) inBox.hidden = false;
      setText('syncAccount', accountLabel(s));
      var st = loadSync();
      var ds = displayStatus(st);
      var statusKey = ds === 'syncing' ? 'syncStatusSyncing' : ds === 'waiting' ? 'syncStatusWaiting' : ds === 'error' ? 'syncStatusError' : ds === 'ok' ? 'syncStatusOk' : 'syncStatusNever';
      var statusEl = $('syncStatus');
      if (statusEl){
        statusEl.textContent = T(statusKey);
        statusEl.setAttribute('data-state', ds);
      }
      var timeText = (st && st.lastSyncAt) ? T('syncLast', formatSyncTime(st.lastSyncAt)) : '';
      var timeEl = $('syncLast');
      if (timeEl) timeEl.textContent = timeText;
      /* v31 (IMG_6869): the sync state lives right under the title, in the
         subtitle slot. Only a finished sync writes the recent time
         ('최근 12월 29일 오후 10:57' / 'Last Dec 29, 10:57 PM'); any other state
         (동기화 중…, 오프라인 대기, 동기화 못 함 …, 아직 동기화 전) keeps its own
         words in the same slot with data-state colouring, so no state is lost.
         The old meta row under the account box is folded away (no gap): the
         signed-in card is title+sub / account / Sync now + Sign out. */
      if (sub){
        sub.textContent = (ds === 'ok' && timeText) ? timeText : T(statusKey);
        sub.hidden = false;
        if (sub.setAttribute){
          sub.setAttribute('data-state', ds);
          sub.setAttribute('aria-live', 'polite');
        }
      }
      var nowBtn = $('syncNowBtn');
      if (nowBtn) nowBtn.disabled = (status === 'syncing');
      setText('syncNowLabel', T('syncNow'));
      setText('syncOutLabel', T('syncSignOut'));
      setText('syncNowAria', T('syncNow'));
      var statusRegion = $('syncStatusLine');
      if (statusRegion) statusRegion.hidden = true;
    } else {
      if (outBox) outBox.hidden = false;
      if (inBox) inBox.hidden = true;
      if (sub){
        sub.textContent = T('syncSubOut');
        sub.hidden = false;
        if (sub.removeAttribute){
          sub.removeAttribute('data-state');
          sub.removeAttribute('aria-live');
        }
      }
      setText('syncLead', T('syncLead'));
      setText('syncGoogleLabel', T('syncGoogle'));
      setText('syncKakaoLabel', T('syncKakao'));
      renderSyncMsg();
    }

    /* The quiet note under the Settings list was removed in v17 (2026-12-27). */

    /* the home-screen backup notice gains one gentle line while signed in */
    try {
      var bk = $('pwaBackupSync');
      if (bk){
        bk.textContent = s ? T('syncBackupNoticeLine') : '';
        bk.hidden = !s;
      }
    } catch (e) {}
  }

  /* v24 (2026-12-29): the sign-in failure is kept as a small model (which
     kind of failure, and at most one short safe code) so the line can be drawn
     again in the new language whenever renderSyncUI() runs. */
  var msgModel = null;   /* null | { kind: 'offline' } | { kind: 'fail', category: 'cancel'|'network'|'expired'|'other', reason: '' } */

  /* Only a short plain code reaches the screen: never a stack, a token or a
     sentence. Anything else falls back to the localized "auth error". */
  function safeFailReason(raw){
    var s = String(raw === null || raw === undefined ? '' : raw).trim();
    if (!s) return '';
    if (/eyJ[A-Za-z0-9_-]{8,}/.test(s)) return '';
    if (/^auth_error$/i.test(s)) return '';
    if (!/^[A-Za-z0-9_.-]{1,32}$/.test(s)) return '';
    return s;
  }

  function classifyAuthFailure(value){
    var code = '', name = '';
    if (value && typeof value === 'object'){
      code = String(value.code || value.error_code || value.error || value.message || '');
      name = String(value.name || '');
    } else {
      code = String(value || '');
    }
    var low = (code + ' ' + name).toLowerCase();
    var offline = false;
    try { offline = (typeof navigator !== 'undefined' && navigator.onLine === false); } catch (e) {}
    if (offline || name === 'NetworkError' || /networkerror|failed to fetch|load failed|network request failed/.test(low)){
      return { kind: 'fail', category: 'network', reason: '' };
    }
    if (/access_denied|cancel/.test(low)) return { kind: 'fail', category: 'cancel', reason: '' };
    if (/expired|timeout|timed out|invalid_grant/.test(low)) return { kind: 'fail', category: 'expired', reason: '' };
    return { kind: 'fail', category: 'other', reason: safeFailReason(code) };
  }

  function msgTextFor(model){
    if (!model) return '';
    if (model.kind === 'offline') return T('syncMsgOffline');
    if (model.category === 'cancel') return T('syncMsgCancel');
    if (model.category === 'network') return T('syncMsgNetwork');
    if (model.category === 'expired') return T('syncMsgExpired');
    return T('syncMsgFailReason', model.reason ? model.reason : T('syncMsgReasonAuth'));
  }

  function renderSyncMsg(){
    var msg = $('syncMsg');
    if (!msg) return;
    if (msgModel){
      msg.textContent = msgTextFor(msgModel);
      msg.setAttribute('data-show', '1');
      msg.hidden = false;
    } else {
      msg.textContent = '';
      msg.removeAttribute('data-show');
      msg.hidden = true;
    }
  }

  /* kind: 'offline' or '' (clear) */
  function showSyncMessage(kind){
    msgModel = (kind === 'offline') ? { kind: 'offline' } : null;
    renderSyncMsg();
  }

  function onOAuthTap(provider){
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false){
        showSyncMessage('offline');
        return false;
      }
    } catch (e) {}
    showSyncMessage('');
    signInWithOAuth(provider);
    return true;
  }

  function bindUi(){
    var g = $('syncGoogleBtn');
    if (g && !g.__mmBound){
      g.__mmBound = true;
      g.addEventListener('click', function(e){ if (e && e.preventDefault) e.preventDefault(); onOAuthTap('google'); });
    }
    var k = $('syncKakaoBtn');
    if (k && !k.__mmBound){
      k.__mmBound = true;
      k.addEventListener('click', function(e){ if (e && e.preventDefault) e.preventDefault(); onOAuthTap('kakao'); });
    }
    var now = $('syncNowBtn');
    if (now && !now.__mmBound){
      now.__mmBound = true;
      now.addEventListener('click', function(e){ if (e && e.preventDefault) e.preventDefault(); showSyncMessage(''); syncNow(); });
    }
    var out = $('syncOutBtn');
    if (out && !out.__mmBound){
      out.__mmBound = true;
      out.addEventListener('click', function(e){ if (e && e.preventDefault) e.preventDefault(); signOut(); });
    }
  }

  /* =====================================================================
     Hooks into the app (monkey-patched globals: no app code is rewritten)
     ===================================================================== */

  function noteLocalChange(){
    if (applyingRemote) return;
    if (!getSession()) return;
    schedule();
  }

  function wrap(name, factory){
    try {
      var orig = window[name];
      if (typeof orig !== 'function' || orig.__mmSyncWrapped) return;
      var wrapped = factory(orig);
      wrapped.__mmSyncWrapped = true;
      window[name] = wrapped;
    } catch (e) {}
  }

  function wrapAppHooks(){
    var simple = ['saveThought', 'deleteThought', 'trashThought', 'restoreTrashThought', 'saveTrash',
      'saveLang', 'saveTone', 'saveAutoConnect', 'saveRecentSearches', 'markOnboarded', 'saveGroupNames', 'saveEmptyGroups'];
    simple.forEach(function(name){
      wrap(name, function(orig){
        return function(){
          var r = orig.apply(this, arguments);
          noteLocalChange();
          return r;
        };
      });
    });

    /* a new or re-saved photo: queue its bytes for the Worker */
    function markPhotoDirty(rec){
      try {
        if (!rec || !rec.id || !getSession()) return;
        var st = loadSync();
        if (!st || !st.userId) return;
        var id = String(rec.id);
        if (st.photoDirty.indexOf(id) < 0) st.photoDirty.push(id);
        st.photoDelete = st.photoDelete.filter(function(x){ return x !== id; });
        saveSync(st);
        schedule();
      } catch (e) {}
    }
    wrap('photoUpload', function(orig){
      return function(rec){
        var r = orig.apply(this, arguments);
        markPhotoDirty(rec);
        return r;
      };
    });
    wrap('mediaPut', function(orig){
      return function(record){
        var r = orig.apply(this, arguments);
        markPhotoDirty(record);
        return r;
      };
    });

    /* removed photos: queue the Worker DELETE (idempotent) */
    wrap('photoDelete', function(orig){
      return function(ids){
        var r = orig.apply(this, arguments);
        try {
          if (ids && ids.length && getSession() && !applyingRemote){
            var st = loadSync();
            if (st && st.userId){
              for (var i = 0; i < ids.length; i++){
                var id = String(ids[i] === null || ids[i] === undefined ? '' : ids[i]);
                if (!id) continue;
                st.photoDirty = st.photoDirty.filter(function(x){ return x !== id; });
                if (st.photoDelete.indexOf(id) < 0) st.photoDelete.push(id);
              }
              saveSync(st);
              schedule();
            }
          }
        } catch (e) {}
        return r;
      };
    });

    /* a photo referenced by a thought that still lives on the server (from the
       last pull) is never deleted locally just because this device let it go */
    wrap('referencedPhotoIds', function(orig){
      return function(){
        var ref = orig.apply(this, arguments) || {};
        try {
          var st = getSession() ? loadSync() : null;
          if (st && st.serverRefs){
            for (var p in st.serverRefs){ if (has(st.serverRefs, p) && st.serverRefs[p] > 0) ref[p] = true; }
          }
        } catch (e) {}
        return ref;
      };
    });

    wrap('renderSettings', function(orig){
      return function(){
        var r = orig.apply(this, arguments);
        renderSyncUI();
        return r;
      };
    });
    wrap('applyLanguage', function(orig){
      return function(){
        var r = orig.apply(this, arguments);
        renderSyncUI();
        return r;
      };
    });
    wrap('renderPwaBackupNotice', function(orig){
      return function(){
        var r = orig.apply(this, arguments);
        renderSyncUI();
        return r;
      };
    });
  }

  /* =====================================================================
     Boot
     ===================================================================== */

  /* Keep the server's short error code (e.g. invalid_grant, otp_expired) on
     the thrown error so the failure line can say why. */
  function withAuthCode(e, body){
    try {
      var code = body && (body.error_code || body.error || body.code || body.msg || '');
      if (code) e.code = String(code);
    } catch (err) {}
    return e;
  }

  function exchangePkce(code){
    return rawFetch(SUPABASE_URL + '/auth/v1/token?grant_type=pkce', {
      method: 'POST',
      headers: { apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ auth_code: code })
    }).then(function(res){
      if (!res.ok){
        return res.json().then(
          function(b){ throw withAuthCode(httpError(res.status, 'pkce'), b); },
          function(){ throw httpError(res.status, 'pkce'); }
        );
      }
      return res.json();
    }).then(function(data){
      var s = buildSession(data, '');
      if (!s) throw authError('pkce-bad-payload');
      saveSession(s);
      signedInNoticePending = true;
      return s;
    });
  }

  function verifyTokenHash(v){
    return rawFetch(SUPABASE_URL + '/auth/v1/verify', {
      method: 'POST',
      headers: { apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token_hash: v.token_hash, type: v.type })
    }).then(function(res){
      if (!res.ok){
        return res.json().then(
          function(b){ throw withAuthCode(httpError(res.status, 'verify'), b); },
          function(){ throw httpError(res.status, 'verify'); }
        );
      }
      return res.json();
    }).then(function(data){
      var s = buildSession(data, '');
      if (!s) throw authError('verify-bad-payload');
      saveSession(s);
      signedInNoticePending = true;
      return s;
    });
  }

  function init(){
    bindUi();
    wrapAppHooks();

    if (CALLBACK.error){
      msgModel = classifyAuthFailure(CALLBACK.error);
    }
    if (CALLBACK.signedIn) signedInNoticePending = true;

    var ready = Promise.resolve();
    if (PENDING.code){
      var code = PENDING.code; PENDING.code = '';
      ready = exchangePkce(code).catch(function(err){ msgModel = classifyAuthFailure(err); return null; });
    } else if (PENDING.verify){
      var v = PENDING.verify; PENDING.verify = null;
      ready = verifyTokenHash(v).catch(function(err){ msgModel = classifyAuthFailure(err); return null; });
    }

    ready.then(function(){
      renderSyncUI();
      if (getSession()) schedule(60);
    });

    try {
      window.addEventListener('online', function(){ if (getSession()) runSync(); });
      document.addEventListener('visibilitychange', function(){ if (!document.hidden && getSession()) runSync(); });
      window.addEventListener('focus', function(){ if (getSession() && status !== 'syncing') schedule(800); });
      window.addEventListener('storage', function(e){
        try {
          if (!e || e.key === AUTH_KEY || e.key === SYNC_KEY || e.key === null) renderSyncUI();
        } catch (err) {}
      });
    } catch (e) {}
  }

  /* public surface */
  window.MapMobSync = {
    signInWithOAuth: signInWithOAuth,
    oauthAuthorizeUrl: oauthAuthorizeUrl,
    signOut: signOut,
    syncNow: syncNow,
    runSync: runSync,
    schedule: schedule,
    getSession: getSession,
    isSignedIn: isSignedIn,
    state: loadSync,
    status: function(){ return status; },
    render: renderSyncUI,
    accountLabel: accountLabel
  };

  if (typeof document !== 'undefined'){
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }
})();
