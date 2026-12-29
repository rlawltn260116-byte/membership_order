import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SECRET_KEYS, TRANSFER_KEYS, SecretVaultError, parseEnvText, checkSecretValues, encryptTransfer, decryptTransfer,
  readSecretVault, writeSecretVault, loadEnvironmentDetailed, resolvePythonPath, runDpapi, vaultPathFor, VAULT_STOP_EXIT_CODE,
} from './secret-vault.mjs';
import { runCli } from './secret-vault-cli.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const windows = process.platform === 'win32';
// 시험 전용 가짜 값. 실제 비밀값과 무관하다.
const fakeServiceAccount = JSON.stringify({ type: 'service_account', project_id: 'mock-project', private_key_id: 'mock-key-id',
  private_key: 'mock-private-key-' + 'x'.repeat(1700), client_email: 'mock-runner@mock-project.example', client_id: '0' }, null, 2);
const fake = {
  BOFEEL_LOGIN_PASSWORD: 'FAKE-bofeel-pw-7Q2',
  FINAL_SUBMISSION_APPROVAL_KEY: 'FAKE-approval-모의승인-12345',
  B2B_SUBMISSION_LEDGER_KEY: 'FAKE-ledger-key-0123456789abcdef0123456789',
  GITHUB_TOKEN: 'FAKE-github-token-abc',
  FIREBASE_SERVICE_ACCOUNT_JSON: fakeServiceAccount,
};
const leaks = text => Object.values(fake).filter(value => String(text).includes(value.slice(0, 16)));

function tempHome(withPlaintext = true) {
  const dir = mkdtempSync(join(tmpdir(), 'mo-vault-test-'));
  const envFile = join(dir, 'worker.env');
  const lines = ['# 시험용 설정', 'FIREBASE_DATABASE_URL=https://mock.invalid', 'FIREBASE_QUEUE_PATH=order-ops/jobs', 'BOFEEL_LOGIN_ID=mock-id', 'WORKER_ID=mock-worker'];
  if (withPlaintext) {
    lines.push('FIREBASE_SERVICE_ACCOUNT_FILE=firebase-service-account.json');
    for (const key of Object.keys(fake)) if (key !== 'FIREBASE_SERVICE_ACCOUNT_JSON') lines.push(`${key}="${fake[key]}"`);
    writeFileSync(join(dir, 'firebase-service-account.json'), fakeServiceAccount);
  }
  writeFileSync(envFile, lines.join('\r\n') + '\r\n');
  return { dir, envFile, vault: vaultPathFor(envFile) };
}
function io(answers = []) {
  const out = [], err = [], queue = [...answers];
  return { out, err, all: () => out.join('') + err.join(''), io: {
    stdout: { write: text => out.push(text) }, stderr: { write: text => err.push(text) },
    promptHidden: async () => { if (!queue.length) throw new Error('답변 부족'); return queue.shift(); },
    promptVisible: async () => { if (!queue.length) throw new Error('답변 부족'); return queue.shift(); },
    checkPython: () => true,
  } };
}
// DPAPI 대신 쓰는 가짜(비 Windows에서도 판단 로직 시험용). 암호화가 아니라 표식만 붙인다.
const fakeDpapi = (owner = { sid: 'S-mock', machine: 'mock-machine' }) => request => {
  if (request.op === 'identity' || request.op === 'restrict') return { ok: true, ...owner };
  if (request.op === 'protect') return { ok: true, ...owner, data: Buffer.from('MOCK' + request.data).toString('base64') };
  const text = Buffer.from(request.data, 'base64').toString();
  if (!text.startsWith('MOCK')) throw new SecretVaultError('VAULT_DECRYPT_FAILED');
  return { ok: true, ...owner, data: text.slice(4) };
};

test('환경 파일 해석은 기존 규칙과 같고 형식 오류에 값을 싣지 않는다', () => {
  assert.deepEqual(parseEnvText('\uFEFF# c\r\nA=1\r\n B = "two" \r\nC=\'3\'\r\n\r\n'), { A: '1', B: 'two', C: '3' });
  assert.throws(() => parseEnvText('A=1\nsecret-value-without-key'), error => !error.message.includes('secret-value') && /2행/.test(error.message));
});

test('값 점검: 누락·서비스 계정 형식·새 입력 길이 규칙', () => {
  assert.deepEqual(checkSecretValues(fake), { missing: [], absent: [], invalid: [], weak: [] });
  const partial = { ...fake, GITHUB_TOKEN: '', FIREBASE_SERVICE_ACCOUNT_JSON: '{"type":"user"}', B2B_SUBMISSION_LEDGER_KEY: 'short' };
  const result = checkSecretValues(partial);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.absent, ['GITHUB_TOKEN']);
  assert.deepEqual(checkSecretValues({ ...fake, BOFEEL_LOGIN_PASSWORD: '' }).missing, ['BOFEEL_LOGIN_PASSWORD']);
  assert.deepEqual(result.invalid, ['FIREBASE_SERVICE_ACCOUNT_JSON']);
  assert.deepEqual(result.weak, ['B2B_SUBMISSION_LEDGER_KEY']);
  assert.ok(checkSecretValues(partial, { strict: true }).invalid.includes('B2B_SUBMISSION_LEDGER_KEY'));
});

test('이전 파일: 암호 문구 왕복, 틀린 문구·변조·짧은 문구 거부, 서비스 계정·토큰 제외', () => {
  const text = encryptTransfer(fake, '모의 암호 문구 길게 12');
  for (const value of Object.values(fake)) assert.equal(text.includes(value.slice(0, 12)), false);
  assert.deepEqual(decryptTransfer(text, '모의 암호 문구 길게 12'), Object.fromEntries(TRANSFER_KEYS.filter(key => fake[key]).map(key => [key, fake[key]])));
  assert.throws(() => decryptTransfer(text, '다른 암호 문구 길게 12'), /풀 수 없습니다/);
  const outer = JSON.parse(text);
  const tampered = JSON.stringify({ ...outer, header: outer.header.replace('"keys"', '"keyz"') });
  assert.throws(() => decryptTransfer(tampered, '모의 암호 문구 길게 12'), /풀 수 없습니다/);
  assert.throws(() => encryptTransfer(fake, 'short'), /12자 이상/);
  assert.throws(() => decryptTransfer('not json', 'x'), /형식/);
  // 준비 전용 PC: 보필 비밀번호만 있어도 옮길 수 있고, 보필 비밀번호가 없으면 거부한다.
  const prepOnly = encryptTransfer({ BOFEEL_LOGIN_PASSWORD: fake.BOFEEL_LOGIN_PASSWORD }, '모의 암호 문구 길게 12');
  assert.deepEqual(decryptTransfer(prepOnly, '모의 암호 문구 길게 12'), { BOFEEL_LOGIN_PASSWORD: fake.BOFEEL_LOGIN_PASSWORD });
  assert.throws(() => encryptTransfer({ GITHUB_TOKEN: 'x' }, '모의 암호 문구 길게 12'), { code: 'VAULT_MISSING_VALUES' });
});

