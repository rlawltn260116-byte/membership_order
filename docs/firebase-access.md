# Firebase 접근 잠금 준비

현재 변경은 운영에 적용하지 않았다. 실제 Google 로그인, 운영 허용 목록, 운영 규칙은 지휘자가 허용 계정을 확인한 다음 설정한다. 이 문서의 운영 명령은 준비용이며 자동 실행하지 않는다. 기존 주문 승인·원장·제출 스위치는 유지한다.

## 동작

운영 페이지는 Google 로그인 후 `order-ops-admins/{uid}` 값이 정확히 `true`인 사용자에게 열린다. 일반 조회·다중 경로 PATCH·센터 ETag GET/PUT 모두 Firebase SDK에서 매번 얻은 ID 토큰을 REST `auth` 매개변수로 전달한다. 만료 시 SDK가 갱신하며 URL·토큰은 오류에 출력하지 않는다. 권한 회수 후에도 서버는 다음 요청부터 차단한다. 이미 열려 있는 화면의 표시 내용까지 원격 삭제하지는 않는다.

`database.rules.json`은 기본 거부이며 허용 사용자만 `order-ops` 전체를 읽고 쓴다. 사용자는 자기 허용 여부만 조회하고, 허용 목록 전체 조회나 수정은 할 수 없다. jobs의 status 인덱스를 포함한다. 화면 설정 누락이나 권한 확인 실패 시 주문 화면을 열지 않는다.

로컬 워커는 `worker/order-runner/local-daemon.mjs`의 `initializeApp({credential: cert(...), databaseURL: ...})`와 Admin SDK `getDatabase()`를 사용한다. `databaseAuthVariableOverride`로 권한을 낮추지 않아 서비스 계정의 기존 IAM 권한으로 규칙을 우회한다. 워커 설정과 서비스 계정은 바꾸지 않는다. 에뮬레이터 시험의 규칙 비활성 관리자 문맥은 이 특권 경로를 모의 검증하며 운영 IAM 권한의 실측은 아니다.

## 적용 전 준비

1. 사용자에게 허용할 Google 계정을 확인한다. 이메일·UID·서비스 계정 키·백업 규칙을 공개 저장소나 작업 기록에 적지 않는다.
2. Firebase Console의 Authentication → Sign-in method에서 Google 공급자가 활성인지 확인하고, 꺼져 있으면 지원 이메일을 선택해 활성화한다. 이 작업에는 콘솔의 관리자 설정 조작이 필요하다. 이번에는 수행하지 않았다.
3. Authentication → Settings → Authorized domains에서 실제 GitHub Pages 호스트를 확인한다. 프로젝트 하위 경로가 아닌 호스트만 추가하며, 로컬 시험이 필요하면 `localhost`도 명시적으로 확인한다. Google 팝업은 기본 Firebase `프로젝트ID.firebaseapp.com` Auth 도메인을 사용한다.
4. Firebase 프로젝트 설정에서 Web 앱의 `apiKey`, `authDomain`을 확인한다. GitHub 저장소 Actions Variables에 `NEXT_PUBLIC_FIREBASE_API_KEY`, `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`을 설정한다. 로컬에서는 무시되는 `.env.local`에 둔다. 이 값은 공개 웹 설정이며 서비스 계정 비밀키와 다르다. `.github/workflows/pages.yml`이 빌드에 주입한다.
5. **푸시하기 전에** `localhost`를 승인 도메인으로 확인하고 로컬 `.env.local`을 설정한 뒤 `npm run dev`로 로컬 로그인 화면을 연다. 허용할 사람이 Google 로그인하면 Firebase Authentication의 Users에 UID가 생긴다. 관리자가 확인한 Google 계정과 대조한다. 최초 로그인 직후 허용 목록 등록 전의 거부·확인 오류는 정상이다. 운영 화면은 아직 이전 배포를 유지한다. 설정 변수가 비면 Pages CI의 검증 단계가 실패해 새 배포를 차단한다.

로컬 개발 화면도 운영 RTDB에 연결된다. 이 단계에서는 로그인과 허용 여부 확인만 하고, 작업 생성·업로드·상태 변경은 하지 않는다. 전환 규칙은 무시되는 `.local-analysis/firebase-access/rules-transition.json`에만 보관한다.

## 허용 목록 등록·회수 및 규칙 백업

다음은 저장소 루트에서 실행하는 PowerShell 준비 명령이다. 개인 UID·이메일은 무시되는 `.local-analysis/firebase-access/approved-users.json`에만 보관한다. 형식은 UID·이메일 객체의 배열이며 관리자가 사용자에게 확인한 정확한 계정만 넣는다. 서비스 계정 값은 출력하지 않는다. `loadEnvironment`는 파일을 읽을 뿐 워커를 실행하지 않는다. PowerShell 5.1에서도 한글 오류를 유지하려면 먼저 `$OutputEncoding=[Text.UTF8Encoding]::new($false)`를 설정한다.

먼저 현재 규칙을 무시되는 로컬 경로에 백업한다. 이 명령은 규칙을 변경하지 않는다.

