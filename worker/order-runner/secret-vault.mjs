// 회사 PC 감시기의 비밀값 보관소. Windows DPAPI(CurrentUser)로 암호화한 파일 하나에 값을 모은다.
// 같은 PC의 같은 Windows 계정에서만 풀린다. 값은 화면·로그·명령줄 인수로 내보내지 않는다.
// 자격 증명 관리자는 항목당 2560바이트 제한이라 서비스 계정 JSON(약 2.4KB, UTF-16 저장 시 초과)이 들어가지 않아 쓰지 않는다.
import { readFileSync, writeFileSync, renameSync, rmSync, lstatSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { randomUUID, randomBytes, scryptSync, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto';

export const defaultEnvFile = join(process.env.USERPROFILE || homedir(), '.membership-order', 'worker.env');
// EROUM_LOGIN_PASSWORD는 선택 항목이다(12-29). 없어도 보관소·감시기·보필은 그대로 동작하고, 이로움 준비만 로그인 값 없음으로 멈춘다.
// 이전 버전 감시기는 SECRET_KEYS에 없는 항목을 읽을 때 무시하므로(presentKeys) 새 항목이 든 보관소도 그대로 열린다.
export const SECRET_KEYS = Object.freeze(['BOFEEL_LOGIN_PASSWORD', 'FINAL_SUBMISSION_APPROVAL_KEY', 'B2B_SUBMISSION_LEDGER_KEY', 'GITHUB_TOKEN', 'FIREBASE_SERVICE_ACCOUNT_JSON', 'EROUM_LOGIN_PASSWORD']);
export const OPTIONAL_KEYS = Object.freeze(['EROUM_LOGIN_PASSWORD']);
// 기존 값을 그대로 두고 한 값만 추가·교체할 수 있는 키(set-eroum-password).
export const REPLACEABLE_KEYS = Object.freeze(['EROUM_LOGIN_PASSWORD']);
// 이로움 준비(ENABLE_EROUM_HTTP_PREPARE=true)에 필요한 로그인 값. ID는 비밀이 아니라 worker.env에 둔다.
export const EROUM_LOGIN_KEYS = Object.freeze(['EROUM_LOGIN_ID', 'EROUM_LOGIN_PASSWORD']);
// 새 PC로 옮길 때 같은 값이어야 하는 것만 이전 파일에 담는다. 서비스 계정 키·GitHub 토큰은 새로 발급한다.
// 이로움 비밀번호는 있으면 함께 옮긴다(선택).
// 감시기 시작에 꼭 필요한 값. 나머지(제출용)는 준비 전용 PC에서 없을 수 있고, 없으면 기존처럼 워커가 제출을 HOLD한다.
export const REQUIRED_KEYS = Object.freeze(['BOFEEL_LOGIN_PASSWORD', 'FIREBASE_SERVICE_ACCOUNT_JSON']);
export const SUBMISSION_KEYS = Object.freeze(['FINAL_SUBMISSION_APPROVAL_KEY', 'B2B_SUBMISSION_LEDGER_KEY', 'GITHUB_TOKEN']);
export const TRANSFER_KEYS = Object.freeze(['BOFEEL_LOGIN_PASSWORD', 'FINAL_SUBMISSION_APPROVAL_KEY', 'B2B_SUBMISSION_LEDGER_KEY', 'EROUM_LOGIN_PASSWORD']);
export const VAULT_FILE_NAME = 'secrets.dpapi';
const VAULT_HEADER = 'MEMBERSHIP-ORDER-SECRET-VAULT/1';
const PAYLOAD_FORMAT = 'membership-order-secrets';
// 결정적인 보관소 오류(손상·다른 계정·값 누락)는 재시작해도 같으므로 실행기가 반복하지 않게 이 종료 코드를 쓴다.
export const VAULT_STOP_EXIT_CODE = 78;

const MESSAGES = {
  VAULT_MISSING: 'worker.env에 SECRET_STORE=dpapi가 있는데 보관소 파일이 없습니다. 평문으로 넘어가지 않습니다.',
  VAULT_UNREADABLE: '보관소 파일을 읽을 수 없습니다(권한 또는 잠금).',
  VAULT_CORRUPT: '보관소 파일 형식이 손상됐습니다.',
  VAULT_DECRYPT_FAILED: '보관소를 풀 수 없습니다. 다른 PC나 다른 Windows 계정에서 만든 파일이거나 손상됐습니다. 복사로는 옮길 수 없으니 이 PC에서 register로 새로 등록하세요.',
  VAULT_OWNER_MISMATCH: '보관소가 다른 PC 또는 다른 Windows 계정 소유입니다. 이 PC에서 register로 새로 등록하세요.',
  VAULT_MISSING_VALUES: '보관소에 필요한 값이 없습니다.',
  VAULT_INVALID_VALUES: '보관소 값 형식이 올바르지 않습니다.',
  DPAPI_UNAVAILABLE: 'Windows DPAPI를 호출하지 못했습니다(Windows PowerShell 필요).',
  DPAPI_ERROR: 'Windows DPAPI 처리 중 오류가 났습니다.',
  ACL_FAILED: '보관 파일 접근 권한을 제한하지 못했습니다.',
};
const DETERMINISTIC = new Set(['VAULT_MISSING', 'VAULT_CORRUPT', 'VAULT_DECRYPT_FAILED', 'VAULT_OWNER_MISMATCH', 'VAULT_MISSING_VALUES', 'VAULT_INVALID_VALUES']);

export class SecretVaultError extends Error {
  constructor(code, keys = []) {
    super(MESSAGES[code] || '보관소 오류');
    this.name = 'SecretVaultError';
    this.code = code;
    this.keys = keys; // 키 이름만 담는다. 값은 절대 담지 않는다.
    if (DETERMINISTIC.has(code)) this.exitCode = VAULT_STOP_EXIT_CODE;
  }
}

// 사용자에게 그대로 보여도 되는 오류(값을 담지 않음).
export class SafeError extends Error {}

export const vaultPathFor = envFile => join(dirname(resolve(envFile)), VAULT_FILE_NAME);

// 환경 파일 해석. 기존 감시기와 같은 규칙(KEY=VALUE, 앞뒤 따옴표 한 쌍 제거, # 주석).
export function parseEnvText(text) {
  const values = {};
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  lines.forEach((line, index) => {
    if (!line.trim() || line.trim().startsWith('#')) return;
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) throw new SafeError(`환경 파일 형식 오류(${index + 1}행)`);
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    values[match[1]] = value;
  });
  return values;
}

// PowerShell 5.1의 ProtectedData로 DPAPI를 호출한다. 요청·응답은 표준 입출력 파이프로만 오가고 명령줄에는 값이 없다.
const DPAPI_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Out-Result($value) { [Console]::Out.Write(($value | ConvertTo-Json -Compress)) }
try {
  # 요청은 Base64(UTF-8 JSON)라 콘솔 코드페이지와 무관하다(한글 경로 보존).
  $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())) | ConvertFrom-Json
  Add-Type -AssemblyName System.Security
  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $machine = [string](Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Cryptography' -Name MachineGuid).MachineGuid
  $entropy = [Text.Encoding]::UTF8.GetBytes('membership-order/secret-vault/v1')
  $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  if ($request.op -eq 'identity') { Out-Result @{ ok = $true; sid = $sid; machine = $machine }; exit 0 }
  if ($request.op -eq 'protect') {
    $out = [System.Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String($request.data), $entropy, $scope)
    Out-Result @{ ok = $true; data = [Convert]::ToBase64String($out); sid = $sid; machine = $machine }; exit 0
  }
  if ($request.op -eq 'unprotect') {
    try { $bytes = [Convert]::FromBase64String($request.data) } catch { Out-Result @{ ok = $false; code = 'VAULT_CORRUPT' }; exit 0 }
    try { $out = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, $scope) } catch { Out-Result @{ ok = $false; code = 'VAULT_DECRYPT_FAILED' }; exit 0 }
    Out-Result @{ ok = $true; data = [Convert]::ToBase64String($out); sid = $sid; machine = $machine }; exit 0
  }
  if ($request.op -eq 'restrict') {
    # 상속 권한을 끊고 현재 사용자와 SYSTEM만 남긴다.
    & "$env:SystemRoot\System32\icacls.exe" $request.path /inheritance:r /grant:r "*$($sid):(F)" '*S-1-5-18:(F)' | Out-Null
    if ($LASTEXITCODE -ne 0) { Out-Result @{ ok = $false; code = 'ACL_FAILED' }; exit 0 }
    Out-Result @{ ok = $true; sid = $sid }; exit 0
  }
  Out-Result @{ ok = $false; code = 'DPAPI_ERROR' }
} catch { Out-Result @{ ok = $false; code = 'DPAPI_ERROR' } }
`;
const ENCODED_SCRIPT = Buffer.from(DPAPI_SCRIPT, 'utf16le').toString('base64');

export function runDpapi(request, { spawn = spawnSync } = {}) {
  if (process.platform !== 'win32') throw new SecretVaultError('DPAPI_UNAVAILABLE');
  const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED_SCRIPT], {
    input: Buffer.from(JSON.stringify(request), 'utf8').toString('base64'), encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 60_000,
  });
  // 표준오류는 버린다(예외 문구에 경로 외 정보가 섞일 수 있음).
  if (result.error || result.status !== 0) throw new SecretVaultError('DPAPI_UNAVAILABLE');
  let reply;
  try { reply = JSON.parse(String(result.stdout).trim()); } catch { throw new SecretVaultError('DPAPI_ERROR'); }
  if (!reply?.ok) throw new SecretVaultError(MESSAGES[reply?.code] ? reply.code : 'DPAPI_ERROR');
  return reply;
}

const isFilled = value => typeof value === 'string' && value.length > 0;

// 이로움 준비가 켜졌는데 없는 로그인 값의 키 이름(값은 담지 않는다). 꺼져 있으면 빈 목록이다.
export function eroumLoginMissing(env) {
  return env?.ENABLE_EROUM_HTTP_PREPARE === 'true' ? EROUM_LOGIN_KEYS.filter(key => !isFilled(env[key])) : [];
}
function parseServiceAccount(text) {
  try {
    const account = JSON.parse(text);
    return account?.type === 'service_account' && isFilled(account.private_key) && isFilled(account.client_email) && isFilled(account.project_id);
  } catch { return false; }
}

// 키 이름별 문제 목록. strict는 새로 입력한 값에만 적용하는 길이 규칙이다(기존 값은 경고로만 본다).
export function checkSecretValues(values, { strict = false } = {}) {
  const missing = REQUIRED_KEYS.filter(key => !isFilled(values?.[key]));
  const absent = SUBMISSION_KEYS.filter(key => !isFilled(values?.[key]));
  const invalid = [];
  if (isFilled(values?.FIREBASE_SERVICE_ACCOUNT_JSON) && !parseServiceAccount(values.FIREBASE_SERVICE_ACCOUNT_JSON)) invalid.push('FIREBASE_SERVICE_ACCOUNT_JSON');
  for (const key of SECRET_KEYS) if (key !== 'FIREBASE_SERVICE_ACCOUNT_JSON' && isFilled(values?.[key]) && /[\r\n]/.test(values[key])) invalid.push(key);
  const weak = [];
  if (isFilled(values?.FINAL_SUBMISSION_APPROVAL_KEY) && values.FINAL_SUBMISSION_APPROVAL_KEY.length < 12) weak.push('FINAL_SUBMISSION_APPROVAL_KEY');
  if (isFilled(values?.B2B_SUBMISSION_LEDGER_KEY) && values.B2B_SUBMISSION_LEDGER_KEY.length < 32) weak.push('B2B_SUBMISSION_LEDGER_KEY');
  if (strict) invalid.push(...weak);
  return { missing, absent, invalid: [...new Set(invalid)], weak };
}

function sameSecret(a, b) {
  const left = Buffer.from(String(a), 'utf8'), right = Buffer.from(String(b), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}
export const presentKeys = values => SECRET_KEYS.filter(key => isFilled(values?.[key]));
// 있는 값의 종류와 내용이 모두 같아야 같다고 본다.
export const sameSecrets = (a, b, keys = null) => keys === null
  ? presentKeys(a).join() === presentKeys(b).join() && presentKeys(a).every(key => sameSecret(a[key], b[key]))
  : keys.every(key => isFilled(a?.[key]) && isFilled(b?.[key]) && sameSecret(a[key], b[key]));

export function decodeVaultText(text, identity, decrypt) {
  const lines = String(text).trim().split(/\r?\n/);
  if (lines.length !== 2 || lines[0] !== VAULT_HEADER || !/^[A-Za-z0-9+/=]+$/.test(lines[1])) throw new SecretVaultError('VAULT_CORRUPT');
  const reply = decrypt(lines[1]);
  let payload;
  try { payload = JSON.parse(Buffer.from(reply.data, 'base64').toString('utf8')); } catch { throw new SecretVaultError('VAULT_CORRUPT'); }
  if (payload?.format !== PAYLOAD_FORMAT || payload.version !== 1 || typeof payload.values !== 'object' || !payload.values) throw new SecretVaultError('VAULT_CORRUPT');
  const owner = identity || reply;
  if (payload.owner?.sid !== owner.sid || payload.owner?.machine !== owner.machine) throw new SecretVaultError('VAULT_OWNER_MISMATCH');
  const { missing, invalid } = checkSecretValues(payload.values);
  if (missing.length) throw new SecretVaultError('VAULT_MISSING_VALUES', missing);
  if (invalid.length) throw new SecretVaultError('VAULT_INVALID_VALUES', invalid);
  return Object.fromEntries(presentKeys(payload.values).map(key => [key, payload.values[key]]));
}

export function readSecretVault(path, { dpapi = runDpapi } = {}) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { throw new SecretVaultError('VAULT_UNREADABLE'); }
  return decodeVaultText(text, null, data => dpapi({ op: 'unprotect', data }));
}

// 같은 폴더에 빈 임시 파일을 만들고 권한부터 제한한 뒤 내용을 쓰고 바꿔 넣는다.
export function writeRestrictedFile(path, text, { dpapi = runDpapi, verify } = {}) {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, '', { flag: 'wx' });
  try {
    dpapi({ op: 'restrict', path: temp });
    writeFileSync(temp, text, { flag: 'r+' });
    if (verify) verify(temp);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

// 값을 암호화해 쓰고, 바꿔 넣기 전에 임시 파일을 다시 풀어 원본과 같은지 확인한다.
export function writeSecretVault(path, values, { dpapi = runDpapi } = {}) {
  const { missing, invalid } = checkSecretValues(values);
  if (missing.length) throw new SecretVaultError('VAULT_MISSING_VALUES', missing);
  if (invalid.length) throw new SecretVaultError('VAULT_INVALID_VALUES', invalid);
  const identity = dpapi({ op: 'identity' });
  const payload = { format: PAYLOAD_FORMAT, version: 1, createdAt: new Date().toISOString(), owner: { sid: identity.sid, machine: identity.machine },
    values: Object.fromEntries(presentKeys(values).map(key => [key, values[key]])) };
  const blob = dpapi({ op: 'protect', data: Buffer.from(JSON.stringify(payload), 'utf8').toString('base64') }).data;
  writeRestrictedFile(path, `${VAULT_HEADER}\n${blob}\n`, { dpapi, verify(temp) {
    const decoded = readSecretVault(temp, { dpapi });
    if (!sameSecrets(decoded, values)) throw new SafeError('다시 읽은 값이 원본과 다릅니다. 보관소를 바꾸지 않았습니다.');
  } });
  return { keys: presentKeys(values) };
}

// 기존 평문(worker.env와 서비스 계정 파일)에서 비밀값을 모은다.
// inline은 worker.env에 직접 적힌 비밀값 줄(서비스 계정 JSON 포함), fileServiceAccount는 파일 내용이다.
// 기존 감시기처럼 서비스 계정은 파일이 있으면 파일이 우선이다.
export function readPlaintextSecrets(envFile) {
  const config = parseEnvText(readFileSync(envFile, 'utf8'));
  const inline = Object.fromEntries(SECRET_KEYS.filter(key => config[key] !== undefined).map(key => [key, config[key]]));
  let serviceAccountFile = null, fileServiceAccount;
  if (config.FIREBASE_SERVICE_ACCOUNT_FILE) {
    serviceAccountFile = resolve(dirname(resolve(envFile)), config.FIREBASE_SERVICE_ACCOUNT_FILE);
    if (existsSync(serviceAccountFile)) fileServiceAccount = readFileSync(serviceAccountFile, 'utf8');
  }
  const values = Object.fromEntries(Object.entries(inline).filter(([, value]) => isFilled(value)));
  if (fileServiceAccount !== undefined) values.FIREBASE_SERVICE_ACCOUNT_JSON = fileServiceAccount;
  return { config, values, inline, serviceAccountFile, fileServiceAccount };
}

function vaultState(path) {
  try { lstatSync(path); return true; } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw new SecretVaultError('VAULT_UNREADABLE');
  }
}

// HTTP 준비용 Python. worker.env의 B2B_HTTP_PYTHON이 우선이고, 없으면 이 사용자 폴더의 Codex 런타임, 그다음 PATH의 python.
export function resolvePythonPath(env, { home = process.env.USERPROFILE || homedir(), exists = existsSync } = {}) {
  if (isFilled(env?.B2B_HTTP_PYTHON)) return env.B2B_HTTP_PYTHON;
  const codex = join(home, '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'python', 'python.exe');
  return exists(codex) ? codex : (process.platform === 'win32' ? 'python' : 'python3');
}

// 감시기 환경. 보관소가 있으면 보관소만 믿는다(풀리지 않으면 예외, 평문으로 넘어가지 않음).
// 보관소가 없고 SECRET_STORE=dpapi도 아닐 때만 기존 평문 방식을 쓴다.
export function loadEnvironmentDetailed(file = defaultEnvFile, { dpapi = runDpapi, baseEnv = process.env } = {}) {
  const config = parseEnvText(readFileSync(file, 'utf8'));
  const env = { ...baseEnv, ...config };
  const vaultFile = vaultPathFor(file);
  let source, leftovers = [], absent = [];
  if (vaultState(vaultFile)) {
    const secrets = readSecretVault(vaultFile, { dpapi });
    // 평문·상위 환경의 같은 키를 먼저 지워 보관소에 없는 값이 섞여 들어오지 않게 한다.
    for (const key of SECRET_KEYS) delete env[key];
    Object.assign(env, secrets);
    absent = checkSecretValues(secrets).absent;
    leftovers = [...SECRET_KEYS.filter(key => key in config), ...(config.FIREBASE_SERVICE_ACCOUNT_FILE ? ['FIREBASE_SERVICE_ACCOUNT_FILE'] : [])];
    source = 'vault';
  } else {
    if (String(config.SECRET_STORE || '').trim().toLowerCase() === 'dpapi') throw new SecretVaultError('VAULT_MISSING');
    env.FIREBASE_SERVICE_ACCOUNT_JSON = readFileSync(resolve(dirname(resolve(file)), env.FIREBASE_SERVICE_ACCOUNT_FILE), 'utf8');
    source = 'plaintext';
  }
  env.B2B_HTTP_PYTHON = resolvePythonPath(config);
  return { env, source, leftovers, absent, vaultFile, eroumMissing: eroumLoginMissing(env) };
}

// 백업 파일 이름: 같은 폴더의 `secrets.dpapi.backup-<UTC 시각>-<임의값>`. 감시기는 정확한 이름(secrets.dpapi)만 읽는다.
export function backupPathFor(path, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${path}.backup-${stamp}-${randomBytes(4).toString('hex')}`;
}

