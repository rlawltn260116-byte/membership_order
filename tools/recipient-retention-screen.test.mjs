// 운영 페이지의 실제 TSX 함수를 가짜 자료로 그려 본다. 네트워크·운영 DB를 쓰지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as retention from '../worker/order-runner/recipient-retention.mjs';
import * as reviewDisplay from '../worker/order-runner/review-display.mjs';
import * as approval from '../worker/order-runner/order-approval.mjs';
import * as rowGroups from '../worker/order-runner/row-groups.mjs';
import * as vendorBoard from '../worker/order-runner/vendor-board.mjs';
import * as schedule from '../worker/order-runner/schedule.mjs';
import * as classification from '../worker/order-runner/order-classification.mjs';
import * as workbook from '../worker/order-runner/workbook-policy.mjs';
import * as ecountGuard from '../worker/order-runner/ecount-guard.mjs';

const FINISHED = '2026-09-01T00:00:00.000Z';
const PII = ['가상수령인', '01099998888', '가상시 모의로 77', '문앞 가상메모'];

// 지정한 최상위 함수만 꺼내 vm에서 실행한다. 대문자로 시작하는 UI 부품(Button 등)은 단순 태그로 대신한다.
function loadFunctions(names) {
  const source = readFileSync('app/order-ops-app.tsx', 'utf8');
  const ast = ts.createSourceFile('ops.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = ast.statements.filter(node => (ts.isFunctionDeclaration(node) && names.includes(node.name?.text)) ||
    (ts.isVariableStatement(node) && node.declarationList.declarations.some(item => names.includes(item.name.getText(ast)))));
  assert.equal(found.length, names.length, '함수를 모두 찾아야 합니다');
  const code = found.map(node => node.getText(ast)).join('\n') + `\nObject.assign(globalThis, { ${names.join(', ')} });`;
  const output = ts.transpileModule(code, { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  const base = { React, useState: React.useState, useEffect: React.useEffect, useMemo: React.useMemo, Intl, Date, Number, Object, Array, String, JSON, Math, Set, Map,
    window: { setInterval: () => 0, clearInterval() {} },
    ...retention, ...reviewDisplay, ...approval, ...rowGroups, ...vendorBoard, ...schedule, ...classification, ...workbook, ...ecountGuard };
  const stub = name => {
    const Stub = ({ children, ...props }) => React.createElement('div', { 'data-ui': name, ...(props.disabled ? { 'data-disabled': 'true' } : {}) }, children);
    Stub.displayName = name;
    return Stub;
  };
  const stubs = new Map();
  const context = vm.createContext(new Proxy(base, {
    get(target, key) {
      if (key in target) return target[key];
      if (typeof key === 'string' && /^[A-Z][A-Za-z]+$/.test(key) && !(key in globalThis)) { if (!stubs.has(key)) stubs.set(key, stub(key)); return stubs.get(key); }
      return globalThis[key];
    },
  }));
  vm.runInContext(output, context);
  return context;
}

function purgedJob() {
  const live = {
    id: 'job1', status: 'COMPLETED', executionMode: 'SUBMIT', sourceSystem: '보필', filename: '20260901_직배(보필)_모의.xlsx', sourceDate: '20260901',
    createdAt: '2026-08-31T23:00:00.000Z', updatedAt: FINISHED, totalRows: 1, readyRows: 1, holdRows: 0, failedRows: 0,
    rows: [{ lineNo: 2, sourceSystem: '보필', orderId: 'ORD-1', productName: 'BFSH10', option: '', quantity: '1', status: 'READY', reason: '',
      recipientName: '가상수령인', recipientPhone: '01099998888', address: '가상시 모의로 77', addressDetail: '', zipcode: '00000', memo: '문앞 가상메모', sourceSheet: '발주', category: '급여판매' }],
    report: { workerId: 'w', startedAt: FINISHED, finishedAt: FINISHED, totalRows: 1, successRows: 1, failedRows: 0, holdRows: 0, submittedRows: 1, reviewState: 'COMPLETED', canSubmit: false, transport: 'HTTP',
      details: [{ lineNo: 2, status: 'READY', reason: '가상수령인', settlePrice: 13000, deliveryCharge: 3000, orderNumber: 'B2B-0000001', submittedAt: FINISHED, orderGroup: 1, vendor: 'bofeel', submissionState: 'SUBMITTED' }] },
    dashboardReview: { state: 'COMPLETED', decision: 'ACCEPTED', required: false, finalSubmissionApproved: true, reviewedByName: '모의승인자', updatedAt: FINISHED },
    submission: { rows: { 2: { state: 'SUBMITTED', orderNumber: 'B2B-0000001', submittedAt: FINISHED } } },
  };
  const { root } = retention.applyRecipientRetention({ jobs: { job1: live } }, new Date(Date.parse(FINISHED) + 90 * 86_400_000));
  assert.ok(retention.isRecipientPurged(root.jobs.job1));
  return root.jobs.job1;
}

test('삭제된 작업 상세: 오류 없이 삭제 표시·주문 기록을 보여 주고 주문하기 버튼이 없다', () => {
  const job = purgedJob();
  const ctx = loadFunctions(['RecipientPurgedNotice', 'WorkerReviewPanel', 'OrderRowsPanel', 'ResponsiveOrderRows', 'OrderTable', 'OrderRowCard', 'EmptyState', 'EmptyPanel', 'OverviewCard',
    'submissionProblem', 'statusClass', 'statusLabel', 'formatDateTime']);
  const notice = renderToStaticMarkup(React.createElement(ctx.RecipientPurgedNotice, { job }));
  assert.match(notice, /수령인 정보 삭제됨\(90일 경과\)/);
  assert.match(notice, /다시 주문하거나 승인·변경할 수 없습니다/);
  const review = renderToStaticMarkup(React.createElement(ctx.WorkerReviewPanel, { job, loading: false, onDecision() { assert.fail(); }, onFinalSubmit() { assert.fail(); } }));
  assert.match(review, /수령인 정보 삭제됨\(90일 경과\)/);
  assert.match(review, /주문번호 B2B-0000001/);
  assert.doesNotMatch(review, /2단계 · 주문하기/);
  const rows = renderToStaticMarkup(React.createElement(ctx.OrderRowsPanel, { rows: retention.recipientDisplayRows(job) }));
  assert.match(rows, /수령인 정보 삭제됨\(90일 경과\)/);
  assert.match(rows, /BFSH10/);
  for (const html of [notice, review, rows]) for (const text of PII) assert.ok(!html.includes(text), text);
  assert.equal(ctx.submissionProblem(job), retention.RECIPIENT_PURGED_BLOCK);
});

test('삭제된 작업은 금액 확인·준비 요청과 완료 취소 버튼을 막는다', () => {
  const job = { ...purgedJob(), vendorOrderDone: { doneAt: FINISHED, doneByName: '모의운영자' } };
  const ctx = loadFunctions(['preparationProblem', 'submissionProblem', 'VendorOrderActions']);
  assert.equal(ctx.preparationProblem(job), retention.RECIPIENT_PURGED_BLOCK);
  // 실제 버튼 정의가 삭제 여부로 막혀 있는지 원문에서 확인한다(나머지 부품은 업체별 초안 생성에 의존).
  const source = readFileSync('app/order-ops-app.tsx', 'utf8');
  assert.match(source, /disabled=\{loading \|\| isRecipientPurged\(job\)\}[^>]*onClick=\{\(\) => onUndoDone\(job\)\}/);
  assert.match(source, /const rows = activeJob \? recipientDisplayRows<OrderRow>\(activeJob\) : previewRows;/);
  // 센터 대기열 화면도 정리된 사본에는 삭제 표시를 쓴다.
  const center = readFileSync('app/center-order-queue.tsx', 'utf8');
  assert.equal((center.match(/'recipientPurgedAt' in entry \? RECIPIENT_PURGED_LABEL/g) || []).length, 2);
});

test('90일 지났지만 보존한 작업 건수를 운영 페이지에 알린다', () => {
  const ctx = loadFunctions(['RetentionNotice', 'formatDateTime']);
  const old = '2026-01-01T00:00:00.000Z';
  const jobs = [
    { id: 'a', status: 'QUEUED', createdAt: old, rows: [] },
    { id: 'b', status: 'HOLD', createdAt: old, rows: [] },
    { id: 'c', status: 'COMPLETED', createdAt: old, executionMode: 'SUBMIT', report: { finishedAt: 'bad' }, rows: [] },
    { id: 'd', status: 'READY', createdAt: new Date().toISOString(), rows: [] },
  ];
  const now = Date.now();
  const html = renderToStaticMarkup(React.createElement(ctx.RetentionNotice, { jobs, status: { lastRunAt: FINISHED, purged: 2, mode: 'apply' }, centerQueue: { entries: {} }, now }));
  assert.match(html, /자동 삭제에서 제외한 작업 3건/);
  assert.match(html, /완료 전 작업\(대기·실행 중·승인 대기·보류·실패\): 2건/);
  assert.match(html, /완료 시각이 없거나 해석할 수 없는 작업: 1건/);
  assert.match(html, /삭제 2건/);
  assert.equal(renderToStaticMarkup(React.createElement(ctx.RetentionNotice, { jobs: [jobs[3]], status: null, centerQueue: { entries: {} }, now })), '');
  // 센터 예약이 완료되지 않은 완료 작업도 화면 건수에 들어간다(검토 지적 4).
  const centerJob = { id: 'e', status: 'COMPLETED', createdAt: old, vendorOrderDone: { doneAt: old }, rows: [{ lineNo: 1, status: 'READY', centerQueueId: 'c1' }] };
  const reserved = { entries: { c1: { id: 'c1', state: 'RESERVED', jobId: 'e', row: {} } } };
  const centerHtml = renderToStaticMarkup(React.createElement(ctx.RetentionNotice, { jobs: [centerJob], status: null, centerQueue: reserved, now }));
  assert.match(centerHtml, /제외한 작업 1건/);
  assert.match(centerHtml, /보류·결과 불명확\(SUBMITTING·UNKNOWN\) 행이 있는 작업: 1건/);
  // 센터 대기열을 읽지 못해도 지울 수 있다고 보지 않고 확인 필요로 센다.
  assert.match(renderToStaticMarkup(React.createElement(ctx.RetentionNotice, { jobs: [centerJob], status: null, centerQueue: null, now })), /제외한 작업 1건/);
  const completedCenter = { entries: { c1: { id: 'c1', state: 'COMPLETED', jobId: 'e', row: {} } } };
  assert.equal(renderToStaticMarkup(React.createElement(ctx.RetentionNotice, { jobs: [centerJob], status: null, centerQueue: completedCenter, now })), '');
});