test('Python 경로: worker.env 지정 우선, 없으면 사용자 폴더 기준 Codex 런타임, 없으면 PATH', () => {
  assert.equal(resolvePythonPath({ B2B_HTTP_PYTHON: 'D:/py/python.exe' }), 'D:/py/python.exe');
  const codex = resolvePythonPath({}, { home: 'X:/home', exists: () => true });
  assert.match(codex.replace(/\\/g, '/'), /^X:\/home\/\.cache\/codex-runtimes\/codex-primary-runtime\/dependencies\/python\/python\.exe$/);
  assert.equal(resolvePythonPath({}, { home: 'X:/home', exists: () => false }), process.platform === 'win32' ? 'python' : 'python3');
});

test('가짜 DPAPI: 보관소 우선, 보관소 없을 때만 평문, 표식이 있으면 평문 금지, 다른 소유자 거부', () => {
  const home = tempHome();
  const dpapi = fakeDpapi();
  const plain = loadEnvironmentDetailed(home.envFile, { dpapi, baseEnv: {} });
  assert.equal(plain.source, 'plaintext');
  assert.equal(plain.env.FIREBASE_SERVICE_ACCOUNT_JSON, fakeServiceAccount);
  writeSecretVault(home.vault, { ...fake, GITHUB_TOKEN: 'FAKE-vault-token-xyz' }, { dpapi });
  const fromVault = loadEnvironmentDetailed(home.envFile, { dpapi, baseEnv: {} });
  assert.equal(fromVault.source, 'vault');
  assert.equal(fromVault.env.GITHUB_TOKEN, 'FAKE-vault-token-xyz');
  assert.ok(fromVault.leftovers.includes('FIREBASE_SERVICE_ACCOUNT_FILE'));
  assert.throws(() => loadEnvironmentDetailed(home.envFile, { dpapi: fakeDpapi({ sid: 'S-other', machine: 'mock-machine' }), baseEnv: {} }), { code: 'VAULT_OWNER_MISMATCH' });
  rmSync(home.vault);
  writeFileSync(home.envFile, readFileSync(home.envFile, 'utf8') + 'SECRET_STORE=dpapi\r\n');
  assert.throws(() => loadEnvironmentDetailed(home.envFile, { dpapi, baseEnv: {} }), error => error.code === 'VAULT_MISSING' && error.exitCode === VAULT_STOP_EXIT_CODE);
  rmSync(home.dir, { recursive: true, force: true });
});

test('실제 Windows DPAPI: 왕복·권한 제한·손상·값 누락·다른 PC 표시', { skip: !windows }, () => {
  const home = tempHome(false);
  writeSecretVault(home.vault, fake, { dpapi: runDpapi });
  const raw = readFileSync(home.vault, 'utf8');
  assert.deepEqual(leaks(raw), []);
  assert.deepEqual(readSecretVault(home.vault), fake);
  assert.deepEqual(readdirSync(home.dir).filter(name => name.endsWith('.tmp')), []);
  // 권한: 상속 해제, 현재 사용자와 SYSTEM만.
  const acl = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$a = Get-Acl -LiteralPath $env:MO_PATH; "protected=" + $a.AreAccessRulesProtected; $a.Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value + "|" + $_.IsInherited }; "me=" + [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],
  { env: { ...process.env, MO_PATH: home.vault }, encoding: 'utf8' }).stdout.trim().split(/\r?\n/);
  const me = acl.pop().replace('me=', '');
  assert.equal(acl.shift(), 'protected=True');
  assert.deepEqual(acl.sort(), [`${me}|False`, 'S-1-5-18|False'].sort());
  // 손상 1: 암호문 바이트 변조 → 풀기 실패.
  const [header, blob] = raw.trim().split('\n');
  const bytes = Buffer.from(blob, 'base64'); bytes[bytes.length - 20] ^= 0xff;
  writeFileSync(home.vault, `${header}\n${bytes.toString('base64')}\n`);
  assert.throws(() => readSecretVault(home.vault), { code: 'VAULT_DECRYPT_FAILED' });
  // 손상 2: 머리글·형식 파손, 빈 파일.
  writeFileSync(home.vault, 'garbage');
  assert.throws(() => readSecretVault(home.vault), { code: 'VAULT_CORRUPT' });
  writeFileSync(home.vault, '');
  assert.throws(() => readSecretVault(home.vault), { code: 'VAULT_CORRUPT' });
  // 값 누락·다른 PC: 실제 DPAPI로 비정상 내용을 직접 암호화해 넣는다.
  const identity = runDpapi({ op: 'identity' });
  const craft = payload => writeFileSync(home.vault, `MEMBERSHIP-ORDER-SECRET-VAULT/1\n${runDpapi({ op: 'protect', data: Buffer.from(JSON.stringify(payload)).toString('base64') }).data}\n`);
  const { BOFEEL_LOGIN_PASSWORD, ...withoutPassword } = fake;
  craft({ format: 'membership-order-secrets', version: 1, owner: { sid: identity.sid, machine: identity.machine }, values: withoutPassword });
  assert.throws(() => readSecretVault(home.vault), error => error.code === 'VAULT_MISSING_VALUES' && error.keys.join() === 'BOFEEL_LOGIN_PASSWORD' && !error.message.includes(fake.GITHUB_TOKEN));
  // 제출용 값이 없는 준비 전용 보관소는 열리되 그 키가 없다.
  const { GITHUB_TOKEN, ...withoutToken } = fake;
  craft({ format: 'membership-order-secrets', version: 1, owner: { sid: identity.sid, machine: identity.machine }, values: withoutToken });
  assert.deepEqual(readSecretVault(home.vault), withoutToken);
  craft({ format: 'membership-order-secrets', version: 1, owner: { sid: identity.sid, machine: 'other-machine' }, values: fake });
  assert.throws(() => readSecretVault(home.vault), { code: 'VAULT_OWNER_MISMATCH' });
  rmSync(home.dir, { recursive: true, force: true });
});