```powershell
New-Item -ItemType Directory -Force .local-analysis/firebase-access | Out-Null
'import {writeFileSync} from "node:fs"; import {loadEnvironment} from "./worker/order-runner/local-daemon.mjs"; import {initializeApp,cert,deleteApp} from "./worker/order-runner/node_modules/firebase-admin/lib/app/index.js"; import {getDatabase} from "./worker/order-runner/node_modules/firebase-admin/lib/database/index.js"; const e=loadEnvironment(); const a=initializeApp({credential:cert(JSON.parse(e.FIREBASE_SERVICE_ACCOUNT_JSON)),databaseURL:e.FIREBASE_DATABASE_URL}); try {writeFileSync(".local-analysis/firebase-access/rules-before.json",await getDatabase(a).getRules(),{flag:"wx"});} finally {await deleteApp(a);}' | node --input-type=module
```

**아래 등록은 전환 규칙으로 허용 목록의 비관리자 쓰기를 차단한 뒤에만 수행한다.** 등록 명령은 비공개 배열의 UID·이메일을 Firebase Auth와 대조하고 Google 연결·활성 상태를 확인한 다음, `order-ops-admins` 전체를 승인된 UID 맵으로 원자적으로 덮어쓴다. 이전 공개 쓰기로 심어진 불명 항목을 남기지 않는다. 빈 목록·중복·이메일 불일치는 저장 전에 실패한다. 관리자가 원래 허용 계정을 확인하는 과정은 생략할 수 없다.

```powershell
'import {readFileSync} from "node:fs"; import {loadEnvironment} from "./worker/order-runner/local-daemon.mjs"; import {initializeApp,cert,deleteApp} from "./worker/order-runner/node_modules/firebase-admin/lib/app/index.js"; import {getDatabase} from "./worker/order-runner/node_modules/firebase-admin/lib/database/index.js"; import {getAuth} from "./worker/order-runner/node_modules/firebase-admin/lib/auth/index.js"; const list=JSON.parse(readFileSync(".local-analysis/firebase-access/approved-users.json","utf8")); if(!Array.isArray(list)||!list.length) throw Error("승인 목록 확인 필요"); const e=loadEnvironment(); const a=initializeApp({credential:cert(JSON.parse(e.FIREBASE_SERVICE_ACCOUNT_JSON)),databaseURL:e.FIREBASE_DATABASE_URL}); try {const map=Object.create(null); for(const item of list){const {uid,email}=item; if(typeof uid!=="string"||!uid||/[.#$\[\]\/]/.test(uid)||map[uid]||typeof email!=="string") throw Error("승인 계정 형식 확인 필요"); const u=await getAuth(a).getUser(uid); if(u.disabled||!u.emailVerified||u.email?.toLowerCase()!==email.trim().toLowerCase()||!u.providerData.some(p=>p.providerId==="google.com")) throw Error("승인 계정 대조 실패"); map[uid]=true;} const r=getDatabase(a).ref("order-ops-admins"); await r.set(map); if(JSON.stringify(Object.keys((await r.get()).val()||{}).sort())!==JSON.stringify(Object.keys(map).sort())) throw Error("저장 후 목록 확인 실패");} finally {await deleteApp(a);}' | node --input-type=module
```

권한 회수는 같은 관리자 초기화에서 `await getDatabase(a).ref("order-ops-admins/"+uid).remove()`로 한다. 브라우저의 로그아웃과 별개로 규칙이 다음 요청을 차단한다. 다른 사용자의 노드나 주문 데이터는 변경하지 않는다.

## 적용 순서와 검증

