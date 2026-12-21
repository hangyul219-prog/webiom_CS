/* cfdb.client.js — 브라우저용 모듈. Worker가 /cfdb.js 로 내려준다.
   Firebase(app·auth·database) 모듈에서 이 앱이 쓰는 함수만 같은 이름·같은 동작으로 내보낸다.
   서버 주소는 이 파일을 내려준 곳(import.meta.url)이다. */

const SERVER = (() => {
  try { const u = new URL(import.meta.url); if (/^https?:$/.test(u.protocol)) return u.origin; } catch {}
  return String(globalThis.CFDB_SERVER || "").replace(/\/+$/, "");
})();
const FRAME = 128 * 1024;
const AUTH_KEY = "cfdb.auth.v1";
const PING_MS = 25_000, DEAD_MS = 70_000, TX_TRIES = 25;

/* ---------- 값 ---------- */
const segs = p => String(p ?? "").split("/").filter(Boolean);
const join = ss => ss.join("/");
const isObj = v => v !== null && typeof v === "object";
const own = (o, k) => isObj(o) && Object.hasOwn(o, k);

/* 서버(worker.js)의 canon과 같아야 한다. */
function canon(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v !== "object") return JSON.stringify(v);
  return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
}
function getIn(n, ss) { for (const k of ss) { if (!own(n, k)) return undefined; n = n[k]; } return n; }
/* 바꾼 경로만 새 객체로 만든다(예전 스냅샷은 그대로 남는다). 비면 undefined. */
function setIn(n, ss, v, i = 0) {
  if (i === ss.length) return v === null ? undefined : v;
  const k = ss[i], base = isObj(n) ? n : undefined, child = base ? base[k] : undefined;
  const nc = setIn(own(base, k) ? child : undefined, ss, v, i + 1);
  if (base && nc === child && (nc !== undefined || !Object.hasOwn(base, k))) return base;
  const out = base ? { ...base } : {};
  if (nc === undefined) delete out[k]; else out[k] = nc;
  for (const _ in out) return out;
  return undefined;
}

/* Firebase 키 순서: 32비트 정수 키를 숫자 순으로 먼저, 나머지는 문자열 순 */
const keyInt = k => (/^-?(0|[1-9]\d{0,9})$/.test(k) && Math.abs(+k) <= 2147483647 && k !== "-0") ? +k : null;
function sortKeys(ks) {
  return ks.map(k => [k, keyInt(k)]).sort((a, b) => {
    if (a[1] !== null && b[1] !== null) return a[1] - b[1];
    if (a[1] !== null) return -1;
    if (b[1] !== null) return 1;
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  }).map(x => x[0]);
}
/* Firebase val()처럼: 새 객체로 복사하고, 번호 키가 촘촘하면 배열로 */
function toVal(n) {
  if (n === undefined || n === null) return null;
  if (!isObj(n)) return n;
  const ks = sortKeys(Object.keys(n));
  let arr = ks.length > 0, max = -1;
  for (const k of ks) { if (!/^(0|[1-9]\d{0,8})$/.test(k)) { arr = false; break; } if (+k > max) max = +k; }
  if (arr && max < 2 * ks.length) { const a = []; for (const k of ks) a[k] = toVal(n[k]); return a; }
  const o = {};
  for (const k of ks) o[k] = toVal(n[k]);
  return o;
}
function sliceLast(n, limit) {
  if (!limit || !isObj(n)) return n;
  const ks = sortKeys(Object.keys(n));
  if (ks.length <= limit) return n;
  const o = {};
  for (const k of ks.slice(-limit)) o[k] = n[k];
  return o;
}
function splitStr(s, size) {
  const out = [];
  for (let i = 0; i < s.length;) {
    let j = Math.min(i + size, s.length);
    if (j < s.length) { const c = s.charCodeAt(j - 1); if (c >= 0xd800 && c <= 0xdbff) j--; }
    out.push(s.slice(i, j)); i = j;
  }
  return out;
}
function guard(fn) { try { fn(); } catch (e) { setTimeout(() => { throw e; }); } }