test('실제 Windows: 손상된 보관소면 평문이 있어도 넘어가지 않고 감시기가 78로 멈추며 실행기도 반복하지 않는다', { skip: !windows }, () => {
  const home = tempHome(true);
  writeFileSync(home.vault, 'MEMBERSHIP-ORDER-SECRET-VAULT/1\nAAAA\n');
  assert.throws(() => loadEnvironmentDetailed(home.envFile, { baseEnv: {} }), { code: 'VAULT_DECRYPT_FAILED' });
  const daemon = spawnSync(process.execPath, [join(here, 'local-daemon.mjs'), home.envFile], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
  assert.equal(daemon.status, VAULT_STOP_EXIT_CODE);
  const logFile = () => join(home.dir, 'logs', readdirSync(join(home.dir, 'logs'))[0]);
  let entries = readFileSync(logFile(), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(entries.map(entry => entry.status), ['SECRET_VAULT_FAILED', 'DAEMON_START_FAILED']);
  assert.equal(entries[0].reason, 'VAULT_DECRYPT_FAILED');
  assert.deepEqual(leaks(readFileSync(logFile(), 'utf8') + daemon.stdout + daemon.stderr), []);
  rmSync(join(home.dir, 'logs'), { recursive: true, force: true });
  // 실행기: 78이면 10초 재시작 반복 없이 끝난다.
  const started = Date.now();
  const launcher = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'run-local-daemon.ps1'), '-Node', process.execPath, '-EnvFile', home.envFile],
    { encoding: 'utf8', timeout: 90_000, windowsHide: true });
  assert.equal(launcher.status, 0);
  assert.ok(Date.now() - started < 60_000);
  entries = readFileSync(logFile(), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(entries.filter(entry => entry.status === 'SECRET_VAULT_FAILED').length, 1);
  rmSync(home.dir, { recursive: true, force: true });
});

