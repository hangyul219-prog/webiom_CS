# webiom-cs-db (Firebase 대신 쓰는 Cloudflare 서버)

사이트(index.html)는 GitHub Pages에 그대로 두고, 데이터·로그인만 이 서버(Cloudflare Worker + Durable Object)로 옮긴다.
앱 코드는 거의 그대로다: `/cfdb.js`가 Firebase와 같은 이름의 함수를 내려준다.

## 무료 한도 안에서 쓰도록 한 것
| 한도(하루) | 이 서버 |
|---|---|
| 행 쓰기 10만 | 작은 건은 영역(voc, returns, faq …)마다 256개 묶음 행에 담는다. 2만 건을 붙여넣어도 256행. 한 건 수정은 1~3행 |
| 행 읽기 500만 | 서버가 켜질 때 묶음 행만 읽는다(수백~수천 행) |
| 접속 표시(presence) | 메모리에만 둔다. 25초 하트비트는 행을 쓰지 않는다 |
| 실행 시간 13,000 GB-s | 서버 하나가 24시간 켜져 있어도 약 10,800 GB-s |

사용량 확인: `GET /admin/stats` (서버가 켜진 뒤 쓴 행 수), Cloudflare 대시보드 → Workers → Durable Objects.

## 지금 상태 (2026-12-21)
- 서버: `https://webiom-cs-db.hangyul052.workers.dev`
- 서버 주소와 관리 키는 이 폴더의 `.prod.vars`에 있다(git에 안 올라감). 잃어버리면 3번으로 새로 넣는다.
- 데이터: 브라우저 캐시 백업에서 되살린 FAQ·제품정보·가격표·사진·대시보드. VOC·반품·CRM은 Firebase가 잠겨 아직 없다.

## 배포 (PowerShell, 이 폴더에서)
1. 설치·로그인
   ```powershell
   npm install
   npx wrangler login
   ```
2. 배포. 끝에 나오는 주소(`https://webiom-cs-db.<계정>.workers.dev`)를 적어 둔다.
   ```powershell
   npx wrangler deploy
   ```
3. 비밀값 두 개를 넣는다. 각각 아래 명령으로 만든 무작위 문자열을 붙여넣는다. ADMIN_KEY는 따로 보관한다.
   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
   ```powershell
   npx wrangler secret put TOKEN_SECRET
   ```
   ```powershell
   npx wrangler secret put ADMIN_KEY
   ```
4. 계정 만들기(webiom, webiom1, webiom2, webiom3 각각). 비밀번호는 화면에서 묻는다(입력이 보이지 않음).
   Firebase 비밀번호는 옮길 수 없으니 새로 정한다(예전과 같게 해도 된다). 서버 주소·관리 키는 `.prod.vars`에서 읽는다.
   ```powershell
   node tools/user.mjs webiom
   ```
5. Firebase 데이터 옮기기
   - Firebase 콘솔 → Realtime Database → 데이터 → ⋮ → **JSON 내보내기** (데이터베이스가 비활성화 상태면 먼저 다시 켜야 한다)
   - 가져오기(서버의 데이터를 모두 지우고 새로 넣는다):
   ```powershell
   $env:ADMIN_KEY="관리용 비밀값"; node tools/import.mjs https://webiom-cs-db.<계정>.workers.dev C:\경로\내보낸파일.json
   ```
6. `index.html`의 `CF_DB_URL` 주소가 2번 주소인지 확인하고 GitHub에 올린다.

## 로컬 시험
`.dev.vars`(git에 안 올라감)에 `TOKEN_SECRET`, `ADMIN_KEY`를 넣고:
```powershell
npm run dev
```
```powershell
npm test
```
사이트는 `http://127.0.0.1:8080/index.html?cfdb=http://127.0.0.1:8787` 로 열면 로컬 서버에 붙는다(이 컴퓨터 주소만 허용).
