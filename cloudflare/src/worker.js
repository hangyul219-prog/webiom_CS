/* Firebase Realtime Database 대신 쓰는 Cloudflare 서버.

   데이터는 JSON 트리 하나다(Firebase와 같다). 저장은 무료 한도(하루 쓰기 10만 행·읽기 500만 행)를 아끼도록 한다:
   - 깊이 5까지의 마디(예: webiomCs/v1/voc/items/<id>, webiomCs/v1/faq/<id>/data) 하나가 "한 건"이다.
   - 작은 건(8KB 이하)은 깊이 3의 묶음 단위(voc, faq, returns …)마다 256개 묶음으로 나눠, 묶음 하나를 SQLite 한 행에 저장한다.
     2만 건을 한 번에 올려도 쓰는 행은 최대 256개다. 서버가 켜질 때 읽는 행도 그만큼 적다.
   - 큰 건(사진 등)은 따로 한 행. 32KB가 넘으면 메모리에 두지 않고 쓸 때 읽는다.
   - 접속 표시(presence)는 메모리에만 둔다: 하트비트가 매번 행을 쓰지 않게. 서버가 다시 켜지면 브라우저가 다시 보낸다.
   - 한 번의 쓰기 요청에서 같은 묶음이 여러 번 바뀌어도 그 행은 한 번만 쓴다.

   브라우저는 WebSocket 하나로 읽기·쓰기·구독을 한다(cfdb.client.js, /cfdb.js 로 내려준다).
   로그인한 사용자는 전체를 읽고 쓸 수 있다(Firebase 규칙 "auth != null"과 같다). */
import { DurableObject } from "cloudflare:workers";
import CLIENT_JS from "./cfdb.client.js";

const R = 5;                     // 한 건의 깊이(이보다 깊은 값은 그 건의 JSON 안에 있다)
const G = 3;                     // 묶음 단위의 깊이(webiomCs/v1/voc 등). 그 아래 깊이 4·5의 작은 건을 묶는다
const BUCKETS = 256;             // 묶음 단위 하나를 나누는 묶음 수
const BIG = 8 * 1024;            // 이보다 큰 건은 따로 한 행
const LAZY_MIN = 32 * 1024;      // 이보다 큰 행은 메모리에 두지 않는다
const PART = 400_000;            // SQLite 한 칸 2MB 제한 아래로 나눠 저장(한글 3바이트 × 40만 = 1.2MB)
const FRAME = 128 * 1024;        // WebSocket 메시지 하나의 최대 글자 수. 넘으면 나눠 보낸다
const TOKEN_DAYS = 30;
const DEAD_MS = 90_000;          // 이 시간 동안 아무 메시지(ping 포함)가 없으면 끊긴 연결로 본다
const PBKDF2_ITER = 100_000;     // Workers에서 허용하는 최대 반복 횟수
const LOCK_FAILS = 10, LOCK_MS = 10 * 60_000;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/cfdb.js") {
      return new Response(CLIENT_JS, { headers: {
        "content-type": "text/javascript; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "no-cache",
      } });
    }
    if (url.pathname === "/health") return new Response("ok");
    return env.DB.get(env.DB.idFromName("main")).fetch(req);
  },
};

/* ---------- 값 다루기 ---------- */
/* 한 건(또는 깊이 5보다 얕은 곳의 문자열·숫자 값).
   s: JSON(null이면 SQLite에서 읽는다) · own: 따로 한 행 · b: 묶음 번호 · vol: 메모리에만 둔다 */
class Leaf { constructor(s, own, b, path, vol) { this.s = s; this.own = own; this.b = b; this.path = path; this.vol = vol; } }
const segsOf = p => String(p ?? "").split("/").filter(Boolean);
const join = ss => ss.join("/");
const isObj = v => v !== null && typeof v === "object" && !(v instanceof Leaf);
const hasKeys = o => { for (const _ in o) return true; return false; };
/* webiomCs/v1/presence/..., webiomCs/v1/voc/presence/..., webiomCs/v1/returns/presence/... */
export const isVolatile = ss => ss[2] === "presence" || ss[3] === "presence";
export function bucketOf(k) {
  let h = 0x811c9dc5;
  for (let i = 0; i < k.length; i++) { h ^= k.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0) % BUCKETS;
}

/* Firebase처럼 저장한다: 배열은 번호 키 객체로, null·빈 객체는 지운다.
   Firebase가 막는 '#'·'/' 키는 버린다('#'는 묶음 행 이름에 쓴다). */
