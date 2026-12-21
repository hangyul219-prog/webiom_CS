// 로컬 서버(npm run dev)에 붙어 Firebase와 같은 동작을 하는지 확인한다.
//   node test/smoke.mjs          → 쓰기·구독·트랜잭션·onDisconnect·묶음 저장 확인, 끝에 확인용 데이터를 남긴다
//   node test/smoke.mjs verify   → 서버를 껐다 켠 뒤 남긴 데이터가 그대로인지 확인한다
// .dev.vars 의 ADMIN_KEY를 쓴다. 시험 계정은 임의 비밀번호로 매번 다시 만든다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const SERVER = process.env.CFDB_SERVER || "http://127.0.0.1:8787";
const ADMIN_KEY = /ADMIN_KEY\s*=\s*"?([^"\r\n]+)/.exec(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8"))[1];
globalThis.CFDB_SERVER = SERVER;

const admin = async (path, body) => {
  const res = await fetch(SERVER + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer " + ADMIN_KEY, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  assert.ok(res.ok, `${path} ${res.status} ${text}`);
  return JSON.parse(text);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what, ms = 5000) {
  const t = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error("timeout: " + what); await sleep(20); }
}
const client = async tag => import(new URL("../src/cfdb.client.js?" + tag, import.meta.url));

const EMAIL = "webiom@webiom-cs9.firebaseapp.com", PW = randomBytes(12).toString("hex");
const ROOT = "webiomCs/v1";

async function login(db) {
  const auth = db.getAuth(db.initializeApp({}));
  await db.signInWithEmailAndPassword(auth, EMAIL, PW);
  const d = db.getDatabase();
  await until(() => new Promise(res => { const un = db.onValue(db.ref(d, ".info/connected"), s => { un(); res(s.val() === true); }); }), "connected");
  return { auth, d };
}

if (process.argv[2] === "verify") {
  await admin("/admin/user", { email: EMAIL, password: PW });
  const A = await client("v");
  const { d } = await login(A);
  const big = (await A.get(A.ref(d, ROOT + "/smoke/big/x"))).val();
  assert.equal(big.length, 300_000, "big value survives restart");
  const items = (await A.get(A.ref(d, ROOT + "/smoke/items"))).val();
  assert.equal(Object.keys(items).length, 2000, "2000 items survive restart");
  assert.equal(items.k1999.n, 1999);
  assert.equal((await A.get(A.ref(d, ROOT + "/smoke/counter"))).val(), 40);
  const faq = (await A.get(A.ref(d, ROOT + "/smokefaq"))).val();
  assert.equal(Object.keys(faq).length, 299, "faq survives restart");
  assert.equal(faq.f8.data.q, "바뀐 질문");
  assert.equal(typeof faq.f0.updatedAt, "number");
  assert.equal((await A.get(A.ref(d, ROOT + "/presence/x"))).val(), null, "presence is memory only");
  console.log("verify OK", await admin("/admin/stats"));
  process.exit(0);
}

await admin("/admin/user", { email: EMAIL, password: PW });
await admin("/admin/import", { clear: true });
await admin("/admin/import", { ops: [[ROOT + "/meta/schema", 3], [ROOT + "/voc/items/a1", { t: "seed" }]] });

// 로그인 실패
{
  const X = await client("bad");
  await assert.rejects(X.signInWithEmailAndPassword(X.getAuth(), EMAIL, "wrong-password"), e => e.code === "auth/invalid-credential");
}

const A = await client("a"), B = await client("b");
const a = await login(A), b = await login(B);

// 구독 + 쓰기 + serverTimestamp
const seenA = [];
const unA = A.onValue(A.ref(a.d, ROOT + "/voc/items"), s => seenA.push(s.val()));
await until(() => seenA.length >= 1, "initial value");
assert.deepEqual(seenA[0], { a1: { t: "seed" } });
await B.set(B.ref(b.d, ROOT + "/voc/items/a2"), { t: "two", at: B.serverTimestamp() });
await until(() => seenA.some(v => v && v.a2), "A sees B's write");
assert.equal(typeof seenA.at(-1).a2.at, "number", "serverTimestamp resolved");

// update 여러 경로 + null 지우기 + 자식 이벤트
const added = [], changed = [], removed = [];
const r = A.ref(a.d, ROOT + "/voc/items");
const u1 = A.onChildAdded(r, s => added.push(s.key)), u2 = A.onChildChanged(r, s => changed.push(s.key)), u3 = A.onChildRemoved(r, s => removed.push(s.key));
await until(() => added.length === 2, "child_added initial");
await B.update(B.ref(b.d, ROOT + "/voc"), { "items/a3": { t: 3 }, "items/a1/t": "edited", "items/a2": null });
await until(() => added.includes("a3") && changed.includes("a1") && removed.includes("a2"), "child events");
u1(); u2(); u3(); unA();

// 배열은 Firebase처럼 배열로 돌아온다
await A.set(A.ref(a.d, ROOT + "/voc/options/picks"), ["x", "y"]);
assert.deepEqual((await B.get(B.ref(b.d, ROOT + "/voc/options/picks"))).val(), ["x", "y"]);

// 트랜잭션: 두 연결이 동시에 20번씩 더해도 40
await A.set(A.ref(a.d, ROOT + "/smoke/counter"), 0);
await Promise.all([
  ...Array.from({ length: 20 }, () => A.runTransaction(A.ref(a.d, ROOT + "/smoke/counter"), c => (Number(c) || 0) + 1)),
  ...Array.from({ length: 20 }, () => B.runTransaction(B.ref(b.d, ROOT + "/smoke/counter"), c => (Number(c) || 0) + 1)),
]);
assert.equal((await A.get(A.ref(a.d, ROOT + "/smoke/counter"))).val(), 40);
// undefined를 돌려주면 쓰지 않는다
const tx = await A.runTransaction(A.ref(a.d, ROOT + "/smoke/counter"), () => undefined);
assert.equal(tx.committed, false);
assert.equal(tx.snapshot.val(), 40);

// increment
await A.update(A.ref(a.d, ROOT + "/smoke/stat"), { count: A.increment(1) });
await A.update(A.ref(a.d, ROOT + "/smoke/stat"), { count: A.increment(2) });
assert.equal((await A.get(A.ref(a.d, ROOT + "/smoke/stat/count"))).val(), 3);

// query limitToLast
await A.update(A.ref(a.d, ROOT + "/smoke/q"), { a: 1, b: 2, c: 3, d: 4 });
let lastTwo;
const uq = A.onValue(A.query(A.ref(a.d, ROOT + "/smoke/q"), A.orderByKey(), A.limitToLast(2)), s => { lastTwo = s.val(); });
await until(() => lastTwo, "query value");
assert.deepEqual(lastTwo, { c: 3, d: 4 });
uq();

// 접속 표시(presence)는 행을 쓰지 않는다
const before = (await admin("/admin/stats")).usage.rowWrites;
for (let i = 0; i < 10; i++) await A.update(A.ref(a.d, ROOT + "/presence/x"), { at: A.serverTimestamp() });
assert.equal((await admin("/admin/stats")).usage.rowWrites, before, "presence writes no rows");

// onDisconnect: B가 나가면 B의 표시가 지워진다
await B.onDisconnect(B.ref(b.d, ROOT + "/presence/b")).remove();
await B.set(B.ref(b.d, ROOT + "/presence/b"), { by: "B" });
let pres;
const up = A.onValue(A.ref(a.d, ROOT + "/presence"), s => { pres = s.val(); });
await until(() => pres && pres.b, "presence b visible");
await B.signOut(B.getAuth());
await until(() => pres && !pres.b, "onDisconnect removed b");
up();

// 2000건을 한 번에: 행은 묶음 수(최대 256)만큼만 쓴다
const w0 = (await admin("/admin/stats")).usage.rowWrites;
const many = {};
for (let i = 0; i < 2000; i++) many["items/k" + i] = { n: i, name: "항목 " + i + " 😀" };
await A.update(A.ref(a.d, ROOT + "/smoke"), many);
const w1 = (await admin("/admin/stats")).usage.rowWrites;
console.log("2000 items →", w1 - w0, "row writes");
assert.ok(w1 - w0 <= 256, "bulk write is bucketed");
// 한 건 수정은 한 행
await A.set(A.ref(a.d, ROOT + "/smoke/items/k5/name"), "바뀜");
assert.equal((await admin("/admin/stats")).usage.rowWrites - w1, 1, "single edit writes one row");

// FAQ처럼 건이 깊이 4에 있는 목록(faq/<id>/{data,order,updatedAt}): 300건이어도 묶음 행만, 한 건 수정은 3행 이하
const f0 = (await admin("/admin/stats")).usage.rowWrites;
const faq = {};
for (let i = 0; i < 300; i++) faq["f" + i] = { data: { q: "질문 " + i, a: "답 " + i }, order: i, updatedAt: A.serverTimestamp() };
await A.update(A.ref(a.d, ROOT + "/smokefaq"), faq);
const f1 = (await admin("/admin/stats")).usage.rowWrites;
console.log("300 faq →", f1 - f0, "row writes");
assert.ok(f1 - f0 <= 256, "faq bulk is bucketed");
await A.set(A.ref(a.d, ROOT + "/smokefaq/f8"), { data: { q: "바뀐 질문", a: "바뀐 답" }, order: 8, updatedAt: A.serverTimestamp() });
assert.ok((await admin("/admin/stats")).usage.rowWrites - f1 <= 3, "faq item edit ≤ 3 rows");
const faqBack = (await A.get(A.ref(a.d, ROOT + "/smokefaq"))).val();
assert.equal(Object.keys(faqBack).length, 300);
assert.equal(faqBack.f8.data.q, "바뀐 질문");
assert.equal(faqBack.f299.order, 299);
// 한 건을 지우면 그 건만 없어진다
await A.remove(A.ref(a.d, ROOT + "/smokefaq/f9"));
assert.equal((await A.get(A.ref(a.d, ROOT + "/smokefaq/f9"))).val(), null);
assert.equal((await A.get(A.ref(a.d, ROOT + "/smokefaq/f10/order"))).val(), 10);
// 로그아웃한 쪽의 요청은 기다리지 않고 거절된다(Firebase와 같다)
await assert.rejects(B.get(B.ref(b.d, ROOT + "/smokefaq")), e => e.code === "PERMISSION_DENIED");

// 큰 값(나눠 보내기·따로 저장, 이모지가 잘리지 않음)
const bigStr = "가😀".repeat(100_000);
await A.set(A.ref(a.d, ROOT + "/smoke/big/x"), bigStr);
assert.equal((await A.get(A.ref(a.d, ROOT + "/smoke/big/x"))).val(), bigStr);

// 비밀번호를 바꾸면 예전 비밀번호로는 로그인되지 않는다
await admin("/admin/user", { email: EMAIL, password: PW + "x" });
const C = await client("c");
await assert.rejects(C.signInWithEmailAndPassword(C.getAuth(), EMAIL, PW), e => e.code === "auth/invalid-credential");

console.log("smoke OK", (await admin("/admin/stats")));
process.exit(0);