/* ---------- Reference · Query · DataSnapshot ---------- */
class Reference {
  constructor(path, limit = 0) {
    this._path = path; this._limit = limit;
    const ss = segs(path);
    this.key = ss.length ? ss[ss.length - 1] : null;
  }
  get ref() { return this._limit ? new Reference(this._path) : this; }
  get parent() { const ss = segs(this._path); return ss.length ? new Reference(join(ss.slice(0, -1))) : null; }
  get root() { return new Reference(""); }
  isEqual(o) { return !!o && o._path === this._path && (o._limit || 0) === this._limit; }
  toString() { return SERVER + "/" + this._path; }
  toJSON() { return this.toString(); }
}
class DataSnapshot {
  constructor(key, node, ref) { this.key = key; this._n = node; this.ref = ref; }
  val() { return toVal(this._n); }
  exportVal() { return this.val(); }
  toJSON() { return this.val(); }
  exists() { return this._n !== undefined && this._n !== null; }
  get size() { return isObj(this._n) ? Object.keys(this._n).length : 0; }
  hasChildren() { return this.size > 0; }
  hasChild(p) { return getIn(this._n, segs(p)) !== undefined; }
  child(p) {
    const ss = segs(p);
    return new DataSnapshot(ss.length ? ss[ss.length - 1] : this.key, getIn(this._n, ss), this.ref && new Reference(join([...segs(this.ref._path), ...ss])));
  }
  forEach(cb) {
    if (!isObj(this._n)) return false;
    for (const k of sortKeys(Object.keys(this._n))) if (cb(this.child(k)) === true) return true;
    return false;
  }
}
const snap = (path, node, limit) => { const r = new Reference(path); return new DataSnapshot(r.key, sliceLast(node, limit), r); };

/* ---------- 연결 상태 ---------- */
let ws = null, live = false, nextId = 1, backoff = 1000, retryT = null, pingT = null, lastMsg = 0;
let cache;                         // 구독한 곳의 값(트리)
const regs = new Map();            // 경로 → { segs, ready, ls:Set<listener> }
const pend = new Map();            // 요청 번호 → { msg, res, rej }
const odReg = new Map();           // onDisconnect: 경로 → { a, v }
const frames = new Map();
const info = { connected: false, serverTimeOffset: 0, ls: new Set() };

function sendRaw(s, obj) {
  if (!s || s.readyState !== 1) return;
  const text = JSON.stringify(obj);
  if (text.length <= FRAME) { s.send(text); return; }
  const f = Math.random().toString(36).slice(2) + Date.now().toString(36), parts = splitStr(text, FRAME);
  parts.forEach((x, i) => s.send(JSON.stringify({ t: "p", f, i, n: parts.length, s: x })));
}
const denied = () => Object.assign(new Error("permission_denied"), { code: "PERMISSION_DENIED" });
function rpc(msg) {
  return new Promise((res, rej) => {
    if (!auth.currentUser) return rej(denied());   // Firebase처럼 로그인하지 않았으면 기다리지 않고 거절
    msg.id = nextId++;
    pend.set(msg.id, { msg, res, rej });
    if (live) sendRaw(ws, msg);
  });
}
function setInfo(connected, offset) {
  const changedC = connected !== info.connected, changedO = offset !== undefined && offset !== info.serverTimeOffset;
  info.connected = connected;
  if (offset !== undefined) info.serverTimeOffset = offset;
  for (const l of [...info.ls]) {
    if ((l.key === "connected" && changedC) || (l.key === "serverTimeOffset" && changedO)) callInfo(l);
  }
}
function callInfo(l) {
  if (!info.ls.has(l)) return;
  if (l.once) info.ls.delete(l);
  guard(() => l.cb(snap(".info/" + l.key, info[l.key])));
}

function connect() {
  if (ws || !auth.currentUser || !SERVER) return;
  clearTimeout(retryT); retryT = null;
  let s;
  try { s = new WebSocket(SERVER.replace(/^http/, "ws") + "/ws"); } catch { retry(); return; }
  ws = s;
  s.onopen = () => { lastMsg = Date.now(); sendRaw(s, { op: "auth", token: auth._token }); };
  s.onmessage = e => { if (s === ws) { lastMsg = Date.now(); onText(String(e.data)); } };
  s.onclose = s.onerror = () => {
    if (s !== ws) return;
    ws = null;
    try { s.close(); } catch {}
    down();
    retry();
  };
}
function down() {
  live = false;
  clearInterval(pingT); pingT = null;
  frames.clear();
  setInfo(false);
}
function retry() {
  if (!auth.currentUser || retryT) return;
  retryT = setTimeout(() => { retryT = null; connect(); }, backoff * (0.75 + Math.random() / 2));
  backoff = Math.min(backoff * 2, 30_000);
}
function disconnect() {
  clearTimeout(retryT); retryT = null;
  if (ws) { const s = ws; ws = null; try { s.close(); } catch {} }
  down();
  cache = undefined;
  for (const r of regs.values()) r.ready = false;
  odReg.clear();
  for (const p of pend.values()) p.rej(denied());
  pend.clear();
}
if (typeof addEventListener === "function") {
  addEventListener("online", () => { if (!ws && auth.currentUser) { backoff = 1000; connect(); } });
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !ws && auth.currentUser) { backoff = 1000; connect(); }
  });
}