// 보관소의 다른 값은 그대로 두고 허용된 키 하나만 추가·교체한다.
// 1) 기존 보관소를 풀어 읽고 2) 원본 파일을 암호화된 그대로 같은 폴더에 백업(권한 제한, 다시 읽어 확인)하고
// 3) 새 보관소를 쓰고(바꿔 넣기 전 다시 풀어 확인) 4) 다시 읽어 나머지 값이 전부 이전과 같은지 확인한다. 다르면 백업으로 되돌린다.
export function replaceVaultSecret(path, key, value, { dpapi = runDpapi, now = new Date() } = {}) {
  if (!REPLACEABLE_KEYS.includes(key)) throw new SafeError('이 명령으로 바꿀 수 없는 키입니다.');
  if (!isFilled(value) || /[\r\n\0]/.test(value)) throw new SecretVaultError('VAULT_INVALID_VALUES', [key]);
  let original;
  try { original = readFileSync(path, 'utf8'); } catch { throw new SecretVaultError('VAULT_UNREADABLE'); }
  const before = decodeVaultText(original, null, data => dpapi({ op: 'unprotect', data }));
  const kept = presentKeys(before).filter(name => name !== key);
  if (isFilled(before[key]) && sameSecret(before[key], value)) return { changed: false, replaced: false, backup: null, kept };
  const backup = backupPathFor(path, now);
  if (existsSync(backup)) throw new SafeError('백업 파일 이름이 이미 있습니다. 다시 실행하세요.');
  writeRestrictedFile(backup, original, { dpapi, verify(temp) {
    if (readFileSync(temp, 'utf8') !== original || !sameSecrets(readSecretVault(temp, { dpapi }), before)) {
      throw new SafeError('백업 파일 검증에 실패해 보관소를 바꾸지 않았습니다.');
    }
  } });
  const next = { ...before, [key]: value };
  writeSecretVault(path, next, { dpapi });
  let after = null;
  try { after = readSecretVault(path, { dpapi }); } catch { /* 아래에서 되돌린다 */ }
  const same = after && presentKeys(after).join() === presentKeys(next).join() && sameSecrets(after, next, [key]) &&
    kept.every(name => sameSecrets(after, before, [name]));
  if (!same) {
    writeRestrictedFile(path, original, { dpapi });
    throw new SafeError('다시 읽은 보관소의 다른 값이 이전과 달라 백업으로 되돌렸습니다.');
  }
  return { changed: true, replaced: isFilled(before[key]), backup, kept };
}

