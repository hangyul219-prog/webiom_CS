// Firebase Realtime Database에서 내보낸 JSON을 Cloudflare 서버에 넣는다. 서버의 데이터는 모두 지우고 새로 넣는다.
// --add 를 붙이면 지우지 않고, 서버에 아직 없는 항목만 더한다(이미 있는 항목은 건너뛴다).
// 사용법(PowerShell):
//   $env:ADMIN_KEY="관리용 비밀번호"; node tools/import.mjs https://webiom-cs-db.<계정>.workers.dev C:\경로\export.json [--add]
// 접속 표시(presence)는 넣지 않는다. 묶음 단위로 저장해서 2만 건도 쓰는 행 수는 수백 개다.
import { readFile } from "node:fs/promises";

const args = process.argv.slice(2), add = args.includes("--add");
const [server, file] = args.filter(a => a !== "--add");
const key = process.env.ADMIN_KEY;
if (!server || !file || !key) {
  console.error("usage: ADMIN_KEY=... node tools/import.mjs <server-url> <export.json> [--add]");
  process.exit(1);
}
const base = server.replace(/\/+$/, "");
const BATCH_CHARS = 4_000_000;

async function post(body) {
  const res = await fetch(base + "/admin/import", {
    method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`import failed ${res.status}: ${text}`);
  return JSON.parse(text);
}

const data = JSON.parse(await readFile(file, "utf8"));
const ops = [];
(function walk(ss, v) {
  if (v === null || v === undefined) return;
  if (ss[2] === "presence" || ss[3] === "presence") return;
  if (ss.length < 5 && typeof v === "object") { for (const k of Object.keys(v)) walk([...ss, k], v[k]); return; }
  ops.push([ss.join("/"), v]);
})([], data);

let rowWrites = 0, sent = 0;
if (add) {
  // 항목이 놓일 자리(부모 경로)를 한 번씩 읽어 이미 있는 이름은 빼서, 그사이 누가 입력한 것을 덮지 않는다
  const parents = new Map();
  for (const [p] of ops) parents.set(p.slice(0, p.lastIndexOf("/")), null);
  for (const p of parents.keys()) {
    const res = await fetch(`${base}/admin/export?path=${encodeURIComponent(p)}`, { headers: { authorization: "Bearer " + key } });
    if (!res.ok) throw new Error(`export failed ${res.status}: ${await res.text()}`);
    const v = await res.json();
    parents.set(p, new Set(v && typeof v === "object" ? Object.keys(v) : []));
  }
  const before = ops.length;
  ops.splice(0, ops.length, ...ops.filter(([p]) => !parents.get(p.slice(0, p.lastIndexOf("/"))).has(p.slice(p.lastIndexOf("/") + 1))));
  console.log(`--add: 서버에 이미 있는 ${before - ops.length}개는 건너뜁니다`);
} else rowWrites += (await post(JSON.stringify({ clear: true }))).rowWrites || 0;
for (let i = 0; i < ops.length;) {
  const batch = [];
  let size = 0;
  while (i < ops.length && (batch.length === 0 || size < BATCH_CHARS)) {
    const s = JSON.stringify(ops[i]);
    size += s.length;
    batch.push(ops[i++]);
  }
  const r = await post(JSON.stringify({ ops: batch }));
  rowWrites += r.rowWrites || 0;
  sent += batch.length;
  console.log(`${sent}/${ops.length} items, row writes so far ${rowWrites}`);
}
const stats = await (await fetch(base + "/admin/stats", { headers: { authorization: "Bearer " + key } })).json();
console.log("done", { items: ops.length, rowWrites, rows: stats.rows, parts: stats.parts });