export function norm(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v !== "object") return null;
  let out = null;
  for (const k of Array.isArray(v) ? v.keys() : Object.keys(v)) {
    const key = String(k);
    if (!key || key === "__proto__" || /[#/]/.test(key)) continue;
    const x = norm(v[k]);
    if (x !== null) (out ??= {})[key] = x;
  }
  return out;
}

/* 트랜잭션 비교용: 키를 정렬한 JSON. 브라우저 쪽(cfdb.client.js)과 똑같아야 한다. */
export function canon(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v !== "object") return JSON.stringify(v);
  return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
}

/* 객체 안 경로에 값을 넣는다(제자리 수정). 비면 null. */
function setIn(obj, rel, v) {
  const k = rel[0];
  if (rel.length === 1) {
    if (v === null) delete obj[k]; else obj[k] = v;
  } else {
    let c = Object.hasOwn(obj, k) ? obj[k] : undefined;
    if (!isObj(c)) { if (v === null) return hasKeys(obj) ? obj : null; c = {}; }
    const r = setIn(c, rel.slice(1), v);
    if (r === null) delete obj[k]; else obj[k] = r;
  }
  return hasKeys(obj) ? obj : null;
}
function dig(v, rel) {
  for (const k of rel) { if (!isObj(v) || !Object.hasOwn(v, k)) return null; v = v[k]; }
  return v ?? null;
}
/* 서로게이트 쌍(이모지 등)을 자르지 않고 나눈다. */
function splitStr(s, size) {
  const out = [];
  for (let i = 0; i < s.length;) {
    let j = Math.min(i + size, s.length);
    if (j < s.length) { const c = s.charCodeAt(j - 1); if (c >= 0xd800 && c <= 0xdbff) j--; }
    out.push(s.slice(i, j)); i = j;
  }
  return out;
}
function overlaps(p, subs) {
  for (const s of subs) {
    if (s === "" || p === "" || p === s || p.startsWith(s + "/") || s.startsWith(p + "/")) return true;
  }
  return false;
}

/* ---------- 인증 도구 ---------- */
const enc = new TextEncoder(), dec = new TextDecoder();
const b64u = bytes => { let s = ""; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const unb64u = s => { s = String(s).replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");
function safeEq(a, b) {
  a = String(a); b = String(b);
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
async function hashPw(pw, saltHex) {
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const salt = Uint8Array.from(saltHex.match(/../g), h => parseInt(h, 16));
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITER }, key, 256));
}

