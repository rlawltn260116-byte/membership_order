// 비밀값 보관소 관리 명령. 값은 화면·로그·명령줄 인수에 나오지 않는다(입력은 숨김 프롬프트, 파일은 경로만 받음).
// 사용법: node secret-vault-cli.mjs <import|verify|remove-plaintext|register|export-transfer|set-eroum-password> [옵션]
import { readFileSync, writeFileSync, renameSync, rmSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import {
  defaultEnvFile, SECRET_KEYS, SUBMISSION_KEYS, TRANSFER_KEYS, presentKeys, MIN_PASSPHRASE_LENGTH, SecretVaultError, SafeError, vaultPathFor, parseEnvText,
  runDpapi, checkSecretValues, sameSecrets, readSecretVault, writeSecretVault, writeRestrictedFile, readPlaintextSecrets,
  resolvePythonPath, encryptTransfer, decryptTransfer, replaceVaultSecret, eroumLoginMissing,
} from './secret-vault.mjs';

const USAGE = `비밀값 보관소(Windows DPAPI, 현재 계정 전용) 관리
  import              [--env-file 경로] [--replace]   기존 평문 worker.env·서비스 계정 파일을 암호화 보관하고 다시 읽어 일치 확인(평문은 그대로 둠)
  verify              [--env-file 경로]               보관소가 이 PC·계정에서 풀리는지, 평문이 남았는지, Python 준비 상태 확인
  remove-plaintext    [--env-file 경로] --confirm     보관소와 같은 값인지 확인한 뒤 worker.env의 비밀값 줄과 서비스 계정 파일 삭제
  register            [--env-file 경로] [--service-account-file 경로] [--transfer-file 경로] [--replace] [--without-submission-keys]
                                                      새 PC 등록. 값은 숨김 입력, 서비스 계정은 파일 지정(제출용 값 없이 준비 전용 등록 가능)
  export-transfer     --out 경로 [--env-file 경로]     기존 PC에서 새 PC로 옮길 값(보필 비밀번호·최종 승인 코드·원장 키, 있으면 이로움 비밀번호)을 암호 문구로 잠근 파일 생성
  set-eroum-password  [--env-file 경로] [--stdin]     보관소의 다른 값은 그대로 두고 EROUM_LOGIN_PASSWORD 하나만 추가·교체(쓰기 전 암호화된 그대로 백업)
                                                      기본은 숨김 입력 두 번, --stdin은 파이프 입력(비대화형)일 때만`;

const LEDGER_WARNING = [
  '[경고] B2B_SUBMISSION_LEDGER_KEY는 중복 주문 방지 원장의 키입니다.',
  '       새로 만들면 과거 주문과 대조가 안 되어 같은 주문이 다시 제출될 수 있습니다.',
  '       반드시 기존 PC와 같은 값을 옮기세요(export-transfer 파일 사용 권장). 새로 생성하지 마세요.',
];
const COPY_WARNING = [
  '[안내] 암호화 보관 파일(secrets.dpapi)은 만든 PC의 같은 Windows 계정에서만 풀립니다.',
  '       다른 PC에서 복사해 와도 풀리지 않으므로 새 PC에서는 이 명령으로 새로 등록해야 합니다.',
];

class CliError extends SafeError {
  constructor(message, exitCode = 1) { super(message); this.exitCode = exitCode; }
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  const valued = new Set(['--env-file', '--service-account-file', '--transfer-file', '--out']);
  const flags = new Set(['--replace', '--confirm', '--without-submission-keys', '--stdin']);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (valued.has(arg)) {
      if (i + 1 >= rest.length) throw new CliError(`${arg} 다음에 경로가 필요합니다.`, 2);
      options[arg.slice(2)] = rest[++i];
    } else if (flags.has(arg)) options[arg.slice(2)] = true;
    else throw new CliError(`알 수 없는 옵션입니다: ${arg.startsWith('--') ? arg : '(값 형태의 인수는 받지 않습니다)'}`, 2);
  }
  return { command, options };
}

