# 회사 PC 감시기 비밀값 보관과 공용 PC 이전 (2026-12-22)

주문 감시기(`worker/order-runner/local-daemon.mjs`)의 비밀값을 평문 `worker.env` 대신 Windows 계정 전용 암호화 파일에 둔다.
외부 개발자 지적 6번 대응이다. 이 문서에는 비밀값·수취인·내부 주소를 적지 않는다.

## 보관 방식

- 대상: `BOFEEL_LOGIN_PASSWORD`, `FINAL_SUBMISSION_APPROVAL_KEY`, `B2B_SUBMISSION_LEDGER_KEY`, `GITHUB_TOKEN`, Firebase 서비스 계정 JSON(`FIREBASE_SERVICE_ACCOUNT_JSON`), 그리고 선택 값 `EROUM_LOGIN_PASSWORD`(12-29 추가).
- 필수 값: 보필 비밀번호와 서비스 계정 JSON. 제출용 세 값(최종 승인 코드·원장 키·GitHub 토큰)은 준비 전용 PC에서는 없어도 된다. 없으면 기존처럼 워커가 제출을 HOLD하고 감시기 로그에 `SUBMISSION_SECRETS_ABSENT`(키 이름만)를 남긴다. 보관소를 쓰는 동안에는 평문·상위 환경의 같은 키를 무시한다.
- 선택 값: `EROUM_LOGIN_PASSWORD`는 이로움 준비(`ENABLE_EROUM_HTTP_PREPARE=true`)를 쓸 때만 필요하다. 없어도 감시기·보필 준비·검증은 그대로 동작한다. 이로움 준비를 켰는데 `EROUM_LOGIN_ID`(worker.env) 또는 이 값이 없으면 감시기 로그에 `EROUM_LOGIN_SETTINGS_ABSENT`(키 이름만)를 남기고 이로움 작업만 `업체 로그인 설정이 없습니다: <키 이름>`으로 HOLD된다. 보관소가 있으면 평문·상위 환경의 `EROUM_LOGIN_PASSWORD`도 무시한다.
- 위치: `worker.env`와 같은 폴더의 `secrets.dpapi`(기본 `%USERPROFILE%\.membership-order\secrets.dpapi`). 파일 하나에 값을 모은다.
- 암호화: Windows DPAPI(CurrentUser). **만든 PC의 같은 Windows 계정에서만 풀린다.** 파일을 다른 PC나 다른 계정으로 복사하면 풀리지 않는다. 안에 만든 계정 SID와 PC 식별자를 넣어 다른 PC에서 풀리는 경우(도메인 로밍 프로필)도 거부한다.
- 권한: 상속을 끊고 현재 사용자와 SYSTEM만 접근한다. 기존 평문 파일은 `CodexSandboxUsers` 그룹도 읽을 수 있었다.
- 자격 증명 관리자를 고르지 않은 이유: 항목당 2560바이트 제한이 있는데 서비스 계정 JSON은 약 2.4KB이고 UTF-16으로 저장하면 넘는다. 여러 항목으로 쪼개면 일부만 바뀌는 상태가 생긴다. DPAPI 파일은 한 번에 바꿔 넣고(임시 파일 → 이름 바꾸기) 바꾸기 전에 다시 풀어 원본과 비교한다. 새 외부 패키지 없이 Windows PowerShell 5.1의 `ProtectedData`로 처리한다.
- `worker.env`에는 비밀이 아닌 설정만 남긴다: `FIREBASE_DATABASE_URL`, `FIREBASE_QUEUE_PATH`, `BOFEEL_LOGIN_ID`, `EROUM_LOGIN_ID`, `ENABLE_*`, `B2B_HTTP_SUBMIT_VENDORS`, `WORKER_ID`, `GITHUB_REPOSITORY`, 필요하면 `B2B_HTTP_PYTHON`, 그리고 `SECRET_STORE=dpapi`.