/* ---------- Durable Object ---------- */
export class Database extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // WITHOUT ROWID: 따로 색인을 두지 않아 한 줄을 쓸 때 한 행만 센다
    this.sql.exec("CREATE TABLE IF NOT EXISTS rows(path TEXT PRIMARY KEY, json TEXT NOT NULL, parts INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID");
    this.sql.exec("CREATE TABLE IF NOT EXISTS parts(path TEXT NOT NULL, i INTEGER NOT NULL, s TEXT NOT NULL, PRIMARY KEY(path, i)) WITHOUT ROWID");
    this.sql.exec("CREATE TABLE IF NOT EXISTS users(email TEXT PRIMARY KEY, uid TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, ver INTEGER NOT NULL DEFAULT 1) WITHOUT ROWID");
    this.tree = null;
    this.dirty = null;             // 이번 쓰기에서 다시 써야 할 묶음: 목록 경로 → Set(묶음 번호)
    this.socks = new Map();        // WebSocket → 상태
    this.fails = new Map();        // 이메일 → 로그인 실패 기록
    this.lastSweep = 0;
    this.hmac = null;
    this.usage = { since: Date.now(), rowWrites: 0, rowDeletes: 0, loads: 0 };   // 서버가 켜진 뒤 대략의 사용량
  }

  /* ----- SQLite 행 ----- */
  rowStr(path) {
    const r = this.sql.exec("SELECT json, parts FROM rows WHERE path = ?", path).toArray()[0];
    if (!r) return "null";
    if (!r.parts) return r.json;
    return this.sql.exec("SELECT s FROM parts WHERE path = ? ORDER BY i", path).toArray().map(x => x.s).join("");
  }
  putRow(path, s) {
    this.usage.rowWrites++;
    this.sql.exec("DELETE FROM parts WHERE path = ?", path);
    if (s.length <= PART) {
      this.sql.exec("INSERT INTO rows(path, json, parts) VALUES(?, ?, 0) ON CONFLICT(path) DO UPDATE SET json = excluded.json, parts = 0", path, s);
    } else {
      const ps = splitStr(s, PART);
      this.sql.exec("INSERT INTO rows(path, json, parts) VALUES(?, '', ?) ON CONFLICT(path) DO UPDATE SET json = '', parts = excluded.parts", path, ps.length);
      ps.forEach((x, i) => this.sql.exec("INSERT INTO parts(path, i, s) VALUES(?, ?, ?)", path, i, x));
      this.usage.rowWrites += ps.length;
    }
  }
  delRow(path) {
    this.usage.rowDeletes++;
    this.sql.exec("DELETE FROM rows WHERE path = ?", path);
    this.sql.exec("DELETE FROM parts WHERE path = ?", path);
  }

  /* ----- 메모리 트리 ----- */
  load() {
    if (this.tree) return this.tree;
    this.usage.loads++;
    const root = {};
    const put = (ss, leaf) => {
      let n = root;
      for (let i = 0; i < ss.length - 1; i++) { if (!isObj(n[ss[i]])) n[ss[i]] = {}; n = n[ss[i]]; }
      n[ss[ss.length - 1]] = leaf;
    };
    const q = `SELECT path, CASE WHEN parts = 0 AND (length(json) <= ${LAZY_MIN} OR instr(path, '/#') > 0) THEN json END AS s FROM rows`;
    for (const r of this.sql.exec(q)) {
      const ss = segsOf(r.path);
      if (!ss.length) continue;
      const last = ss[ss.length - 1];
      if (last[0] === "#") {                 // 묶음 행 {"items/<id>": 값, ...}: 안의 건들을 하나씩 편다
        const obj = JSON.parse(r.s ?? this.rowStr(r.path)), b = Number(last.slice(1)), base = ss.slice(0, -1);
        for (const k of Object.keys(obj)) put([...base, ...segsOf(k)], new Leaf(JSON.stringify(obj[k]), false, b, null, false));
      } else {
        put(ss, new Leaf(r.s ?? null, true, -1, r.path, false));
      }
    }
    return (this.tree = root);
  }
  leafStr(l) { return l.s ?? this.rowStr(l.path); }
  nodeAt(ss) {
    let n = this.load();
    for (const k of ss) { if (!isObj(n) || !Object.hasOwn(n, k)) return undefined; n = n[k]; }
    return n;
  }
  markBucket(ss, b) {
    const c = join(ss.slice(0, G));
    let set = this.dirty.get(c);
    if (!set) this.dirty.set(c, (set = new Set()));
    set.add(b);
  }
  /* 한 건(또는 얕은 곳의 값)을 둘 자리를 정하고 저장한다. prev는 그 자리에 있던 건. */
  place(ss, s, prev) {
    const path = join(ss), vol = isVolatile(ss), own = ss.length <= G || s.length > BIG;
    const b = own ? -1 : bucketOf(join(ss.slice(G)));   // 묶음 단위 아래 경로로 나눈다(voc/items/<id> → "items/<id>")
    if (!vol) {
      if (prev && prev.own && !own) this.delRow(path);
      if (prev && !prev.own && own) this.markBucket(ss, prev.b);   // 묶음에서 빼낸다
      if (own) this.putRow(path, s); else this.markBucket(ss, b);
    }
    return new Leaf(own && !vol && s.length > LAZY_MIN ? null : s, own, b, path, vol);
  }
  unplace(ss, prev) {
    if (!prev || prev.vol) return;
    if (prev.own) this.delRow(join(ss)); else this.markBucket(ss, prev.b);
  }
  /* 지우거나 통째로 바꾸는 자리 아래의 건들을 모두 저장에서 뺀다. */
  unplaceAll(ss, n) {
    if (n instanceof Leaf) return this.unplace(ss, n);
    if (isObj(n)) for (const k of Object.keys(n)) this.unplaceAll([...ss, k], n[k]);
  }
  emit(ss, v) {
    if (ss.length < R && isObj(v)) {
      const out = {};
      for (const k of Object.keys(v)) out[k] = this.emit([...ss, k], v[k]);
      return out;
    }
    return this.place(ss, JSON.stringify(v), undefined);
  }
  /* 바뀐 묶음을 메모리에 있는 건들로 다시 만든다(묶음에 드는 작은 건은 항상 메모리에 있다). */
  flushBuckets() {
    for (const [c, bs] of this.dirty) {
      const groups = new Map([...bs].map(b => [b, []]));
      const walk = (n, rel) => {
        for (const k of Object.keys(n)) {
          const x = n[k], r = rel ? rel + "/" + k : k;
          if (x instanceof Leaf) { if (!x.own && !x.vol && groups.has(x.b)) groups.get(x.b).push(JSON.stringify(r) + ":" + x.s); }
          else if (isObj(x)) walk(x, r);
        }
      };
      const node = this.nodeAt(segsOf(c));
      if (isObj(node)) walk(node, "");
      for (const [b, items] of groups) {
        const path = c + "/#" + b;
        if (items.length) this.putRow(path, "{" + items.join(",") + "}"); else this.delRow(path);
      }
    }
    this.dirty.clear();
  }

  /* 경로 하나에 값을 쓴다(v는 norm을 거친 값, null이면 지움). commit이 트랜잭션으로 묶는다. */
  write(ss, v) {
    if (!ss.length) {                     // 전체 교체: 지울 것을 미리 읽지 않는다
      this.sql.exec("DELETE FROM rows"); this.sql.exec("DELETE FROM parts");
      this.tree = {};
      if (isObj(v)) this.tree = this.emit([], v);
      return;
    }
    const root = this.load();
    const lim = Math.min(ss.length, R), chain = [];
    let n = root;
    for (let i = 0; i < lim - 1; i++) {
      const k = ss[i];
      let c = Object.hasOwn(n, k) ? n[k] : undefined;
      if (!isObj(c)) {
        if (v === null) return;                                       // 지울 것이 없다
        if (c instanceof Leaf) this.unplace(ss.slice(0, i + 1), c);   // 값이던 조상은 객체가 된다
        c = n[k] = {};
      }
      chain.push([n, k]);
      n = c;
    }
    const k = ss[lim - 1], prev = Object.hasOwn(n, k) ? n[k] : undefined;
    let next;
    if (ss.length < R) {
      if (prev !== undefined) this.unplaceAll(ss, prev);
      next = v === null ? undefined : this.emit(ss, v);
    } else {
      const at = ss.slice(0, R), old = prev instanceof Leaf ? prev : undefined;
      let val = v;
      if (ss.length > R) {
        let base = old ? JSON.parse(this.leafStr(old)) : null;
        if (!isObj(base)) { if (v === null) return; base = {}; }
        val = setIn(base, ss.slice(R), v);
      }
      if (val === null) { this.unplace(at, old); next = undefined; }
      else next = this.place(at, JSON.stringify(val), old);
    }
    if (next !== undefined) { n[k] = next; return; }
    delete n[k];
    for (let i = chain.length - 1; i >= 0 && !hasKeys(n); i--) { const [p, pk] = chain[i]; delete p[pk]; n = p; }
  }

  /* 경로의 값을 JSON 문자열로. 큰 목록도 다시 파싱하지 않고 이어 붙인다. */
  jsonAt(ss) {
    let n = this.load();
    for (let i = 0; i < ss.length; i++) {
      if (n instanceof Leaf) return JSON.stringify(dig(JSON.parse(this.leafStr(n)), ss.slice(i)));
      if (!isObj(n) || !Object.hasOwn(n, ss[i])) return "null";
      n = n[ss[i]];
    }
    return this.nodeJson(n);
  }
  nodeJson(n) {
    if (n instanceof Leaf) return this.leafStr(n);
    if (!isObj(n)) return "null";
    let out = "";
    for (const k of Object.keys(n)) out += (out ? "," : "") + JSON.stringify(k) + ":" + this.nodeJson(n[k]);
    return out ? "{" + out + "}" : "null";
  }
  valueAt(ss) { return JSON.parse(this.jsonAt(ss)); }

  /* serverTimestamp·increment 자리표를 실제 값으로 바꾼다. */
  resolveSv(v, ss, now) {
    if (!v || typeof v !== "object") return v;
    if (!Array.isArray(v) && Object.hasOwn(v, ".sv") && Object.keys(v).length === 1) {
      const sv = v[".sv"];
      if (sv === "timestamp") return now;
      if (sv && typeof sv === "object" && typeof sv.increment === "number") {
        const cur = this.valueAt(ss);
        return (typeof cur === "number" ? cur : 0) + sv.increment;
      }
      return null;
    }
    const out = Array.isArray(v) ? [] : {};
    for (const k of Object.keys(v)) out[k] = this.resolveSv(v[k], [...ss, k], now);
    return out;
  }
  prep(raw, ss, now) { return norm(this.resolveSv(raw, ss, now)); }

  /* 여러 쓰기를 한 트랜잭션으로 저장하고, 구독 중인 연결에 알린다. */
  commit(ops, notify = true) {
    if (!ops.length) return;
    this.dirty = new Map();
    try {
      this.ctx.storage.transactionSync(() => {
        for (const [ss, v] of ops) this.write(ss, v);
        this.flushBuckets();
      });
    } catch (e) {
      this.tree = null;   // 메모리가 저장소와 어긋났을 수 있다: 다시 읽고, 연결을 끊어 처음부터 받게 한다
      for (const ws of [...this.socks.keys()]) { try { ws.close(1011, "reset"); } catch {} this.socks.delete(ws); }
      throw e;
    } finally { this.dirty = null; }
    if (notify) this.broadcast(ops.map(([ss, v]) => [join(ss), v]));
  }
  broadcast(ops) {
    let all = null;
    for (const [ws, st] of this.socks) {
      if (!st.uid) continue;
      const out = ops.filter(([p]) => overlaps(p, st.subs));
      if (!out.length) continue;
      this.sendText(ws, out.length === ops.length ? (all ??= JSON.stringify({ t: "d", ops })) : JSON.stringify({ t: "d", ops: out }));
    }
  }

  /* ----- WebSocket ----- */
  sendText(ws, text) {
    try {
      if (text.length <= FRAME) { ws.send(text); return; }
      const f = crypto.randomUUID(), parts = splitStr(text, FRAME);
      parts.forEach((s, i) => ws.send(JSON.stringify({ t: "p", f, i, n: parts.length, s })));
    } catch {}
  }
  reply(ws, id, body) { this.sendText(ws, `{"t":"r","id":${Number(id) || 0},${body}}`); }

  onText(ws, st, text) {
    st.seen = Date.now();
    let m;
    try { m = JSON.parse(text); } catch { return; }
    if (m && m.t === "p") {                       // 나눠 온 메시지 합치기(로그인한 연결만)
      if (!st.uid) return;
      let f = st.frames.get(m.f);
      if (!f) st.frames.set(m.f, (f = { n: Number(m.n) || 0, got: 0, parts: [] }));
      if (f.parts[m.i] === undefined) { f.parts[m.i] = String(m.s); f.got++; }
      if (f.got < f.n) return;
      st.frames.delete(m.f);
      return this.onText(ws, st, f.parts.join(""));
    }
    this.sweep();
    try { this.handle(ws, st, m || {}); }
    catch (e) {
      console.error("handle failed", e);
      if (m && m.id) this.reply(ws, m.id, `"err":${JSON.stringify(String((e && e.message) || e))}`);
    }
  }

  /* 여기 처리는 모두 동기다: 확인과 쓰기 사이에 다른 연결의 쓰기가 끼어들지 않는다. */
  handle(ws, st, m) {
    if (m.op === "ping") return this.sendText(ws, '{"t":"pong"}');
    if (m.op === "auth") return void this.authSock(ws, st, m.token);
    if (!st.uid) return;
    const ss = segsOf(m.p), p = join(ss);
    switch (m.op) {
      case "sub":
        st.subs.add(p);
        return this.sendText(ws, `{"t":"init","p":${JSON.stringify(p)},"v":${this.jsonAt(ss)}}`);
      case "unsub":
        st.subs.delete(p);
        return;
      case "get":
        return this.reply(ws, m.id, `"v":${this.jsonAt(ss)}`);
      case "w": {
        const now = Date.now();
        const ops = (Array.isArray(m.ops) ? m.ops : []).map(([q, v]) => { const s = segsOf(q); return [s, this.prep(v, s, now)]; });
        this.commit(ops);
        return this.reply(ws, m.id, `"ok":true`);
      }
      case "cas": {
        const curJson = this.jsonAt(ss);
        if (canon(JSON.parse(curJson)) !== m.e) return this.reply(ws, m.id, `"ok":false,"v":${curJson}`);
        const v = this.prep(m.v, ss, Date.now());
        this.commit([[ss, v]]);
        return this.reply(ws, m.id, `"ok":true,"v":${JSON.stringify(v)}`);
      }
      case "od":
        if (m.a === "cancel") { for (const k of [...st.od.keys()]) if (p === "" || k === p || k.startsWith(p + "/")) st.od.delete(k); }
        else if (m.a === "remove" || m.a === "set" || m.a === "update") st.od.set(p, { a: m.a, v: m.v });
        if (m.id) this.reply(ws, m.id, `"ok":true`);
        return;
    }
  }

  async authSock(ws, st, token) {
    const u = await this.verifyToken(token);
    if (!this.socks.has(ws)) return;
    if (!u) { this.sendText(ws, '{"t":"denied"}'); try { ws.close(4001, "auth"); } catch {} this.closeSock(ws); return; }
    st.uid = u.uid; st.email = u.email;
    this.sendText(ws, JSON.stringify({ t: "hello", now: Date.now(), uid: u.uid }));
  }

  /* 연결이 끝나면 onDisconnect로 맡겨 둔 쓰기를 한다. */
  closeSock(ws) {
    const st = this.socks.get(ws);
    if (!st) return;
    this.socks.delete(ws);
    if (!st.uid || !st.od.size) return;
    const now = Date.now(), ops = [];
    for (const [p, o] of st.od) {
      const ss = segsOf(p);
      if (o.a === "remove") ops.push([ss, null]);
      else if (o.a === "set") ops.push([ss, this.prep(o.v, ss, now)]);
      else if (o.v && typeof o.v === "object") for (const [k, x] of Object.entries(o.v)) { const s = [...ss, ...segsOf(k)]; ops.push([s, this.prep(x, s, now)]); }
    }
    try { this.commit(ops); } catch (e) { console.error("onDisconnect failed", e); }
  }
  sweep() {
    const now = Date.now();
    if (now - this.lastSweep < 30_000) return;
    this.lastSweep = now;
    for (const [ws, st] of [...this.socks]) {
      if (now - st.seen > DEAD_MS) { try { ws.close(4002, "timeout"); } catch {} this.closeSock(ws); }
    }
  }

  /* ----- 로그인·토큰 ----- */
  async key() {
    if (!this.env.TOKEN_SECRET) throw new Error("TOKEN_SECRET is not set");
    return (this.hmac ??= await crypto.subtle.importKey("raw", enc.encode(this.env.TOKEN_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
  }
  async makeToken(payload) {
    const body = b64u(enc.encode(JSON.stringify(payload)));
    return body + "." + b64u(await crypto.subtle.sign("HMAC", await this.key(), enc.encode(body)));
  }
  async verifyToken(token) {
    try {
      const [body, sig] = String(token || "").split(".");
      if (!body || !sig) return null;
      if (!(await crypto.subtle.verify("HMAC", await this.key(), unb64u(sig), enc.encode(body)))) return null;
      const p = JSON.parse(dec.decode(unb64u(body)));
      if (!(p.exp > Date.now())) return null;
      const u = this.sql.exec("SELECT uid, ver FROM users WHERE email = ?", p.email).toArray()[0];
      return u && u.uid === p.uid && u.ver === p.ver ? p : null;   // 비밀번호를 바꾸면 예전 토큰은 끝난다
    } catch { return null; }
  }
  async login(req) {
    let b = {};
    try { b = await req.json(); } catch {}
    const email = String(b.email || "").trim().toLowerCase(), pw = String(b.password || "");
    const now = Date.now(), f = this.fails.get(email);
    if (f && f.until > now) return this.json(req, { code: "auth/too-many-requests" }, 429);
    const u = email ? this.sql.exec("SELECT uid, salt, hash, ver FROM users WHERE email = ?", email).toArray()[0] : null;
    const h = await hashPw(pw, u ? u.salt : "00000000000000000000000000000000");   // 없는 계정도 같은 시간이 걸리게
    if (!u || !safeEq(h, u.hash)) {
      const n = ((f && f.n) || 0) + 1;
      if (this.fails.size > 5000) this.fails.clear();   // 아무 이메일로 계속 시도해 메모리를 채우지 못하게
      this.fails.set(email, n >= LOCK_FAILS ? { n: 0, until: now + LOCK_MS } : { n, until: 0 });
      return this.json(req, { code: "auth/invalid-credential" }, 401);
    }
    this.fails.delete(email);
    const exp = now + TOKEN_DAYS * 86400_000;
    const token = await this.makeToken({ uid: u.uid, email, ver: u.ver, exp });
    return this.json(req, { token, uid: u.uid, email, exp });
  }

  /* ----- 관리(계정·가져오기·내보내기). Authorization: Bearer ADMIN_KEY ----- */
  async admin(req, url) {
    if (!this.env.ADMIN_KEY || !safeEq(req.headers.get("authorization") || "", "Bearer " + this.env.ADMIN_KEY)) {
      return this.json(req, { error: "unauthorized" }, 401);
    }
    const path = url.pathname;
    if (path === "/admin/user" && req.method === "POST") {
      const b = await req.json();
      const email = String(b.email || "").trim().toLowerCase(), pw = String(b.password || "");
      if (!email || pw.length < 6) return this.json(req, { error: "email and password(6+) required" }, 400);
      const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
      const hash = await hashPw(pw, salt);
      const old = this.sql.exec("SELECT uid, ver FROM users WHERE email = ?", email).toArray()[0];
      const uid = old ? old.uid : "u_" + hex(await crypto.subtle.digest("SHA-256", enc.encode(email))).slice(0, 20);
      this.sql.exec("INSERT INTO users(email, uid, salt, hash, ver) VALUES(?, ?, ?, ?, ?) ON CONFLICT(email) DO UPDATE SET salt = excluded.salt, hash = excluded.hash, ver = excluded.ver",
        email, uid, salt, hash, old ? old.ver + 1 : 1);
      return this.json(req, { ok: true, email, uid, updated: !!old });
    }
    if (path === "/admin/users" && req.method === "GET") {
      return this.json(req, this.sql.exec("SELECT email, uid FROM users ORDER BY email").toArray());
    }
    if (path === "/admin/import" && req.method === "POST") {
      // 본문: {"clear":true} 또는 {"ops":[[경로, 값], ...]} — 큰 데이터는 tools/import.mjs가 나눠 보낸다
      const b = JSON.parse(await req.text());
      const ops = b.clear ? [[[], null]] : (Array.isArray(b.ops) ? b.ops : []).map(([p, v]) => [segsOf(p), norm(v)]);
      const before = this.usage.rowWrites;
      this.commit(ops, false);
      for (const ws of [...this.socks.keys()]) { try { ws.close(1012, "reload"); } catch {} this.socks.delete(ws); }   // 접속자는 새로 받는다
      return this.json(req, { ok: true, ops: ops.length, rowWrites: this.usage.rowWrites - before });
    }
    if (path === "/admin/export" && req.method === "GET") {
      return new Response(this.jsonAt(segsOf(url.searchParams.get("path"))), { headers: { "content-type": "application/json; charset=utf-8" } });
    }
    if (path === "/admin/stats" && req.method === "GET") {
      const r = this.sql.exec("SELECT count(*) AS n, coalesce(sum(length(json)), 0) AS chars FROM rows").toArray()[0];
      const p = this.sql.exec("SELECT count(*) AS n, coalesce(sum(length(s)), 0) AS chars FROM parts").toArray()[0];
      return this.json(req, { rows: r.n, rowChars: r.chars, parts: p.n, partChars: p.chars, sockets: this.socks.size, usage: this.usage });
    }
    return this.json(req, { error: "not found" }, 404);
  }

  /* ----- HTTP ----- */
  origins() { return String(this.env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean); }
  originOk(req) { const o = req.headers.get("origin"); return !o || this.origins().includes(o); }
  cors(req) {
    const o = req.headers.get("origin");
    return o && this.origins().includes(o)
      ? { "access-control-allow-origin": o, "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type, authorization", "vary": "origin" }
      : {};
  }
  json(req, body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...this.cors(req) } });
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: this.cors(req) });
    if (!this.originOk(req)) return new Response("forbidden origin", { status: 403 });
    if (url.pathname === "/auth/login" && req.method === "POST") return this.login(req);
    if (url.pathname.startsWith("/admin/")) return this.admin(req, url);
    if (url.pathname === "/ws") {
      if ((req.headers.get("upgrade") || "").toLowerCase() !== "websocket") return new Response("expected websocket", { status: 426 });
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      const st = { uid: null, email: "", subs: new Set(), od: new Map(), frames: new Map(), seen: Date.now() };
      this.socks.set(server, st);
      server.addEventListener("message", e => this.onText(server, st, typeof e.data === "string" ? e.data : ""));
      server.addEventListener("close", () => this.closeSock(server));
      server.addEventListener("error", () => this.closeSock(server));
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("not found", { status: 404 });
  }
}