// 콘솔 원시 입력으로 받는다. 입력한 글자는 화면에 표시하지 않는다.
export function promptHidden(label, { input = process.stdin, output = process.stderr } = {}) {
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    return Promise.reject(new CliError('숨김 입력을 할 수 없습니다. PowerShell 창에서 직접 실행하세요(입력 리디렉션 불가).'));
  }
  output.write(label);
  return new Promise((done, fail) => {
    let chars = [];
    const finish = (error) => {
      input.removeListener('data', onData);
      input.setRawMode(false);
      input.pause();
      output.write('\n');
      if (error) fail(error); else done(chars.join(''));
    };
    const onData = chunk => {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\u0003') return finish(new CliError('입력을 취소했습니다.'));
        if (ch === '\u0008' || ch === '\u007f') { chars.pop(); continue; }
        if (ch < ' ') continue;
        chars.push(ch);
      }
    };
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.on('data', onData);
    input.resume();
  });
}

// --stdin을 명시했을 때만 쓰는 비대화형 입력. 콘솔(TTY)에서는 거부해 입력이 화면에 보이지 않게 한다.
// 끝의 줄바꿈 한 번만 떼고, 값 안의 줄바꿈·NUL·빈 값·4KB 초과는 거부한다. 값은 출력하지 않는다.
export async function readStdinSecret(input = process.stdin, { limit = 4096 } = {}) {
  if (input.isTTY) throw new CliError('--stdin은 파이프나 리디렉션 입력에만 씁니다. 직접 입력하려면 --stdin 없이 실행하세요(숨김 입력).');
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    size += buffer.length;
    if (size > limit) throw new CliError('표준입력 값이 너무 깁니다.');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
  if (!text) throw new CliError('표준입력 값이 비었습니다. 바꾸지 않았습니다.');
  if (/[\r\n\0]/.test(text)) throw new CliError('표준입력 값에 줄바꿈이 있습니다. 값 한 줄만 넣으세요. 바꾸지 않았습니다.');
  return text;
}

export async function promptVisible(label, { input = process.stdin, output = process.stderr } = {}) {
  const rl = createInterface({ input, output });
  try { return (await rl.question(label)).trim(); } finally { rl.close(); }
}

export function checkPython(python) {
  const result = spawnSync(python, ['-I', '-c', 'import cryptography'], { stdio: 'ignore', windowsHide: true, timeout: 60_000 });
  return !result.error && result.status === 0;
}

function vaultExists(path) { return existsSync(path); }
const stripQuotes = text => String(text).trim().replace(/^"(.*)"$/, '$1');

async function askTwice(hidden, label) {
  const first = await hidden(`${label}: `);
  if (!first) throw new CliError(`${label} 값이 비었습니다. 등록을 중단했습니다.`);
  const second = await hidden(`${label} 다시 입력: `);
  if (first !== second) throw new CliError(`${label} 두 번 입력한 값이 다릅니다. 등록을 중단했습니다.`);
  return first;
}

// 평문(worker.env 줄과 서비스 계정 파일)과 보관소가 다른 키 이름. 빈 줄은 그냥 지운다.
export function plaintextDifferences(plain, vaultValues) {
  const different = Object.entries(plain.inline).filter(([key, value]) => value !== '' && !sameSecrets({ [key]: value }, vaultValues, [key])).map(([key]) => key);
  if (plain.fileServiceAccount !== undefined && plain.fileServiceAccount !== '' &&
      !sameSecrets({ FIREBASE_SERVICE_ACCOUNT_JSON: plain.fileServiceAccount }, vaultValues, ['FIREBASE_SERVICE_ACCOUNT_JSON'])) different.push('FIREBASE_SERVICE_ACCOUNT_FILE');
  return [...new Set(different)];
}