function onText(text) {
  let m;
  try { m = JSON.parse(text); } catch { return; }
  if (m.t === "p") {
    let f = frames.get(m.f);
    if (!f) frames.set(m.f, f = { n: m.n, got: 0, parts: [] });
    if (f.parts[m.i] === undefined) { f.parts[m.i] = m.s; f.got++; }
    if (f.got < f.n) return;
    frames.delete(m.f);
    onText(f.parts.join(""));
    return;
  }
  switch (m.t) {
    case "hello": {
      live = true; backoff = 1000;
      for (const p of regs.keys()) sendRaw(ws, { op: "sub", p });
      for (const [p, o] of odReg) sendRaw(ws, { op: "od", p, a: o.a, v: o.v });
      for (const x of pend.values()) sendRaw(ws, x.msg);   // 답을 못 받은 요청은 다시 보낸다
      clearInterval(pingT);
      pingT = setInterval(() => {
        if (Date.now() - lastMsg > DEAD_MS) { const s = ws; if (s) s.onclose(); return; }
        sendRaw(ws, { op: "ping" });
      }, PING_MS);
      setInfo(true, Number(m.now) - Date.now());
      return;
    }
    case "denied": signOutLocal(); return;
    case "init": applyInit(m.p, m.v); return;
    case "d": applyDelta(m.ops || []); return;
    case "r": {
      const x = pend.get(m.id);
      if (!x) return;
      pend.delete(m.id);
      if (m.err) x.rej(new Error(m.err)); else x.res(m);
      return;
    }
  }
}