// 새 PC 이전용 파일. 암호 문구에서 scrypt로 키를 만들고 AES-256-GCM으로 암호화한다(외부 패키지 없음).
const TRANSFER_FORMAT = 'membership-order-transfer';
const SCRYPT = { N: 2 ** 15, r: 8, p: 1 };
const scryptKey = (passphrase, salt, params) => scryptSync(String(passphrase).normalize('NFC'), salt, 32, { ...params, maxmem: 256 * params.N * params.r });
export const MIN_PASSPHRASE_LENGTH = 12;

export function encryptTransfer(values, passphrase) {
  if (String(passphrase).length < MIN_PASSPHRASE_LENGTH) throw new SafeError(`암호 문구는 ${MIN_PASSPHRASE_LENGTH}자 이상이어야 합니다.`);
  if (!isFilled(values?.BOFEEL_LOGIN_PASSWORD)) throw new SecretVaultError('VAULT_MISSING_VALUES', ['BOFEEL_LOGIN_PASSWORD']);
  const keys = TRANSFER_KEYS.filter(key => isFilled(values[key]));
  const salt = randomBytes(16), iv = randomBytes(12);
  const header = JSON.stringify({ format: TRANSFER_FORMAT, version: 1, kdf: { name: 'scrypt', ...SCRYPT, salt: salt.toString('base64') }, cipher: 'aes-256-gcm', iv: iv.toString('base64'), keys });
  const cipher = createCipheriv('aes-256-gcm', scryptKey(passphrase, salt, SCRYPT), iv);
  cipher.setAAD(Buffer.from(header, 'utf8'));
  const data = Buffer.concat([cipher.update(JSON.stringify(Object.fromEntries(keys.map(key => [key, values[key]]))), 'utf8'), cipher.final()]);
  return JSON.stringify({ header, data: data.toString('base64'), tag: cipher.getAuthTag().toString('base64') }) + '\n';
}