감시기 읽기 규칙:

1. 보관소가 있으면 보관소만 쓴다. 풀리지 않음·손상·다른 PC·값 누락이면 평문으로 넘어가지 않는다. 로그에 `SECRET_VAULT_FAILED`(이유 코드·키 이름만)를 남기고 종료 코드 78로 멈춘다. 실행기도 재시작을 반복하지 않는다. 다음 로그온이나 재설치 때 다시 시도한다.
2. 보관소가 없고 `worker.env`에 `SECRET_STORE=dpapi`가 있으면 `VAULT_MISSING`으로 멈춘다.
3. 보관소도 표식도 없을 때만 기존 평문 방식을 쓴다(전환 중 중단 방지).
4. 보관소와 평문이 함께 있으면 보관소 값을 쓰고 `PLAINTEXT_SECRETS_REMAIN`(키 이름만)을 기록한다. 시작 완료 로그 `DAEMON_READY`에 `secretSource`(`vault` 또는 `plaintext`)가 남는다.

관리 명령(`node worker/order-runner/secret-vault-cli.mjs <명령>`, 기본 환경 파일은 `%USERPROFILE%\.membership-order\worker.env`):

| 명령 | 하는 일 |
|---|---|
| `import` | 평문 `worker.env`·서비스 계정 파일을 읽어 보관소를 만들고 다시 풀어 일치를 확인한다. 평문은 지우지 않는다 |
| `verify` | 보관소가 풀리는지, 평문이 남았는지(보관소와 같은지), Python·cryptography 준비를 확인한다. 설치 스크립트도 먼저 실행한다 |
| `remove-plaintext --confirm` | 평문 값(`worker.env`에 직접 적힌 서비스 계정 JSON 포함)이 보관소와 같을 때만 서비스 계정 파일을 먼저 지우고, 성공하면 `worker.env`의 비밀값 줄을 지우고 `SECRET_STORE=dpapi`를 기록한다. 파일 삭제가 실패하면 `worker.env`를 바꾸지 않는다. `--confirm`이 없으면 지울 대상만 보여 준다 |
| `register` | 새 PC 등록. 값은 숨김으로 두 번 입력하고 서비스 계정은 `--service-account-file`로 지정한다. `--transfer-file`로 이전 파일 값을 쓸 수 있다. 준비 전용이면 `--without-submission-keys` |
| `export-transfer --out <경로>` | 기존 PC에서 옮길 값(보필 비밀번호와, 있으면 최종 승인 코드·원장 키·이로움 비밀번호)을 암호 문구(12자 이상)로 잠근 파일로 만든다. scrypt + AES-256-GCM이다 |
| `set-eroum-password` | 보관소의 다른 값은 그대로 두고 `EROUM_LOGIN_PASSWORD` 하나만 추가·교체한다. 아래 "이로움 비밀번호 추가" 참고 |

값은 화면·로그·명령줄 인수에 나오지 않는다. 출력에는 키 이름과 결과만 표시한다. 숨김 입력은 PowerShell 창에서 직접 실행해야 한다.

`verify`는 이로움 준비 상태도 한 줄로 알린다: `이로움 준비: 켜짐, 로그인 값 있음` 또는 `ENABLE_EROUM_HTTP_PREPARE가 켜져 있는데 로그인 값이 없습니다: <키 이름>`(경고만, 종료 코드는 바꾸지 않음). `register`는 이로움 비밀번호를 묻지 않는다(선택 값). `remove-plaintext`는 평문 `EROUM_LOGIN_PASSWORD` 줄도 보관소와 같을 때만 지운다.

### 이로움 비밀번호 추가 (`set-eroum-password`)