export async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const say = line => stdout.write(`${line}\n`);
  const dpapi = io.dpapi || runDpapi;
  const hidden = io.promptHidden || (label => promptHidden(label, { output: stderr }));
  const visible = io.promptVisible || (label => promptVisible(label, { output: stderr }));
  const pythonOk = io.checkPython || checkPython;
  try {
    const { command, options } = parseArgs(argv);
    const envFile = resolve(options['env-file'] || defaultEnvFile);
    const vaultFile = vaultPathFor(envFile);
    switch (command) {
      case 'import': {
        if (vaultExists(vaultFile) && !options.replace) throw new CliError('이미 보관소가 있습니다. verify로 확인하거나, 바꾸려면 --replace를 붙이세요.');
        if (!existsSync(envFile)) throw new CliError('환경 파일이 없습니다. --env-file로 지정하세요.');
        const { values } = readPlaintextSecrets(envFile);
        const { missing, absent, invalid, weak } = checkSecretValues(values);
        if (missing.length) throw new CliError(`평문에 없는 값이 있습니다: ${missing.join(', ')}`);
        if (invalid.length) throw new CliError(`형식이 올바르지 않은 값이 있습니다: ${invalid.join(', ')}`);
        writeSecretVault(vaultFile, values, { dpapi });
        say(`보관소 생성: ${vaultFile}`);
        say(`- ${presentKeys(values).length}개 값(${presentKeys(values).join(', ')})을 이 PC·이 Windows 계정 전용으로 암호화했고, 다시 풀어 원본과 모두 같음을 확인했습니다.`);
        if (absent.length) say(`- 제출용 값 없음(준비 전용, 제출은 워커가 HOLD): ${absent.join(', ')}`);
        say('- 파일 권한: 현재 사용자와 SYSTEM만 접근(상속 해제).');
        if (weak.length) say(`- 경고: 길이 기준 미달(값은 표시하지 않음): ${weak.join(', ')}`);
        say('- 평문 worker.env와 서비스 계정 파일은 그대로 남아 있습니다.');
        say('다음 단계: 감시기를 다시 설치해 로그의 DAEMON_READY secretSource=vault를 확인한 뒤 remove-plaintext --confirm을 실행하세요.');
        return 0;
      }
      case 'verify': {
        let code = 0;
        let config = {};
        if (existsSync(envFile)) config = parseEnvText(readFileSync(envFile, 'utf8'));
        else { say('환경 파일이 없습니다(비밀이 아닌 설정 파일 worker.env 필요).'); code = 1; }
        let vaultValues = null;
        if (vaultExists(vaultFile)) {
          try {
            vaultValues = readSecretVault(vaultFile, { dpapi });
            say(`보관소: 정상(이 PC·이 계정에서 풀림) ${vaultFile}`);
            say(`- 값 ${presentKeys(vaultValues).length}개 있음: ${presentKeys(vaultValues).join(', ')}`);
            const { weak, absent } = checkSecretValues(vaultValues);
            if (absent.length) say(`- 제출용 값 없음(준비 전용, 제출은 워커가 HOLD): ${absent.join(', ')}`);
            if (weak.length) say(`- 경고: 길이 기준 미달(값은 표시하지 않음): ${weak.join(', ')}`);
          } catch (error) {
            if (!(error instanceof SecretVaultError)) throw error;
            say(`보관소: 실패(${error.code}) ${error.message}${error.keys.length ? ` 대상: ${error.keys.join(', ')}` : ''}`);
            code = 1;
          }
        } else if (String(config.SECRET_STORE || '').trim().toLowerCase() === 'dpapi') {
          say('보관소: 없음. worker.env에 SECRET_STORE=dpapi가 있어 감시기가 시작하지 않습니다. register로 등록하세요.');
          code = 1;
        } else {
          say('보관소: 없음. 감시기는 기존 평문 worker.env 방식을 씁니다(전환 전 상태).');
        }
        if (existsSync(envFile)) {
          const plain = readPlaintextSecrets(envFile);
          const keys = [...new Set([...Object.keys(plain.inline), ...(plain.fileServiceAccount !== undefined ? ['FIREBASE_SERVICE_ACCOUNT_JSON'] : [])])];
          if (!vaultValues && plain.fileServiceAccount === undefined && code === 0) { say('평문: 서비스 계정 파일이 없어 감시기가 시작하지 않습니다.'); code = 1; }
          if (keys.length) {
            const same = vaultValues ? plaintextDifferences(plain, vaultValues).length === 0 : null;
            say(`평문 잔여: ${keys.join(', ')}${vaultValues ? (same ? ' (보관소와 같음. remove-plaintext --confirm으로 지우세요)' : ' (보관소와 다른 값 있음. 어느 쪽이 맞는지 확인하세요)') : ''}`);
          } else say('평문 잔여: 없음');
        }
        // 이로움 준비가 켜졌는데 로그인 값이 없으면 키 이름만 알린다(설치는 막지 않는다. 이로움 작업만 HOLD된다).
        // 보관소가 있으면 평문의 비밀값 줄은 감시기가 무시하므로 보관소 값만 센다.
        const settings = Object.fromEntries(Object.entries(config).filter(([key]) => !SECRET_KEYS.includes(key)));
        const effective = vaultValues ? { ...settings, ...vaultValues } : vaultExists(vaultFile) ? settings : config;
        const eroumMissing = eroumLoginMissing(effective);
        if (eroumMissing.length) say(`이로움 준비: ENABLE_EROUM_HTTP_PREPARE가 켜져 있는데 로그인 값이 없습니다: ${eroumMissing.join(', ')} (이로움 작업은 로그인 없이 HOLD됩니다. ID는 worker.env, 비밀번호는 set-eroum-password)`);
        else if (config.ENABLE_EROUM_HTTP_PREPARE === 'true') say('이로움 준비: 켜짐, 로그인 값 있음');
        const python = resolvePythonPath(config);
        say(pythonOk(python) ? `Python: ${python} (cryptography 확인됨)` : `Python: ${python} 확인 실패. Python 3.12와 requirements-http.txt를 설치하고 worker.env에 B2B_HTTP_PYTHON을 지정하세요(없으면 보필 준비가 HOLD됩니다).`);
        return code;
      }
      case 'remove-plaintext': {
        if (!vaultExists(vaultFile)) throw new CliError('보관소가 없습니다. 먼저 import 또는 register를 실행하세요.');
        const vaultValues = readSecretVault(vaultFile, { dpapi });
        const plain = readPlaintextSecrets(envFile);
        const different = plaintextDifferences(plain, vaultValues);
        if (different.length) throw new CliError(`보관소와 다른 평문 값이 있어 지우지 않았습니다: ${different.join(', ')}. ${different.includes('EROUM_LOGIN_PASSWORD') ? 'EROUM_LOGIN_PASSWORD는 set-eroum-password로, 나머지는 ' : ''}import --replace 또는 register --replace로 맞춘 뒤 다시 실행하세요.`);
        const saFile = plain.fileServiceAccount !== undefined ? plain.serviceAccountFile : null;
        // 인라인 서비스 계정 JSON 줄도 지운다.
        const removeLines = new Set([...Object.keys(plain.inline), ...(plain.config.FIREBASE_SERVICE_ACCOUNT_FILE !== undefined ? ['FIREBASE_SERVICE_ACCOUNT_FILE'] : [])]);
        if (!options.confirm) {
          say('지울 대상(값은 표시하지 않음):');
          say(`- worker.env 줄: ${[...removeLines].join(', ') || '없음'}`);
          say(`- 서비스 계정 파일: ${saFile || '없음'}`);
          say('- worker.env에 SECRET_STORE=dpapi를 기록해 이후 보관소가 없으면 평문으로 넘어가지 않게 합니다.');
          say('실제로 지우려면 --confirm을 붙여 다시 실행하세요.');
          return 2;
        }
        // 파일을 먼저 지운다. 실패하면 worker.env는 그대로라 경로가 남아 다시 시도할 수 있다.
        if (saFile) {
          try { rmSync(saFile); } catch (error) { throw new CliError(`서비스 계정 파일을 지우지 못했습니다(${error?.code || '오류'}). 파일을 닫거나 권한을 확인한 뒤 다시 실행하세요. worker.env는 바꾸지 않았습니다.`); }
        }
        const text = readFileSync(envFile, 'utf8').replace(/^\uFEFF/, '');
        const eol = text.includes('\r\n') ? '\r\n' : '\n';
        const kept = text.split(/\r?\n/).filter(line => {
          const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
          return !(match && (removeLines.has(match[1]) || match[1] === 'SECRET_STORE'));
        });
        while (kept.length && kept[kept.length - 1] === '') kept.pop();
        kept.push('SECRET_STORE=dpapi', '');
        const temp = `${envFile}.${randomUUID()}.tmp`;
        writeFileSync(temp, kept.join(eol), { flag: 'wx' });
        renameSync(temp, envFile);
        const after = readPlaintextSecrets(envFile);
        const left = [...Object.keys(after.inline), ...(after.fileServiceAccount !== undefined ? ['FIREBASE_SERVICE_ACCOUNT_FILE'] : [])];
        if (left.length) throw new CliError(`지운 뒤에도 남은 값이 있습니다: ${left.join(', ')}`);
        say(`worker.env에서 비밀값 줄을 지웠습니다: ${[...removeLines].join(', ') || '없음'}`);
        say(saFile ? `서비스 계정 파일을 지웠습니다: ${saFile}` : '서비스 계정 파일: 없음');
        say('worker.env에 SECRET_STORE=dpapi를 기록했습니다. 이제 보관소가 없거나 풀리지 않으면 감시기가 멈춥니다.');
        say('참고: 일반 삭제라 디스크에서 완전히 지워지지는 않습니다. BitLocker 사용과 서비스 계정 키 교체를 권장합니다.');
        return 0;
      }
      case 'register': {
        for (const line of COPY_WARNING) say(line);
        if (vaultExists(vaultFile) && !options.replace) throw new CliError('이미 보관소가 있습니다. verify로 확인하거나, 바꾸려면 --replace를 붙이세요.');
        const values = {};
        if (options['transfer-file']) {
          const passphrase = await hidden('이전 파일 암호 문구: ');
          Object.assign(values, decryptTransfer(readFileSync(resolve(options['transfer-file']), 'utf8'), passphrase));
          say(`이전 파일에서 가져옴: ${presentKeys(values).join(', ')}`);
        }
        for (const key of ['BOFEEL_LOGIN_PASSWORD', 'FINAL_SUBMISSION_APPROVAL_KEY', 'B2B_SUBMISSION_LEDGER_KEY', 'GITHUB_TOKEN']) {
          if (values[key]) continue;
          if (options['without-submission-keys'] && SUBMISSION_KEYS.includes(key)) continue;
          if (key === 'B2B_SUBMISSION_LEDGER_KEY') for (const line of LEDGER_WARNING) say(line);
          values[key] = await askTwice(hidden, key);
        }
        const saPath = stripQuotes(options['service-account-file'] || await visible('Firebase 서비스 계정 JSON 파일 경로: '));
        if (!saPath || !existsSync(resolve(saPath))) throw new CliError('서비스 계정 파일을 찾을 수 없습니다.');
        values.FIREBASE_SERVICE_ACCOUNT_JSON = readFileSync(resolve(saPath), 'utf8');
        const { missing, invalid } = checkSecretValues(values, { strict: true });
        if (missing.length) throw new CliError(`비어 있는 값이 있습니다: ${missing.join(', ')}`);
        if (invalid.length) throw new CliError(`형식이 올바르지 않은 값이 있습니다: ${invalid.join(', ')} (최종 승인 코드 12자 이상, 원장 키 32자 이상, 서비스 계정 JSON 형식)`);
        writeSecretVault(vaultFile, values, { dpapi });
        say(`보관소 등록: ${vaultFile}`);
        say(`- ${presentKeys(values).length}개 값(${presentKeys(values).join(', ')})을 암호화했고 다시 풀어 입력값과 같음을 확인했습니다.`);
        const { absent } = checkSecretValues(values);
        if (absent.length) say(`- 제출용 값 없음(준비 전용, 제출은 워커가 HOLD): ${absent.join(', ')}. 나중에 register --replace로 모두 다시 등록하세요.`);
        if (!values.EROUM_LOGIN_PASSWORD) say('- 이로움 비밀번호 없음(선택). 이로움 준비를 켤 때 set-eroum-password로 추가하세요.');
        say(`- 내려받은 서비스 계정 파일(${resolve(saPath)})은 연결 확인 뒤 직접 지우세요.`);
        say('- worker.env(비밀이 아닌 설정)에 SECRET_STORE=dpapi가 있는지 확인하고 verify → 감시기 설치 순서로 진행하세요.');
        return 0;
      }
      case 'export-transfer': {
        if (!options.out) throw new CliError('--out 경로가 필요합니다.', 2);
        const out = resolve(options.out);
        if (existsSync(out)) throw new CliError('출력 파일이 이미 있습니다. 다른 경로를 지정하세요.');
        if (!existsSync(dirname(out))) throw new CliError('출력 폴더가 없습니다.');
        const values = vaultExists(vaultFile) ? readSecretVault(vaultFile, { dpapi }) : readPlaintextSecrets(envFile).values;
        if (!values.BOFEEL_LOGIN_PASSWORD) throw new CliError('옮길 값이 없습니다: BOFEEL_LOGIN_PASSWORD');
        const moving = TRANSFER_KEYS.filter(key => values[key]);
        for (const line of LEDGER_WARNING) say(line);
        const passphrase = await hidden(`이전 파일 암호 문구(${MIN_PASSPHRASE_LENGTH}자 이상, 파일과 다른 경로로 전달): `);
        if (passphrase.length < MIN_PASSPHRASE_LENGTH) throw new CliError(`암호 문구는 ${MIN_PASSPHRASE_LENGTH}자 이상이어야 합니다.`);
        if (passphrase !== await hidden('암호 문구 다시 입력: ')) throw new CliError('두 번 입력한 암호 문구가 다릅니다.');
        const text = encryptTransfer(values, passphrase);
        writeRestrictedFile(out, text, { dpapi, verify(temp) {
          if (!sameSecrets(decryptTransfer(readFileSync(temp, 'utf8'), passphrase), values, moving)) throw new SafeError('이전 파일 검증 실패');
        } });
        say(`이전 파일 생성: ${out} (담긴 값: ${moving.join(', ')})`);
        say('- 서비스 계정 키와 GitHub 토큰은 담지 않았습니다. 새 PC에서 새로 발급하세요.');
        say('- USB 등으로 옮기고, 암호 문구는 다른 경로로 전달하세요. 새 PC 등록이 끝나면 이 파일과 복사본을 지우세요.');
        return 0;
      }
      case 'set-eroum-password': {
        const key = 'EROUM_LOGIN_PASSWORD';
        if (!vaultExists(vaultFile)) throw new CliError('보관소가 없습니다. 평문 worker.env에 비밀번호를 두지 말고 먼저 import 또는 register로 보관소를 만드세요.');
        // 값을 받기 전에 보관소가 이 PC·계정에서 풀리는지 먼저 확인한다.
        readSecretVault(vaultFile, { dpapi });
        const value = options.stdin ? await (io.readStdin || readStdinSecret)(io.stdin || process.stdin) : await askTwice(hidden, key);
        const result = replaceVaultSecret(vaultFile, key, value, { dpapi });
        if (!result.changed) say(`${key}: 보관소의 값과 같아 바꾸지 않았습니다.`);
        else {
          say(`${key}를 ${result.replaced ? '교체' : '추가'}했습니다: ${vaultFile}`);
          say(`- 쓰기 전 백업(암호화된 그대로, 현재 사용자·SYSTEM만 접근): ${result.backup}`);
          say(`- 다시 풀어 나머지 ${result.kept.length}개 값(${result.kept.join(', ')})이 모두 이전과 같음을 확인했습니다.`);
          if (result.kept.includes('B2B_SUBMISSION_LEDGER_KEY')) say('- 중복 주문 방지 원장 키(B2B_SUBMISSION_LEDGER_KEY)는 바뀌지 않았습니다.');
          say('- 감시기를 다시 시작하고 verify와 이로움 금액 확인 한 건으로 확인한 뒤 백업 파일을 지우세요.');
        }
        const config = existsSync(envFile) ? parseEnvText(readFileSync(envFile, 'utf8')) : {};
        if (!String(config.EROUM_LOGIN_ID || '')) say('- worker.env에 EROUM_LOGIN_ID가 없습니다. 비밀이 아닌 설정이라 worker.env에 직접 적어야 이로움 로그인이 됩니다.');
        if (config[key] !== undefined) say(`- worker.env에 ${key} 평문 줄이 있습니다. 보관소가 있으면 감시기는 이 줄을 무시합니다. remove-plaintext로 지우세요.`);
        return 0;
      }
      case undefined: case 'help': case '--help':
        say(USAGE);
        return command ? 0 : 2;
      default:
        throw new CliError(`알 수 없는 명령입니다.\n${USAGE}`, 2);
    }
  } catch (error) {
    if (error instanceof SecretVaultError) stderr.write(`실패(${error.code}): ${error.message}${error.keys.length ? ` 대상: ${error.keys.join(', ')}` : ''}\n`);
    else if (error instanceof SafeError) stderr.write(`실패: ${error.message}\n`);
    else stderr.write(`실패: 예상하지 못한 오류${error?.code ? `(${error.code})` : ''}. 값 보호를 위해 상세 내용은 표시하지 않습니다.\n`);
    return error?.exitCode && error.exitCode !== 78 ? error.exitCode : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