export function decryptTransfer(text, passphrase) {
  let outer, header;
  try { outer = JSON.parse(text); header = JSON.parse(outer.header); } catch { throw new SafeError('이전 파일 형식이 올바르지 않습니다.'); }
  const { kdf } = header || {};
  if (header?.format !== TRANSFER_FORMAT || header.version !== 1 || header.cipher !== 'aes-256-gcm' || kdf?.name !== 'scrypt' ||
      ![2 ** 14, 2 ** 15, 2 ** 16, 2 ** 17].includes(kdf.N) || kdf.r !== 8 || kdf.p !== 1) throw new SafeError('이전 파일 형식이 올바르지 않습니다.');
  try {
    const decipher = createDecipheriv('aes-256-gcm', scryptKey(passphrase, Buffer.from(kdf.salt, 'base64'), kdf), Buffer.from(header.iv, 'base64'));
    decipher.setAAD(Buffer.from(outer.header, 'utf8'));
    decipher.setAuthTag(Buffer.from(outer.tag, 'base64'));
    const values = JSON.parse(Buffer.concat([decipher.update(Buffer.from(outer.data, 'base64')), decipher.final()]).toString('utf8'));
    const keys = TRANSFER_KEYS.filter(key => isFilled(values?.[key]));
    if (!keys.includes('BOFEEL_LOGIN_PASSWORD')) throw new Error('missing');
    return Object.fromEntries(keys.map(key => [key, values[key]]));
  } catch { throw new SafeError('이전 파일을 풀 수 없습니다. 암호 문구가 틀렸거나 파일이 손상됐습니다.'); }
}