1. 보관소가 있어야 한다. 없으면 평문 `worker.env`에 비밀번호를 적지 말고 먼저 `import` 또는 `register`로 보관소를 만든다.
2. `worker.env`에 `EROUM_LOGIN_ID=<아이디>`를 적는다(비밀이 아닌 설정).
3. PowerShell 창에서 `node worker/order-runner/secret-vault-cli.mjs set-eroum-password`를 실행하고 비밀번호를 숨김으로 두 번 입력한다. 대화형 창이 없을 때만 `--stdin`을 붙여 표준 입력 한 줄로 넘길 수 있다(터미널 입력은 거부, 빈 값·여러 줄·4096바이트 초과 거부). 값은 명령줄 인수로 받지 않는다.
4. 명령은 먼저 보관소가 이 PC·계정에서 풀리는지 확인하고, 쓰기 전에 기존 `secrets.dpapi`를 같은 폴더에 `secrets.dpapi.backup-<UTC 시각>-<무작위>`로 **암호화된 그대로** 복사한다(현재 사용자·SYSTEM만 접근, 복사본이 원본과 같은 바이트이고 풀리는지 확인). 그다음 새 보관소를 쓰고 다시 풀어 **나머지 값이 모두 이전과 같은지**(특히 `B2B_SUBMISSION_LEDGER_KEY`) 확인한다. 다르면 원본으로 되돌리고 실패로 끝난다. 같은 값이면 아무것도 쓰지 않는다.
5. 감시기를 다시 시작하고 `verify`와 이로움 금액 확인 한 건으로 확인한 뒤 백업 파일을 지운다.

이전 버전 감시기로 되돌려도 새 보관소를 읽을 수 있다(모르는 키는 무시). 다만 이전 버전의 `import`·`register --replace`로 보관소를 다시 만들면 `EROUM_LOGIN_PASSWORD`가 빠지므로, 되돌린 뒤 다시 올리면 `set-eroum-password`를 한 번 더 실행한다. 백업으로 되돌리려면 감시기를 멈추고 백업 파일을 `secrets.dpapi`로 이름을 바꾼다(같은 PC·계정에서만 풀린다).

> **`B2B_SUBMISSION_LEDGER_KEY`는 새로 만들면 안 된다.** 중복 주문 방지 원장의 HMAC 키라서 바뀌면 과거 주문과 대조가 안 되고 같은 주문이 다시 제출될 수 있다. 새 PC에도 기존 값을 그대로 옮긴다(이전 파일 권장). 최종 승인 코드도 운영 페이지 사용자가 입력하는 코드와 같아야 한다.

## 이 PC 전환 (지휘자 실행)

1. 진행 중 작업이 없는지 확인한다(운영 페이지 RUNNING·SUBMIT_QUEUED 없음, `local-daemon-state.json`의 `active`가 null).
2. `node worker/order-runner/secret-vault-cli.mjs import` → `verify`.
3. 커밋 후 `install-local-daemon.ps1`로 재설치한다(설치 전 `verify` 자동 실행). 로그에서 `DAEMON_READY`의 `secretSource`가 `vault`인지, 페이지에서 "회사 PC 정상"인지 확인한다.
4. `node worker/order-runner/secret-vault-cli.mjs remove-plaintext` 로 대상을 확인한 뒤 `--confirm`으로 지운다. 다시 재설치하거나 다음 재시작 때 `PLAINTEXT_SECRETS_REMAIN`이 없어야 한다.

되돌리기: 평문 삭제 전이면 `secrets.dpapi`만 지우면 기존 평문 방식으로 돌아간다(이전 실행 파일로 돌아가려면 이전 `runner` 폴더로 재설치). 평문 삭제 후에는 보관소가 원본이다. 평문으로 되돌리려면 새 서비스 계정 키 파일과 값을 다시 `worker.env`에 적고 `SECRET_STORE=dpapi` 줄과 `secrets.dpapi`를 지운다.

## 다른 공용 PC로 옮기기

**두 PC에서 동시에 실행하지 않는다.** 같은 작업을 두 감시기가 집어 중복 주문이 날 수 있다.

준비(새 PC):