test('실제 Windows CLI: 가져오기→확인→평문 삭제(명시 단계)→감시기 환경, 값은 출력에 없음', { skip: !windows }, async () => {
  const home = tempHome(true);
  const before = readFileSync(home.envFile, 'utf8');
  // 전환 전(평문만)에는 설치 전 확인이 통과해야 한다. 서비스 계정 파일이 없으면 실패한다.
  let run = io();
  assert.equal(await runCli(['verify', '--env-file', home.envFile], run.io), 0);
  assert.match(run.all(), /보관소: 없음. 감시기는 기존 평문/);
  const noSa = tempHome(false);
  run = io();
  assert.equal(await runCli(['verify', '--env-file', noSa.envFile], { ...run.io, checkPython: () => false }), 1);
  assert.match(run.all(), /Python: .* 확인 실패/);
  rmSync(noSa.dir, { recursive: true, force: true });
  run = io();
  assert.equal(await runCli(['import', '--env-file', home.envFile], run.io), 0);
  assert.match(run.all(), /원본과 모두 같음/);
  assert.equal(readFileSync(home.envFile, 'utf8'), before); // 평문은 가져오기에서 건드리지 않는다.
  assert.deepEqual(readSecretVault(home.vault), fake);
  run = io();
  assert.equal(await runCli(['import', '--env-file', home.envFile], run.io), 1); // 덮어쓰기는 --replace 필요
  run = io();
  assert.equal(await runCli(['verify', '--env-file', home.envFile], run.io), 0);
  assert.match(run.all(), /보관소: 정상/); assert.match(run.all(), /보관소와 같음/);
  // --confirm 없이는 아무것도 지우지 않는다.
  run = io();
  assert.equal(await runCli(['remove-plaintext', '--env-file', home.envFile], run.io), 2);
  assert.equal(readFileSync(home.envFile, 'utf8'), before);
  // 평문이 보관소와 다르면 지우지 않는다.
  writeFileSync(home.envFile, before.replace(fake.GITHUB_TOKEN, 'FAKE-other-token'));
  run = io();
  assert.equal(await runCli(['remove-plaintext', '--env-file', home.envFile, '--confirm'], run.io), 1);
  assert.match(run.all(), /GITHUB_TOKEN/);
  writeFileSync(home.envFile, before);
  run = io();
  assert.equal(await runCli(['remove-plaintext', '--env-file', home.envFile, '--confirm'], run.io), 0);
  const after = readFileSync(home.envFile, 'utf8');
  assert.deepEqual(leaks(after), []);
  assert.match(after, /^BOFEEL_LOGIN_ID=mock-id$/m); assert.match(after, /^SECRET_STORE=dpapi$/m); assert.match(after, /^# 시험용 설정/);
  assert.equal(existsSync(join(home.dir, 'firebase-service-account.json')), false);
  const loaded = loadEnvironmentDetailed(home.envFile, { baseEnv: {} });
  assert.equal(loaded.source, 'vault'); assert.deepEqual(loaded.leftovers, []);
  for (const key of Object.keys(fake)) assert.equal(loaded.env[key], fake[key]);
  assert.equal('EROUM_LOGIN_PASSWORD' in loaded.env, false);
  // 보관소를 지우면 표식 때문에 평문으로 넘어가지 않는다.
  rmSync(home.vault);
  run = io();
  assert.equal(await runCli(['verify', '--env-file', home.envFile], run.io), 1);
  assert.throws(() => loadEnvironmentDetailed(home.envFile, { baseEnv: {} }), { code: 'VAULT_MISSING' });
  rmSync(home.dir, { recursive: true, force: true });
});

test('실제 Windows CLI: 이전 파일 내보내기 → 새 PC 등록(숨김 입력·서비스 계정 파일), 원장 키 경고, 잘못된 입력 거부', { skip: !windows }, async () => {
  const oldPc = tempHome(true);
  const transfer = join(oldPc.dir, 'move.motransfer');
  let run = io(['모의 이전 암호 문구 1234', '모의 이전 암호 문구 1234']);
  assert.equal(await runCli(['export-transfer', '--env-file', oldPc.envFile, '--out', transfer], run.io), 0);
  assert.match(run.all(), /B2B_SUBMISSION_LEDGER_KEY/);
  assert.deepEqual(leaks(readFileSync(transfer, 'utf8')), []);
  const newPc = tempHome(false);
  const downloaded = join(newPc.dir, 'new-key.json');
  writeFileSync(downloaded, fakeServiceAccount);
  // 이전 파일 + 새로 발급한 토큰(두 번 입력) + 서비스 계정 파일.
  run = io(['모의 이전 암호 문구 1234', 'FAKE-new-token-123', 'FAKE-new-token-123']);
  assert.equal(await runCli(['register', '--env-file', newPc.envFile, '--transfer-file', transfer, '--service-account-file', downloaded], run.io), 0);
  assert.match(run.all(), /복사해 와도 풀리지 않으므로/);
  assert.deepEqual(readSecretVault(newPc.vault), { ...fake, GITHUB_TOKEN: 'FAKE-new-token-123' });
  // 직접 입력: 두 번 입력이 다르면 중단, 원장 키가 짧으면 거부, 이미 있으면 --replace 필요.
  run = io();
  assert.equal(await runCli(['register', '--env-file', newPc.envFile], run.io), 1);
  const typed = tempHome(false);
  run = io(['pw-1', 'pw-2']);
  assert.equal(await runCli(['register', '--env-file', typed.envFile], run.io), 1);
  assert.match(run.all(), /다릅니다/);
  run = io(['pw-1', 'pw-1', 'approval-code-123', 'approval-code-123', 'short-ledger', 'short-ledger', 'tok', 'tok', downloaded]);
  assert.equal(await runCli(['register', '--env-file', typed.envFile], run.io), 1);
  assert.match(run.all(), /원장 키를 옮기|새로 만들면 과거 주문과 대조가 안/); assert.match(run.all(), /B2B_SUBMISSION_LEDGER_KEY/);
  assert.equal(existsSync(typed.vault), false);
  assert.deepEqual(leaks(run.all()), []);
  // 다른 PC에서 만든 보관소(소유자 불일치)를 복사해 온 경우를 흉내 낸다: 잘못된 암호문은 풀기 실패로 안내된다.
  writeFileSync(typed.vault, readFileSync(newPc.vault, 'utf8').replace(/\n([A-Za-z0-9+/]{8})/, '\nAAAAAAAA'));
  run = io();
  assert.equal(await runCli(['verify', '--env-file', typed.envFile], run.io), 1);
  assert.match(run.all(), /VAULT_DECRYPT_FAILED|VAULT_CORRUPT/);
  for (const dir of [oldPc.dir, newPc.dir, typed.dir]) rmSync(dir, { recursive: true, force: true });
});

test('고정 사용자 경로 제거와 설치·실행기 연결', () => {
  const daemon = readFileSync(join(here, 'local-daemon.mjs'), 'utf8');
  assert.equal(/C:\/Users\/woori/i.test(daemon), false);
  assert.match(readFileSync(join(here, 'run-local-daemon.ps1'), 'utf8'), /ExitCode -eq 78\) \{ break \}/);
  const install = readFileSync(join(here, 'install-local-daemon.ps1'), 'utf8');
  assert.match(install, /'secret-vault\.mjs','secret-vault-cli\.mjs'/);
  assert.match(install, /secret-vault-cli\.mjs'\) verify --env-file \$EnvFile/);
});

test('숨김 입력: 입력 글자를 화면에 쓰지 않고 지우기·취소를 처리하며 TTY가 아니면 거부', async () => {
  const { EventEmitter } = await import('node:events');
  const { promptHidden } = await import('./secret-vault-cli.mjs');
  const written = [];
  const output = { write: text => written.push(text) };
  const makeInput = () => Object.assign(new EventEmitter(), { isTTY: true, raw: null, setRawMode(on) { this.raw = on; }, setEncoding() {}, resume() {}, pause() {} });
  let input = makeInput();
  const pending = promptHidden('값: ', { input, output });
  input.emit('data', 'FAKE-se'); input.emit('data', 'x\u0008cret\r');
  assert.equal(await pending, 'FAKE-secret');
  assert.equal(input.raw, false);
  assert.equal(written.join('').includes('FAKE'), false);
  input = makeInput();
  const cancelled = promptHidden('값: ', { input, output });
  input.emit('data', 'abc\u0003');
  await assert.rejects(cancelled, /취소/);
  await assert.rejects(promptHidden('값: ', { input: { isTTY: false }, output }), /PowerShell 창/);
});

test('실제 Windows: 한글 경로에서도 권한 제한·왕복이 된다(콘솔 코드페이지 무관)', { skip: !windows }, () => {
  const base = mkdtempSync(join(tmpdir(), 'mo-vault-test-'));
  const dir = join(base, '한글 폴더 김모의');
  mkdirSync(dir);
  const vault = join(dir, 'secrets.dpapi');
  writeSecretVault(vault, fake);
  assert.deepEqual(readSecretVault(vault), fake);
  rmSync(base, { recursive: true, force: true });
});

test('실제 Windows CLI: worker.env 인라인 서비스 계정 JSON도 대조·삭제하고, 파일 삭제 실패 시 worker.env를 바꾸지 않는다', { skip: !windows }, async () => {
  const home = tempHome(true);
  const saFile = join(home.dir, 'firebase-service-account.json');
  const compact = JSON.stringify(JSON.parse(fakeServiceAccount));
  // 인라인 값이 파일(보관소 값)과 다르면 지우기를 거부한다.
  writeFileSync(home.envFile, readFileSync(home.envFile, 'utf8') + 'FIREBASE_SERVICE_ACCOUNT_JSON=' + compact + '\r\n');
  let run = io();
  assert.equal(await runCli(['import', '--env-file', home.envFile], run.io), 0);
  run = io();
  assert.equal(await runCli(['remove-plaintext', '--env-file', home.envFile, '--confirm'], run.io), 1);
  assert.match(run.all(), /FIREBASE_SERVICE_ACCOUNT_JSON/);
  // 파일도 같은 한 줄 JSON으로 맞추면 대조가 통과한다.
  writeFileSync(saFile, compact);
  run = io();
  assert.equal(await runCli(['import', '--env-file', home.envFile, '--replace'], run.io), 0);
  // 다른 프로세스가 삭제 공유 없이 열어 두면 파일 삭제가 실패하고 worker.env는 그대로다.
  const before = readFileSync(home.envFile, 'utf8');
  const locker = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$f = [IO.File]::Open($env:MO_PATH, "Open", "Read", "Read"); [Console]::Out.WriteLine("locked"); [Console]::Out.Flush(); Start-Sleep -Seconds 60; $f.Close()'],
  { env: { ...process.env, MO_PATH: saFile }, windowsHide: true });
  await new Promise((done, fail) => { locker.stdout.on('data', d => String(d).includes('locked') && done()); locker.once('exit', () => fail(new Error('잠금 실패'))); });
  try {
    run = io();
    assert.equal(await runCli(['remove-plaintext', '--env-file', home.envFile, '--confirm'], run.io), 1);
    assert.match(run.all(), /지우지 못했습니다/);
    assert.equal(readFileSync(home.envFile, 'utf8'), before);
  } finally {
    locker.kill();
    await new Promise(done => locker.exitCode !== null ? done() : locker.once('exit', done));
  }
  run = io();
  assert.equal(await runCli(['remove-plaintext', '--env-file', home.envFile, '--confirm'], run.io), 0);
  const after = readFileSync(home.envFile, 'utf8');
  assert.equal(/FIREBASE_SERVICE_ACCOUNT_(JSON|FILE)=/.test(after), false);
  assert.deepEqual(leaks(after), []);
  assert.equal(existsSync(saFile), false);
  rmSync(home.dir, { recursive: true, force: true });
});