/* ---------- 구독 ---------- */
function fire(path, r, oldN, newN, initial, keys) {
  if (!initial && oldN === newN) return;
  const ls = [...r.ls], o = isObj(oldN) ? oldN : {}, n = isObj(newN) ? newN : {};
  const call = (l, s) => {
    if (!r.ls.has(l)) return;
    if (l.once) unlisten(path, r, l);
    guard(() => l.cb(s));
  };
  if (ls.some(l => l.type !== "value")) {
    const ks = initial || !keys ? new Set([...Object.keys(o), ...Object.keys(n)]) : keys;
    const sorted = sortKeys([...ks]);
    const child = (k, node) => snap(join([...r.segs, k]), node);
    for (const k of sorted) if (Object.hasOwn(o, k) && !Object.hasOwn(n, k)) for (const l of ls) if (l.type === "child_removed") call(l, child(k, o[k]));
    for (const k of sorted) if (!Object.hasOwn(o, k) && Object.hasOwn(n, k)) for (const l of ls) if (l.type === "child_added") call(l, child(k, n[k]));
    for (const k of sorted) if (Object.hasOwn(o, k) && Object.hasOwn(n, k) && o[k] !== n[k]) for (const l of ls) if (l.type === "child_changed") call(l, child(k, n[k]));
  }
  for (const l of ls) if (l.type === "value") call(l, snap(path, newN, l.limit));
}
function applyInit(p, v) {
  const r = regs.get(p), before = cache, ss = segs(p);
  cache = setIn(cache, ss, v);
  if (!r) return;
  const initial = !r.ready;
  r.ready = true;
  fire(p, r, initial ? undefined : getIn(before, ss), getIn(cache, ss), initial, null);
}
function applyDelta(ops) {
  const before = cache, hit = new Map();
  for (const [p, v] of ops) {
    const ps = segs(p);
    cache = setIn(cache, ps, v);
    for (const [rp, r] of regs) {
      if (!r.ready) continue;
      const rs = r.segs;
      const n = Math.min(ps.length, rs.length);
      let same = true;
      for (let i = 0; i < n; i++) if (ps[i] !== rs[i]) { same = false; break; }
      if (!same) continue;
      if (ps.length > rs.length) {                   // 구독한 곳 아래가 바뀌었다: 그 자식만 비교
        if (!hit.has(rp)) hit.set(rp, new Set());
        const ks = hit.get(rp);
        if (ks) ks.add(ps[rs.length]);
      } else hit.set(rp, null);                      // 구독한 곳이나 그 위가 바뀌었다: 전부 비교
    }
  }
  for (const [rp, keys] of hit) {
    const r = regs.get(rp);
    if (r) fire(rp, r, getIn(before, r.segs), getIn(cache, r.segs), false, keys);
  }
}
function unlisten(p, r, l) {
  if (!r.ls.delete(l) || r.ls.size) return;
  if (regs.get(p) === r) {
    regs.delete(p);
    if (live) sendRaw(ws, { op: "unsub", p });
  }
}
function listen(type, q, cb, a3, a4) {
  const opts = (a3 && typeof a3 === "object") ? a3 : (a4 && typeof a4 === "object" ? a4 : {});
  const p = q._path, l = { type, cb, limit: q._limit || 0, once: !!opts.onlyOnce };
  if (p === ".info" || p.startsWith(".info/")) {
    if (type !== "value") return () => {};
    l.key = segs(p)[1] || "connected";
    info.ls.add(l);
    setTimeout(() => callInfo(l), 0);
    return () => { info.ls.delete(l); };
  }
  let r = regs.get(p);
  if (!r) {
    r = { segs: segs(p), ready: false, ls: new Set() };
    regs.set(p, r);
    if (live) sendRaw(ws, { op: "sub", p });
  }
  r.ls.add(l);
  if (r.ready) setTimeout(() => {                     // 이미 받은 값으로 바로 알린다
    if (!r.ls.has(l)) return;
    const node = getIn(cache, r.segs);
    if (type === "value") { if (l.once) unlisten(p, r, l); guard(() => cb(snap(p, node, l.limit))); }
    else if (type === "child_added" && isObj(node)) for (const k of sortKeys(Object.keys(node))) {
      if (!r.ls.has(l)) break;
      guard(() => cb(snap(join([...r.segs, k]), node[k])));
    }
  }, 0);
  return () => unlisten(p, r, l);
}

/* ---------- database 함수 ---------- */
const dbObj = { type: "database" };
export function getDatabase() { return dbObj; }
export function ref(db, path) { return new Reference(join(segs(path))); }
export function child(parent, path) { return new Reference(join([...segs(parent._path), ...segs(path)])); }
export function query(r, ...cs) {
  let limit = r._limit || 0;
  for (const c of cs) if (c && c.type === "limitToLast") limit = c.n;
  return new Reference(r._path, limit);
}
export const orderByKey = () => ({ type: "orderByKey" });
export const limitToLast = n => ({ type: "limitToLast", n: Math.max(0, Number(n) || 0) });
export const serverTimestamp = () => ({ ".sv": "timestamp" });
export const increment = n => ({ ".sv": { increment: Number(n) || 0 } });

export const onValue = (q, cb, a3, a4) => listen("value", q, cb, a3, a4);
export const onChildAdded = (q, cb, a3, a4) => listen("child_added", q, cb, a3, a4);
export const onChildChanged = (q, cb, a3, a4) => listen("child_changed", q, cb, a3, a4);
export const onChildRemoved = (q, cb, a3, a4) => listen("child_removed", q, cb, a3, a4);

export async function get(q) {
  const p = q._path;
  if (p.startsWith(".info")) return snap(p, info[segs(p)[1]]);
  const m = await rpc({ op: "get", p });
  return snap(p, m.v === null ? undefined : m.v, q._limit);
}
export async function set(r, v) { await rpc({ op: "w", ops: [[r._path, v === undefined ? null : v]] }); }
export async function update(r, obj) {
  const base = segs(r._path);
  const ops = Object.keys(obj || {}).map(k => [join([...base, ...segs(k)]), obj[k] === undefined ? null : obj[k]]);
  if (ops.length) await rpc({ op: "w", ops });
}
export const remove = r => set(r, null);