1. 자동 주문 전용 Windows 계정을 만든다. 다른 직원과 공유하지 않는다. 보관소는 이 계정에서만 풀리므로 감시기 설치·등록·실행을 모두 이 계정에서 한다.
2. 절전·최대 절전을 끈다(전원 연결 시 "절전 안 함"). 감시기는 이 계정의 로그온 때 시작하므로 재부팅 후 반드시 이 계정으로 로그온해야 한다(잠금 화면 상태는 괜찮다). BitLocker를 켠다.
3. 필요한 프로그램: Git, Node.js(현재 24.x, `npm ci`로 `firebase-admin`·`playwright`·`typescript` 설치), Windows PowerShell 5.1(기본 포함), Python 3.12와 `pip install -r worker/order-runner/requirements-http.txt`(`cryptography`). 저장소를 받아 `npm --prefix worker/order-runner ci` → `npm --prefix worker/order-runner run build`.
4. PC 고정 경로: 감시기 기본 위치는 `%USERPROFILE%\.membership-order`다(이제 사용자 이름이 고정돼 있지 않다). Python은 `worker.env`의 `B2B_HTTP_PYTHON`이 우선이고, 없으면 `%USERPROFILE%\.cache\codex-runtimes\...\python.exe`, 그다음 PATH의 `python`이다. 새 PC에서는 `B2B_HTTP_PYTHON`에 설치한 Python 경로를 적는다. 그 밖에 개발 보조 문서·스크립트(`docs/supplier-map.md`, `scripts/package-site-win.mjs`)에 개발 PC 경로가 있으나 감시기 운영과 무관하다.

기존 PC에서:

5. 운영 페이지에서 새 요청을 멈추고, 진행 중·결과 불명확(UNKNOWN, `blocked`, `active` 남음) 작업이 없는지 확인한다. 있으면 주문내역·장바구니를 사람이 먼저 정리한다.
6. `node worker/order-runner/secret-vault-cli.mjs export-transfer --out <USB 경로>\membership-order.motransfer`. 암호 문구는 파일과 다른 경로로 전달한다.
7. `uninstall-local-daemon.ps1`로 감시기를 중지·제거하고 작업 스케줄러에서 `MembershipOrderLocalDaemon`이 없어졌는지 확인한다.

새 PC에서(전용 계정으로 로그온):

8. Firebase 콘솔에서 새 서비스 계정 키를 발급하고, GitHub에서 새 fine-grained 토큰(이 저장소 contents 쓰기만, 만료 있음)을 발급한다.
9. `%USERPROFILE%\.membership-order\worker.env`에 비밀이 아닌 설정과 `SECRET_STORE=dpapi`를 적는다.
10. `node worker/order-runner/secret-vault-cli.mjs register --transfer-file <USB 경로>\membership-order.motransfer --service-account-file <새 키 파일>`. 이전 파일 암호 문구와 새 GitHub 토큰을 숨김 입력한다. 기존 PC의 `secrets.dpapi`를 복사해 오면 풀리지 않는다.
11. `verify` → `install-local-daemon.ps1`. 로그 `DAEMON_READY`(`secretSource: vault`)와 운영 페이지 "회사 PC 정상"을 확인한다. 실제 주문 없이 금액 확인(준비) 한 건으로 연결을 확인한다.
12. 확인이 끝나면 Firebase 콘솔에서 옛 서비스 계정 키를 삭제하고 GitHub에서 옛 토큰을 폐기한다. 내려받은 새 키 파일과 이전 파일(USB·다운로드 폴더 사본 포함)을 지운다.

기존 PC 정리:

13. `%USERPROFILE%\.membership-order`의 `secrets.dpapi`, `worker.env`, 남은 서비스 계정 파일을 지운다. 로그·상태 파일은 필요하면 보관한 뒤 지운다. 옛 키·토큰은 12단계에서 이미 폐기됐으므로 남은 사본은 쓸 수 없다.