test('실제 Windows: 준비 전용(제출용 값 없음) PC도 가져오기·등록되고 상위 환경의 같은 키가 섞이지 않는다', { skip: !windows }, async () => {
  const home = tempHome(true);
  writeFileSync(home.envFile, readFileSync(home.envFile, 'utf8').split(/\r\n/).filter(line => !/^(FINAL_SUBMISSION_APPROVAL_KEY|B2B_SUBMISSION_LEDGER_KEY|GITHUB_TOKEN)=/.test(line)).join('\r\n'));
  let run = io();
  assert.equal(await runCli(['import', '--env-file', home.envFile], run.io), 0);
  assert.match(run.all(), /제출용 값 없음/);
  const loaded = loadEnvironmentDetailed(home.envFile, { baseEnv: { GITHUB_TOKEN: 'FAKE-parent-env-token' } });
  assert.equal(loaded.source, 'vault');
  assert.deepEqual(loaded.absent, ['FINAL_SUBMISSION_APPROVAL_KEY', 'B2B_SUBMISSION_LEDGER_KEY', 'GITHUB_TOKEN']);
  assert.equal('GITHUB_TOKEN' in loaded.env, false);
  assert.equal(loaded.env.BOFEEL_LOGIN_PASSWORD, fake.BOFEEL_LOGIN_PASSWORD);
  const fresh = tempHome(false);
  run = io(['pw-only-1', 'pw-only-1']);
  assert.equal(await runCli(['register', '--env-file', fresh.envFile, '--without-submission-keys', '--service-account-file', join(home.dir, 'firebase-service-account.json')], run.io), 0);
  assert.deepEqual(readSecretVault(fresh.vault), { BOFEEL_LOGIN_PASSWORD: 'pw-only-1', FIREBASE_SERVICE_ACCOUNT_JSON: fakeServiceAccount });
  for (const dir of [home.dir, fresh.dir]) rmSync(dir, { recursive: true, force: true });
});