/* 서버 값을 받아 fn을 돌리고, 그 사이 아무도 안 바꿨을 때만 쓴다. 바뀌었으면 새 값으로 다시 한다.
   Firebase처럼 이 브라우저 안에서 같은 경로의 트랜잭션은 줄 세워 하나씩 한다(서로 밀어내며 재시도하지 않게). */
const txChains = new Map();
export function runTransaction(r, fn) {
  const p = r._path;
  const run = (txChains.get(p) || Promise.resolve()).then(() => txOnce(r, fn));
  const tail = run.catch(() => {});
  txChains.set(p, tail);
  tail.then(() => { if (txChains.get(p) === tail) txChains.delete(p); });
  return run;
}
async function txOnce(r, fn) {
  let cur = (await rpc({ op: "get", p: r._path })).v;
  for (let i = 0; i < TX_TRIES; i++) {
    const next = fn(toVal(cur));
    if (next === undefined) return { committed: false, snapshot: snap(r._path, cur === null ? undefined : cur) };
    const res = await rpc({ op: "cas", p: r._path, e: canon(cur), v: next });
    if (res.ok) return { committed: true, snapshot: snap(r._path, res.v === null ? undefined : res.v) };
    cur = res.v;
  }
  throw new Error("transaction: too many retries");
}

export function onDisconnect(r) {
  const p = r._path;
  const reg = (a, v) => {
    if (a === "cancel") { for (const k of [...odReg.keys()]) if (p === "" || k === p || k.startsWith(p + "/")) odReg.delete(k); }
    else odReg.set(p, { a, v });
    return rpc({ op: "od", p, a, v }).then(() => {});
  };
  return { remove: () => reg("remove"), set: v => reg("set", v), update: v => reg("update", v), cancel: () => reg("cancel") };
}

/* ---------- app · auth 함수 ---------- */
const store = (() => {
  try {
    const ls = globalThis.localStorage;
    ls.setItem("cfdb.t", "1"); ls.removeItem("cfdb.t");
    return { get: k => ls.getItem(k), set: (k, v) => ls.setItem(k, v), del: k => ls.removeItem(k) };
  } catch {
    const m = new Map();
    return { get: k => m.get(k) ?? null, set: (k, v) => m.set(k, v), del: k => m.delete(k) };
  }
})();
const auth = { currentUser: null, _token: "", _ls: new Set() };
function userOf(a) {
  return { uid: a.uid, email: a.email, emailVerified: true, isAnonymous: false, providerData: [], getIdToken: async () => a.token };
}
function setUser(a) {
  auth.currentUser = a ? userOf(a) : null;
  auth._token = a ? a.token : "";
  if (a) connect(); else disconnect();
}
function notifyAuth() { for (const cb of [...auth._ls]) guard(() => cb(auth.currentUser)); }
function signOutLocal() { store.del(AUTH_KEY); setUser(null); notifyAuth(); }
try {
  const a = JSON.parse(store.get(AUTH_KEY) || "null");
  if (a && a.token && a.exp > Date.now() + 60_000) setUser(a); else store.del(AUTH_KEY);
} catch {}

const appObj = { name: "[DEFAULT]", options: {} };
export function initializeApp(options) { appObj.options = options || {}; return appObj; }
export function getAuth() { return auth; }
export const browserLocalPersistence = { type: "LOCAL" };
export async function setPersistence() {}
export function onAuthStateChanged(a, cb) {
  auth._ls.add(cb);
  setTimeout(() => { if (auth._ls.has(cb)) guard(() => cb(auth.currentUser)); }, 0);
  return () => { auth._ls.delete(cb); };
}
const authErr = code => Object.assign(new Error(code), { code });
export async function signInWithEmailAndPassword(a, email, password) {
  let res;
  try {
    res = await fetch(SERVER + "/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  } catch { throw authErr("auth/network-request-failed"); }
  let body = {};
  try { body = await res.json(); } catch {}
  if (!res.ok) throw authErr(body.code || (res.status === 429 ? "auth/too-many-requests" : "auth/invalid-credential"));
  const rec = { token: body.token, uid: body.uid, email: body.email, exp: body.exp };
  store.set(AUTH_KEY, JSON.stringify(rec));
  disconnect();                   // 다른 계정이던 연결은 끊고 새 토큰으로
  setUser(rec);
  notifyAuth();
  return { user: auth.currentUser };
}
export async function signOut() { signOutLocal(); }
