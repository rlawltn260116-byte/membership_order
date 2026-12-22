// 수령인 정보 자동 삭제 미리보기. Firebase를 한 번 읽기만 하고 아무것도 쓰거나 지우지 않는다.
// 사용: node recipient-retention-cli.mjs preview [--env-file <worker.env 경로>]
// 출력에는 건수와 작업 ID만 있다. 수령인 정보·비밀값은 출력하지 않는다.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { retentionSummary, RETENTION_KEEP_LABELS } from './recipient-retention.mjs';

export async function previewRecipientRetention({ database, queuePath = 'order-ops/jobs', now = Date.now() }) {
  const parent = queuePath.split('/').filter(Boolean).slice(0, -1).join('/');
  if (!parent) throw new Error('큐 경로 형식 오류');
  const root = (await database.ref(parent).get()).val() || {};
  const summary = retentionSummary(root, now);
  const due = new Set(summary.dueIds);
  const centerEntries = Object.values(root['center-queue']?.entries || {}).filter(entry => entry && due.has(entry.jobId)).length;
  return { ...summary, centerEntries, checkedAt: new Date(now).toISOString(), mode: 'preview' };
}

export function formatPreview(result) {
  const lines = [
    `수령인 정보 자동 삭제 미리보기 (실제 삭제 없음, 기준 ${result.retentionDays}일, 확인 ${result.checkedAt})`,
    `- 삭제 대상 작업: ${result.due}건 (함께 정리할 센터 대기열 사본 ${result.centerEntries}건)`,
    `- 이미 삭제된 작업: ${result.alreadyPurged}건`,
    `- 90일 지났지만 보존(사람 확인 필요): ${result.keptTotal}건`,
    ...Object.entries(RETENTION_KEEP_LABELS).map(([key, label]) => `  · ${label}: ${result.kept[key]}건`),
  ];
  return lines.join('\n');
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command !== 'preview') {
    console.error('사용법: node recipient-retention-cli.mjs preview [--env-file <worker.env 경로>]');
    return 2;
  }
  const index = rest.indexOf('--env-file');
  const { loadEnvironmentDetailed, defaultEnvFile } = await import('./secret-vault.mjs');
  const { env } = loadEnvironmentDetailed(index >= 0 ? rest[index + 1] : defaultEnvFile);
  const { initializeApp, cert } = await import('firebase-admin/app');
  const { getDatabase } = await import('firebase-admin/database');
  initializeApp({ credential: cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON)), databaseURL: env.FIREBASE_DATABASE_URL });
  const database = getDatabase();
  try {
    const result = await previewRecipientRetention({ database, queuePath: env.FIREBASE_QUEUE_PATH || 'order-ops/jobs' });
    console.log(formatPreview(result));
    console.log(JSON.stringify({ due: result.dueIds, kept: result.keptIds }, null, 2));
    return 0;
  } finally {
    await database.goOffline();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(code => process.exit(code), () => { console.error('미리보기 실패: 환경 파일·서비스 계정·네트워크를 확인하세요.'); process.exit(1); });
}