test('실행기는 살아 있는 감시기를 이어서 지켜보고, 끝나면 다시 켜며, 중지하면 함께 끝난다', { skip: !windows }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mo-launcher-test-')), release = join(dir, 'runner', 'mock'), log = join(dir, 'log.txt');
  mkdirSync(release, { recursive: true });
  writeFileSync(join(dir, 'worker.env'), 'X=1'); writeFileSync(log, '');
  writeFileSync(join(release, 'run-local-daemon.ps1'), readFileSync(join(here, 'run-local-daemon.ps1')));
  const { createServer } = await import('node:net');
  const port = await new Promise(done => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => done(port)); }); });
  writeFileSync(join(release, 'local-daemon.mjs'), `import { createServer } from 'node:net'; import { existsSync, appendFileSync } from 'node:fs';
const log = text => appendFileSync(${JSON.stringify(log)}, text + ' ' + process.pid + '\\n');
createServer().on('error', () => { log('DUPLICATE'); process.exit(1); }).listen(${port}, '127.0.0.1', () => log('READY'));
setInterval(() => { if (existsSync(${JSON.stringify(join(dir, 'local-daemon-stop'))})) process.exit(0); }, 100);`);
  const lines = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  const until = async (check, label) => { for (const end = Date.now() + 40_000; Date.now() < end;) { if (check()) return; await new Promise(done => setTimeout(done, 100)); } assert.fail(label); };
  const orphan = spawn(process.execPath, [join(release, 'local-daemon.mjs'), join(dir, 'worker.env')], { stdio: 'ignore', windowsHide: true });
  let launcher;
  try {
    await until(() => lines().length === 1, '감시기 시작');
    launcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(release, 'run-local-daemon.ps1'), '-Node', process.execPath, '-EnvFile', join(dir, 'worker.env'), '-Port', String(port)], { stdio: 'ignore', windowsHide: true });
    await new Promise(done => setTimeout(done, 6000));
    assert.deepEqual(lines(), [`READY ${orphan.pid}`]); // 중복 실행하지 않는다.
    assert.equal(launcher.exitCode, null);
    orphan.kill();
    await until(() => lines().length === 2, '감시기 재시작');
    assert.match(lines()[1], /^READY /);
  } finally {
    writeFileSync(join(dir, 'local-daemon-stop'), '');
    orphan.kill();
    if (launcher) await until(() => launcher.exitCode !== null, '실행기 종료').catch(error => { launcher.kill(); throw error; });
  }
  assert.equal(lines().some(line => line.startsWith('DUPLICATE')), false);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('설치 스크립트는 창 없는 콘솔과 5분 주기 확인으로 실행기를 등록하고 중지 스크립트는 실행기 종료까지 확인한다', () => {
  const install = readFileSync(join(here, 'install-local-daemon.ps1'), 'utf8'), stop = readFileSync(join(here, 'stop-local-daemon.ps1'), 'utf8');
  assert.match(install, /-Execute "\$env:SystemRoot\\System32\\conhost\.exe" -Argument "--headless/);
  assert.match(install, /-AtLogOn[\s\S]*-RepetitionInterval \(New-TimeSpan -Minutes 5\)/);
  assert.match(install, /-MultipleInstances IgnoreNew/);
  assert.match(stop, /run-local-daemon\.ps1[\s\S]*Wait-Process -Id \$launcher\.ProcessId -Timeout 15/);
});

// ── 12-29 이로움 비밀번호(선택 항목) ──────────────────────────────────────────
const FAKE_EROUM = 'FAKE-eroum-pw-선택-9Z';
const withEroum = { ...fake, EROUM_LOGIN_PASSWORD: FAKE_EROUM };
const allLeaks = text => [...leaks(text), ...(String(text).includes(FAKE_EROUM.slice(0, 12)) ? ['EROUM'] : [])];
// 호출 순서별로 응답을 바꿀 수 있는 가짜 DPAPI(쓰기 뒤 검증 실패를 흉내 낸다).
function countingDpapi(tamperUnprotectAt = null) {
  const base = fakeDpapi();
  let unprotects = 0;
  const dpapi = request => {
    const reply = base(request);
    if (request.op === 'unprotect' && ++unprotects === tamperUnprotectAt) {
      const payload = JSON.parse(Buffer.from(reply.data, 'base64').toString());
      payload.values.B2B_SUBMISSION_LEDGER_KEY = 'FAKE-ledger-changed-0000000000000000';
      return { ...reply, data: Buffer.from(JSON.stringify(payload)).toString('base64') };
    }
    return reply;
  };
  return dpapi;
}
const backups = dir => readdirSync(dir).filter(name => name.startsWith('secrets.dpapi.backup-'));

test('이로움 비밀번호는 선택 항목: 없어도 필수·제출 판정이 같고, 있으면 보관소에서만 읽고 평문·상위 환경 값은 무시한다', async () => {
  const { OPTIONAL_KEYS, eroumLoginMissing } = await import('./secret-vault.mjs');
  assert.deepEqual(OPTIONAL_KEYS, ['EROUM_LOGIN_PASSWORD']);
  assert.ok(SECRET_KEYS.includes('EROUM_LOGIN_PASSWORD'));
  assert.deepEqual(checkSecretValues(fake), checkSecretValues(withEroum));
  assert.deepEqual(checkSecretValues({ ...withEroum, EROUM_LOGIN_PASSWORD: 'a\nb' }).invalid, ['EROUM_LOGIN_PASSWORD']);
  const home = tempHome();
  const dpapi = fakeDpapi();
  writeFileSync(home.envFile, readFileSync(home.envFile, 'utf8') + 'ENABLE_EROUM_HTTP_PREPARE=true\r\nEROUM_LOGIN_PASSWORD="FAKE-plain-eroum"\r\n');
  // 보관소 없음(전환 전): 기존 평문 방식 그대로, ID가 없으면 키 이름만 알린다.
  let loaded = loadEnvironmentDetailed(home.envFile, { dpapi, baseEnv: {} });
  assert.equal(loaded.source, 'plaintext');
  assert.deepEqual(loaded.eroumMissing, ['EROUM_LOGIN_ID']);
  // 보관소에 이로움 값이 없으면 평문·상위 환경의 같은 키가 섞이지 않는다.
  writeSecretVault(home.vault, fake, { dpapi });
  loaded = loadEnvironmentDetailed(home.envFile, { dpapi, baseEnv: { EROUM_LOGIN_PASSWORD: 'FAKE-parent-eroum', EROUM_LOGIN_ID: 'mock-eroum-id' } });
  assert.equal(loaded.source, 'vault');
  assert.equal('EROUM_LOGIN_PASSWORD' in loaded.env, false);
  assert.ok(loaded.leftovers.includes('EROUM_LOGIN_PASSWORD'));
  assert.deepEqual(loaded.eroumMissing, ['EROUM_LOGIN_PASSWORD']);
  assert.deepEqual(loaded.absent, []);
  // 보관소 값이 있으면 그 값만 쓴다.
  writeSecretVault(home.vault, withEroum, { dpapi });
  loaded = loadEnvironmentDetailed(home.envFile, { dpapi, baseEnv: { EROUM_LOGIN_PASSWORD: 'FAKE-parent-eroum', EROUM_LOGIN_ID: 'mock-eroum-id' } });
  assert.equal(loaded.env.EROUM_LOGIN_PASSWORD, FAKE_EROUM);
  assert.deepEqual(loaded.eroumMissing, []);
  assert.deepEqual(eroumLoginMissing({ EROUM_LOGIN_ID: '', EROUM_LOGIN_PASSWORD: '' }), [], '꺼져 있으면 알리지 않는다');
  assert.deepEqual(eroumLoginMissing({ ENABLE_EROUM_HTTP_PREPARE: 'true' }), ['EROUM_LOGIN_ID', 'EROUM_LOGIN_PASSWORD']);
  rmSync(home.dir, { recursive: true, force: true });
});

test('한 값 교체: 암호화된 그대로 백업한 뒤 이로움 비밀번호만 추가·교체하고 원장 키 등 나머지는 그대로다', async () => {
  const { replaceVaultSecret } = await import('./secret-vault.mjs');
  const home = tempHome(false);
  const dpapi = fakeDpapi();
  writeSecretVault(home.vault, fake, { dpapi });
  const original = readFileSync(home.vault, 'utf8');
  let result = replaceVaultSecret(home.vault, 'EROUM_LOGIN_PASSWORD', FAKE_EROUM, { dpapi });
  assert.deepEqual([result.changed, result.replaced], [true, false]);
  assert.deepEqual(result.kept, Object.keys(fake).filter(key => SECRET_KEYS.includes(key)));
  assert.equal(readFileSync(result.backup, 'utf8'), original, '백업은 원본 파일 그대로');
  assert.equal(result.backup.startsWith(home.vault + '.backup-'), true);
  assert.deepEqual(readSecretVault(home.vault, { dpapi }), withEroum);
  assert.deepEqual(readdirSync(home.dir).filter(name => name.endsWith('.tmp')), []);
  // 교체: 같은 값이면 쓰지 않고, 다른 값이면 새 백업 뒤 그 값만 바뀐다.
  assert.equal(replaceVaultSecret(home.vault, 'EROUM_LOGIN_PASSWORD', FAKE_EROUM, { dpapi }).changed, false);
  assert.equal(backups(home.dir).length, 1);
  result = replaceVaultSecret(home.vault, 'EROUM_LOGIN_PASSWORD', 'FAKE-eroum-new-2', { dpapi });
  assert.equal(result.replaced, true);
  assert.deepEqual(readSecretVault(home.vault, { dpapi }), { ...fake, EROUM_LOGIN_PASSWORD: 'FAKE-eroum-new-2' });
  assert.equal(readSecretVault(result.backup, { dpapi }).EROUM_LOGIN_PASSWORD, FAKE_EROUM);
  // 다른 키·잘못된 값은 거부하고 보관소를 바꾸지 않는다.
  const before = readFileSync(home.vault, 'utf8');
  assert.throws(() => replaceVaultSecret(home.vault, 'B2B_SUBMISSION_LEDGER_KEY', 'x'.repeat(40), { dpapi }), /바꿀 수 없는 키/);
  assert.throws(() => replaceVaultSecret(home.vault, 'EROUM_LOGIN_PASSWORD', 'a\nb', { dpapi }), { code: 'VAULT_INVALID_VALUES' });
  assert.throws(() => replaceVaultSecret(home.vault, 'EROUM_LOGIN_PASSWORD', '', { dpapi }), { code: 'VAULT_INVALID_VALUES' });
  assert.throws(() => replaceVaultSecret(home.vault, 'EROUM_LOGIN_PASSWORD', 'FAKE-x', { dpapi: fakeDpapi({ sid: 'S-other', machine: 'mock-machine' }) }), { code: 'VAULT_OWNER_MISMATCH' });
  assert.equal(readFileSync(home.vault, 'utf8'), before);
  rmSync(home.dir, { recursive: true, force: true });
});

test('한 값 교체: 쓴 뒤 다시 읽은 원장 키가 다르면 백업으로 되돌리고 실패한다', async () => {
  const { replaceVaultSecret } = await import('./secret-vault.mjs');
  const home = tempHome(false);
  writeSecretVault(home.vault, fake, { dpapi: fakeDpapi() });
  const original = readFileSync(home.vault, 'utf8');
  // 풀기 순서: 원본 → 백업 확인 → 새 파일 바꿔 넣기 전 확인 → 바꿔 넣은 뒤 확인(4번째를 변조).
  assert.throws(() => replaceVaultSecret(home.vault, 'EROUM_LOGIN_PASSWORD', FAKE_EROUM, { dpapi: countingDpapi(4) }), /되돌렸습니다/);
  assert.equal(readFileSync(home.vault, 'utf8'), original);
  assert.deepEqual(readSecretVault(home.vault, { dpapi: fakeDpapi() }), fake);
  // 바꿔 넣기 전 확인(3번째)에서 다르면 보관소를 아예 바꾸지 않는다.
  assert.throws(() => replaceVaultSecret(home.vault, 'EROUM_LOGIN_PASSWORD', FAKE_EROUM, { dpapi: countingDpapi(3) }), /바꾸지 않았습니다/);
  assert.equal(readFileSync(home.vault, 'utf8'), original);
  rmSync(home.dir, { recursive: true, force: true });
});

test('이전 버전 감시기로 되돌려도 새 항목이 든 보관소·이전 파일을 그대로 읽는다(새 항목만 무시)', async () => {
  const previous = await import('./test_helpers/secret-vault-previous.mjs');
  assert.equal(previous.SECRET_KEYS.includes('EROUM_LOGIN_PASSWORD'), false, '고정본은 이로움 지원 전 코드');
  const home = tempHome(false);
  writeFileSync(home.envFile, readFileSync(home.envFile, 'utf8') + 'SECRET_STORE=dpapi\r\n');
  const dpapi = fakeDpapi();
  writeSecretVault(home.vault, withEroum, { dpapi });
  assert.deepEqual(previous.readSecretVault(home.vault, { dpapi }), fake);
  const loaded = previous.loadEnvironmentDetailed(home.envFile, { dpapi, baseEnv: {} });
  assert.equal(loaded.source, 'vault');
  for (const key of previous.SECRET_KEYS) assert.equal(loaded.env[key], fake[key]);
  assert.equal('EROUM_LOGIN_PASSWORD' in loaded.env, false);
  assert.deepEqual(loaded.absent, []);
  // 새 이전 파일(이로움 포함)도 이전 버전이 풀 수 있고, 이로움 값 없는 예전 파일은 새 버전이 푼다.
  const transfer = encryptTransfer(withEroum, '모의 암호 문구 길게 12');
  assert.deepEqual(previous.decryptTransfer(transfer, '모의 암호 문구 길게 12'), Object.fromEntries(previous.TRANSFER_KEYS.map(key => [key, fake[key]])));
  assert.equal(decryptTransfer(transfer, '모의 암호 문구 길게 12').EROUM_LOGIN_PASSWORD, FAKE_EROUM);
  assert.equal('EROUM_LOGIN_PASSWORD' in decryptTransfer(previous.encryptTransfer(fake, '모의 암호 문구 길게 12'), '모의 암호 문구 길게 12'), false);
  // 이전 버전이 만든 보관소(이로움 없음)도 새 버전이 그대로 연다.
  previous.writeSecretVault(home.vault, fake, { dpapi });
  assert.deepEqual(readSecretVault(home.vault, { dpapi }), fake);
  rmSync(home.dir, { recursive: true, force: true });
});

test('실제 Windows DPAPI: 이전 버전 코드가 이로움 항목이 든 보관소를 풀고 무시한다', { skip: !windows }, async () => {
  const previous = await import('./test_helpers/secret-vault-previous.mjs');
  const home = tempHome(false);
  writeSecretVault(home.vault, withEroum);
  assert.deepEqual(readSecretVault(home.vault), withEroum);
  assert.deepEqual(previous.readSecretVault(home.vault), fake);
  assert.deepEqual(allLeaks(readFileSync(home.vault, 'utf8')), []);
  rmSync(home.dir, { recursive: true, force: true });
});

function stdinOf(text, isTTY = false) {
  return Object.assign((async function* () { yield Buffer.from(text, 'utf8'); })(), { isTTY });
}

test('CLI set-eroum-password(가짜 DPAPI): 숨김 두 번·표준입력 명시만, 값은 출력에 없고 원장 키는 그대로다', async () => {
  const { readStdinSecret } = await import('./secret-vault-cli.mjs');
  const home = tempHome(true);
  const dpapi = fakeDpapi();
  // 보관소가 없으면 평문으로 두지 않고 거부한다.
  let run = io([FAKE_EROUM, FAKE_EROUM]);
  assert.equal(await runCli(['set-eroum-password', '--env-file', home.envFile], { ...run.io, dpapi }), 1);
  assert.match(run.all(), /보관소가 없습니다/);
  run = io();
  assert.equal(await runCli(['import', '--env-file', home.envFile], { ...run.io, dpapi }), 0);
  const ledgerBefore = readSecretVault(home.vault, { dpapi }).B2B_SUBMISSION_LEDGER_KEY;
  // 두 번 입력이 다르면 바꾸지 않는다.
  const original = readFileSync(home.vault, 'utf8');
  run = io([FAKE_EROUM, 'FAKE-other']);
  assert.equal(await runCli(['set-eroum-password', '--env-file', home.envFile], { ...run.io, dpapi }), 1);
  assert.equal(readFileSync(home.vault, 'utf8'), original);
  assert.deepEqual(backups(home.dir), []);
  run = io([FAKE_EROUM, FAKE_EROUM]);
  assert.equal(await runCli(['set-eroum-password', '--env-file', home.envFile], { ...run.io, dpapi }), 0);
  assert.match(run.all(), /EROUM_LOGIN_PASSWORD를 추가했습니다/);
  assert.match(run.all(), /원장 키\(B2B_SUBMISSION_LEDGER_KEY\)는 바뀌지 않았습니다/);
  assert.match(run.all(), /EROUM_LOGIN_ID가 없습니다/);
  assert.deepEqual(allLeaks(run.all()), []);
  assert.equal(backups(home.dir).length, 1);
  const after = readSecretVault(home.vault, { dpapi });
  assert.deepEqual(after, withEroum);
  assert.equal(after.B2B_SUBMISSION_LEDGER_KEY, ledgerBefore);
  // 표준입력: --stdin을 명시했을 때만, 끝 줄바꿈 한 번만 뗀다. 콘솔(TTY)·여러 줄·빈 값은 거부한다.
  run = io();
  assert.equal(await runCli(['set-eroum-password', '--env-file', home.envFile, '--stdin'], { ...run.io, dpapi, stdin: stdinOf('FAKE-eroum-stdin-3\r\n') }), 0);
  assert.match(run.all(), /교체했습니다/);
  assert.equal(readSecretVault(home.vault, { dpapi }).EROUM_LOGIN_PASSWORD, 'FAKE-eroum-stdin-3');
  assert.equal(run.all().includes('FAKE-eroum-stdin'), false);
  await assert.rejects(readStdinSecret(stdinOf('x', true)), /파이프나 리디렉션/);
  await assert.rejects(readStdinSecret(stdinOf('a\nb\n')), /줄바꿈/);
  await assert.rejects(readStdinSecret(stdinOf('\n')), /비었습니다/);
  await assert.rejects(readStdinSecret(stdinOf('x'.repeat(5000))), /너무 깁니다/);
  // 값 형태의 인수는 받지 않는다(명령줄에 비밀번호를 쓰지 않게).
  run = io();
  assert.equal(await runCli(['set-eroum-password', '--env-file', home.envFile, FAKE_EROUM], { ...run.io, dpapi }), 2);
  assert.deepEqual(allLeaks(run.all()), []);
  rmSync(home.dir, { recursive: true, force: true });
});

test('CLI verify·remove-plaintext·이전 파일(가짜 DPAPI): 이로움 로그인 누락은 키 이름만, 평문 이로움 줄은 보관소와 같을 때만 지운다', async () => {
  const home = tempHome(true);
  const dpapi = fakeDpapi();
  let run = io();
  assert.equal(await runCli(['import', '--env-file', home.envFile], { ...run.io, dpapi }), 0);
  const base = readFileSync(home.envFile, 'utf8');
  // 이로움 준비를 켰는데 ID·비밀번호가 없으면 설치를 막지 않고 키 이름만 알린다.
  writeFileSync(home.envFile, base + 'ENABLE_EROUM_HTTP_PREPARE=true\r\n');
  run = io();
  assert.equal(await runCli(['verify', '--env-file', home.envFile], { ...run.io, dpapi }), 0);
  assert.match(run.all(), /로그인 값이 없습니다: EROUM_LOGIN_ID, EROUM_LOGIN_PASSWORD/);
  // 평문 줄에만 있는 비밀번호는 보관소가 있으면 무시되므로 여전히 없음으로 본다. 지우기는 거부한다.
  writeFileSync(home.envFile, base + 'ENABLE_EROUM_HTTP_PREPARE=true\r\nEROUM_LOGIN_ID=mock-eroum\r\nEROUM_LOGIN_PASSWORD="' + FAKE_EROUM + '"\r\n');
  run = io();
  assert.equal(await runCli(['verify', '--env-file', home.envFile], { ...run.io, dpapi }), 0);
  assert.match(run.all(), /로그인 값이 없습니다: EROUM_LOGIN_PASSWORD/);
  run = io();
  assert.equal(await runCli(['remove-plaintext', '--env-file', home.envFile, '--confirm'], { ...run.io, dpapi }), 1);
  assert.match(run.all(), /EROUM_LOGIN_PASSWORD는 set-eroum-password로/);
  assert.deepEqual(allLeaks(run.all()), []);
  // 보관소에 같은 값을 넣으면 평문 줄을 지울 수 있다.
  run = io([FAKE_EROUM, FAKE_EROUM]);
  assert.equal(await runCli(['set-eroum-password', '--env-file', home.envFile], { ...run.io, dpapi }), 0);
  assert.match(run.all(), /평문 줄이 있습니다/);
  run = io();
  assert.equal(await runCli(['verify', '--env-file', home.envFile], { ...run.io, dpapi }), 0);
  assert.match(run.all(), /이로움 준비: 켜짐, 로그인 값 있음/);
  assert.match(run.all(), /EROUM_LOGIN_PASSWORD/);
  run = io();
  assert.equal(await runCli(['remove-plaintext', '--env-file', home.envFile, '--confirm'], { ...run.io, dpapi }), 0);
  const after = readFileSync(home.envFile, 'utf8');
  assert.match(after, /^EROUM_LOGIN_ID=mock-eroum$/m);
  assert.equal(/EROUM_LOGIN_PASSWORD/.test(after), false);
  assert.deepEqual(allLeaks(after), []);
  // 이전 파일에 이로움 비밀번호가 같이 담기고 새 PC 등록에서 그대로 들어간다.
  const transfer = join(home.dir, 'move.motransfer');
  run = io(['모의 이전 암호 문구 1234', '모의 이전 암호 문구 1234']);
  assert.equal(await runCli(['export-transfer', '--env-file', home.envFile, '--out', transfer], { ...run.io, dpapi }), 0);
  assert.match(run.all(), /EROUM_LOGIN_PASSWORD/);
  assert.deepEqual(allLeaks(readFileSync(transfer, 'utf8')), []);
  const newPc = tempHome(false);
  const saFile = join(newPc.dir, 'new-key.json');
  writeFileSync(saFile, fakeServiceAccount);
  run = io(['모의 이전 암호 문구 1234', 'FAKE-new-token-123', 'FAKE-new-token-123']);
  assert.equal(await runCli(['register', '--env-file', newPc.envFile, '--transfer-file', transfer, '--service-account-file', saFile], { ...run.io, dpapi }), 0);
  assert.equal(readSecretVault(newPc.vault, { dpapi }).EROUM_LOGIN_PASSWORD, FAKE_EROUM);
  // 이로움 값 없이 등록하면 선택 항목 안내만 한다.
  const plain = tempHome(false);
  run = io(['pw-only-1', 'pw-only-1']);
  assert.equal(await runCli(['register', '--env-file', plain.envFile, '--without-submission-keys', '--service-account-file', saFile], { ...run.io, dpapi }), 0);
  assert.match(run.all(), /이로움 비밀번호 없음\(선택\)/);
  for (const dir of [home.dir, newPc.dir, plain.dir]) rmSync(dir, { recursive: true, force: true });
});

test('실제 Windows CLI: set-eroum-password가 실제 DPAPI 보관소에 한 값만 추가하고 백업 권한을 제한한다', { skip: !windows }, async () => {
  const home = tempHome(true);
  let run = io();
  assert.equal(await runCli(['import', '--env-file', home.envFile], run.io), 0);
  run = io([FAKE_EROUM, FAKE_EROUM]);
  assert.equal(await runCli(['set-eroum-password', '--env-file', home.envFile], run.io), 0);
  assert.deepEqual(allLeaks(run.all()), []);
  assert.deepEqual(readSecretVault(home.vault), withEroum);
  const [backup] = backups(home.dir);
  assert.deepEqual(readSecretVault(join(home.dir, backup)), fake);
  assert.deepEqual(allLeaks(readFileSync(join(home.dir, backup), 'utf8') + readFileSync(home.vault, 'utf8')), []);
  const acl = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$a = Get-Acl -LiteralPath $env:MO_PATH; "protected=" + $a.AreAccessRulesProtected; ($a.Access | Measure-Object).Count'],
  { env: { ...process.env, MO_PATH: join(home.dir, backup) }, encoding: 'utf8' }).stdout.trim().split(/\r?\n/);
  assert.deepEqual(acl, ['protected=True', '2']);
  const loaded = loadEnvironmentDetailed(home.envFile, { baseEnv: {} });
  assert.equal(loaded.env.EROUM_LOGIN_PASSWORD, FAKE_EROUM);
  rmSync(home.dir, { recursive: true, force: true });
});

test('감시기는 이로움 준비가 켜졌는데 로그인 값이 없으면 키 이름만 기록한다', () => {
  const daemon = readFileSync(join(here, 'local-daemon.mjs'), 'utf8');
  assert.match(daemon, /if \(eroumMissing\.length\) log\('', 'EROUM_LOGIN_SETTINGS_ABSENT', 0, \{ keys: eroumMissing \}\);/);
});
