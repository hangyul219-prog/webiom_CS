// 로그인 계정을 만들거나 비밀번호를 바꾼다(바꾸면 그 계정의 기존 로그인은 끊긴다).
// 앱의 아이디(webiom, webiom1~3)를 앱이 쓰는 이메일로 바꿔 만든다. 비밀번호는 화면에서 묻고, 입력은 화면에 보이지 않는다.
// 사용법(PowerShell, cloudflare 폴더에서):
//   node tools/user.mjs webiom1                 ← 서버 주소·관리 키는 .prod.vars 에서 읽는다
//   $env:ADMIN_KEY="..."; node tools/user.mjs https://webiom-cs-db.<계정>.workers.dev webiom1
import { createInterface } from "node:readline";
import { existsSync, readFileSync } from "node:fs";

const args = process.argv.slice(2), id = args.at(-1);
const varsFile = new URL("../.prod.vars", import.meta.url);
const vars = existsSync(varsFile) ? readFileSync(varsFile, "utf8") : "";
const pick = k => (new RegExp(`^${k}="([^"]+)"`, "m").exec(vars) || [])[1];
const server = args.length > 1 ? args[0] : pick("SERVER");
const key = process.env.ADMIN_KEY || pick("ADMIN_KEY");
const m = /^webiom([1-3]?)$/.exec(String(id || "").trim().toLowerCase());
if (!server || !m || !key) {
  console.error("사용법: node tools/user.mjs <webiom|webiom1|webiom2|webiom3>   (.prod.vars 가 있어야 한다)");
  process.exit(1);
}
const email = `webiom@webiom-cs${m[1]}.firebaseapp.com`;
const ask = q => new Promise(res => {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl.question(q, a => { rl.close(); process.stdout.write("\n"); res(a); });
  rl._writeToOutput = () => {};   // 비밀번호를 화면에 찍지 않는다
});
const password = process.env.NEW_PASSWORD || (await ask(`${id} 새 비밀번호(6자 이상, 화면에 안 보임): `));
if (!process.env.NEW_PASSWORD && password !== (await ask("한 번 더: "))) { console.error("두 번 입력한 비밀번호가 다릅니다."); process.exit(1); }
const res = await fetch(server.replace(/\/+$/, "") + "/admin/user", {
  method: "POST",
  headers: { authorization: "Bearer " + key, "content-type": "application/json" },
  body: JSON.stringify({ email, password }),
});
const body = await res.json().catch(() => ({}));
console.log(res.ok ? `${id}: ${body.updated ? "비밀번호를 바꿨습니다" : "계정을 만들었습니다"}` : `실패(${res.status}): ${body.error || ""}`);