1. 위 준비·백업·로컬 최초 로그인을 완료한다. **백업 규칙의 모든 최상위 경로, 상위 `.read`/`.write`, 하위 검증과 `.indexOn`을 최종 규칙과 대조한다.** 다른 앱이 쓰는 경로나 추가 인덱스가 있으면 목적과 권한을 확인해 최종 규칙에 보존한다. 알 수 없는 경로가 있으면 적용을 멈추고 지휘자가 범위를 확인한다. `database.rules.json`은 이 앱만을 위한 초안이며 검토 없이 프로젝트 규칙 전체를 교체하면 안 된다.
2. 운영 페이지의 중단 없는 전환을 위해 먼저 **기존 `order-ops` 접근·인덱스는 유지하면서** `order-ops-admins/$uid`에 본인 읽기만 허용하고 비관리자 쓰기를 차단하는 전환 규칙을 비공개 로컬 파일로 만든다. 전환 규칙의 루트에는 공개 `.read`/`.write`가 없어야 한다(상위 허용은 하위 거부보다 우선한다). 이전 루트가 공개였다면 기존 앱 경로별로 필요한 권한을 옮겨, 허용 목록에 루트 공개 권한이 상속되지 않게 한다. 다른 경로·인덱스는 1단계 대조대로 유지하며 새 공개 권한을 추가하지 않는다. 현재 규칙을 확인하지 않았으므로 일반화한 전환 규칙을 자동 생성·적용하지 않는다.
3. 검토한 전환 규칙을 Admin SDK `setRules`로 적용한다(복구 명령의 읽기 파일만 로컬 전환 파일로 바꾸는 방식). 허용 목록에 대한 익명·허용 사용자 쓰기가 모두 거부되고 본인 읽기는 되는지 규칙 시뮬레이터로 확인한다. 이어서 위 등록 명령으로 승인 목록 전체를 교체한다. **이 순서 전에는 새 페이지를 푸시하지 않는다.**
4. 로컬에서 허용 계정의 접근을 확인하고, Variables 검증이 통과한 새 페이지를 지휘자가 `main`에 푸시한다. Pages 자동 배포가 끝난 뒤 운영 호스트의 Google 로그인·허용 목록 조회·주문 목록 조회를 확인한다. 기존 운영 화면을 열어 둔 사람에게 새로고침을 안내한다. 브라우저의 일반 조회와 센터 ETag 요청이 토큰을 보내는지 모의 자료로만 확인하고 실제 주문 생성·업로드·제출은 시험하지 않는다. 아직 `order-ops`는 이전 규칙이므로 서버 잠금은 다음 최종 규칙 단계에서 완료된다.
5. 서비스 계정 워커의 인증 구성을 확인한다. **과거 Apps Script 즉시실행기를 아직 쓰고 있다면 규칙 적용 전에 점검한다.** `scripts/order_dispatcher.gs`는 `FIREBASE_AUTH`가 없으면 익명 조회하므로 잠금 후 실패한다. 단기 사용자 ID 토큰을 속성에 고정하면 만료되므로 사용하지 않는다. 상주 Admin SDK 워커만 사용하는지 확인하거나 별도 승인된 서버 인증 구성이 필요하다. 이 작업에서 트리거·속성·워커 설정은 변경하지 않는다.
6. 1단계의 다른 경로·인덱스 보존을 반영한 최종 규칙을 에뮬레이터로 검증한 뒤, Firebase CLI 관리자 인증과 프로젝트를 확인하고 규칙만 적용한다. 서비스·Auth 공급자를 이 명령으로 배포하지 않는다.

```powershell
npx firebase deploy --only database --project membership-7aef2
```

7. 최종 규칙 적용 직후 관리자 읽기로 허용 목록 전체가 비공개 승인 목록과 정확히 같은지 값 출력 없이 다시 대조한다. 규칙 콘솔 시뮬레이터 또는 데이터가 없는 지정 경로에서 익명·미허용 읽기가 거부되는지 확인한다. 허용 사용자는 주문 목록을 조회하고 상태 인덱스 조회·로컬 워커의 정상 연결을 확인한다. 실제 주문을 실행하지 않는다. URL·토큰·응답 데이터를 로그에 남기지 않는다.

## 복구

오류 시 먼저 허용 목록·Google 공급자·도메인·빌드 설정을 확인한다. 안전한 임시 규칙은 아래와 같으며 브라우저 운영을 일시 중지하고 서비스 계정 워커의 접근은 유지한다. 실제 적용에는 별도 운영 판단이 필요하다.

```json
{"rules":{".read":false,".write":false}}
```

이전 동작으로 정확히 되돌릴 필요가 있고 지휘자가 승인한 경우에만 백업 규칙을 적용한다. 이전 규칙이 공개 접근이었다면 재노출되므로 무조건 복구하지 않는다. 아래 명령은 로컬 백업을 읽어 규칙만 되돌린다.

```powershell
'import {readFileSync} from "node:fs"; import {loadEnvironment} from "./worker/order-runner/local-daemon.mjs"; import {initializeApp,cert,deleteApp} from "./worker/order-runner/node_modules/firebase-admin/lib/app/index.js"; import {getDatabase} from "./worker/order-runner/node_modules/firebase-admin/lib/database/index.js"; const e=loadEnvironment(); const a=initializeApp({credential:cert(JSON.parse(e.FIREBASE_SERVICE_ACCOUNT_JSON)),databaseURL:e.FIREBASE_DATABASE_URL}); try {await getDatabase(a).setRules(readFileSync(".local-analysis/firebase-access/rules-before.json","utf8"));} finally {await deleteApp(a);}' | node --input-type=module
```

## 로컬 검증과 근거

```powershell
node --test lib/firebase-rest.test.mjs
npx firebase emulators:exec --project demo-membership-lock --only database "node --test tools/firebase-rules.test.mjs"
npx tsc --noEmit
npm run build
```

규칙 시험은 데모 프로젝트와 127.0.0.1 에뮬레이터만 허용한다. 에뮬레이터 실행에는 Java 17 이상이 필요하다(현재 고정한 Firebase CLI 14 기준). 운영 설정을 바꾸는 명령은 시험 중 실행하지 않는다.

공식 근거: [Google 로그인 설정](https://firebase.google.com/docs/auth/web/google-signin), [REST ID 토큰 인증](https://firebase.google.com/docs/database/rest/auth), [RTDB 규칙](https://firebase.google.com/docs/database/security), [Admin SDK의 데이터 접근 권한](https://firebase.google.com/docs/database/admin/start).
