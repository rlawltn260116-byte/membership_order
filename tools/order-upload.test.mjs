// 실제 화면 함수·핸들러를 가짜 저장소와 React 상태로 실행한다. 브라우저·운영 DB 접근 없음.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { File } from 'node:buffer';
import { webcrypto } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import ExcelJS from 'exceljs';
import * as policy from '../worker/order-runner/workbook-policy.mjs';
import * as schedule from '../worker/order-runner/schedule.mjs';
import * as scheduleSettings from '../worker/order-runner/schedule-settings.mjs';
import * as vendorBoardModule from '../worker/order-runner/vendor-board.mjs';
import * as jobStageModule from '../worker/order-runner/job-stage.mjs';
import * as jobSelectionModule from '../worker/order-runner/job-selection.mjs';
import * as reviewDisplayModule from '../worker/order-runner/review-display.mjs';
import * as centerQueueModule from '../worker/order-runner/center-queue.mjs';
import * as recipientRetentionModule from '../worker/order-runner/recipient-retention.mjs';
import { autoPreparationChannels } from '../worker/order-runner/auto-preparation.mjs';
import supplierData from '../worker/order-runner/data/supplier-map.json' with { type: 'json' };
import { splitDestination, analyzeDestination, centerOrderContext, DESTINATION_HOLD_REASON, RECIPIENT_MAX_LENGTH } from '../worker/order-runner/b2b-destination.mjs';
import { submissionContent, approvalAmountProblem } from '../worker/order-runner/order-approval.mjs';
import * as classification from '../worker/order-runner/order-classification.mjs';
import { prepareHttpJob, runQueueVendor } from '../worker/order-runner/b2b-queue.mjs';
import { workerHarness } from './helpers/order-worker-harness.mjs';
import { dispatcherHarness } from './helpers/order-dispatcher-harness.mjs';

async function screen({ centerQueue, rejectPatch, enableScheduling = false, enableEroum = false } = {}) {
  const source = await readFile('app/order-ops-app.tsx', 'utf8');
  const ast = ts.createSourceFile('screen.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let cursor = 0;
  const slots = [], saved = [], writes = [];
  const state = initial => {
    const index = cursor++;
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
    return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
  };
  const context = { React, ExcelJS, console, window: { crypto: webcrypto }, TextEncoder, autoPreparationChannels,
    process: { env: { NEXT_PUBLIC_ENABLE_ORDER_PREPARATION_SCHEDULING: String(enableScheduling), NEXT_PUBLIC_ENABLE_EROUM_HTTP_PREPARE: String(enableEroum) } }, ...policy, ...schedule, ...scheduleSettings, ...vendorBoardModule, ...jobStageModule, ...jobSelectionModule, ...reviewDisplayModule, ...recipientRetentionModule, ...classification, splitDestination, analyzeDestination, centerOrderContext, DESTINATION_HOLD_REASON, RECIPIENT_MAX_LENGTH, submissionContent, approvalAmountProblem,
    useState: state, useRef: initial => state(() => ({ current: initial }))[0], useMemo: fn => fn(), useEffect: () => {},
    createOrderJob: async value => { const job = { ...value, id: saved.length ? `saved-${saved.length + 1}` : 'saved' }; saved.push(job); return job; },
    listOrderJobs: async () => saved,
    listVendorNoOrders: async () => [],
    getOrderJob: async id => saved.find(job => job.id === id),
    updateOrderJob: async (...args) => {
      writes.push(args);
      if (rejectPatch?.(args[1])) throw new Error('모의 검토 저장 실패');
      if (centerQueue) {
        const root = { jobs: Object.fromEntries(saved.map(job => [job.id, job])), 'center-queue': centerQueue };
        centerQueueModule.updateJobWithCenters(root, args[0], args[1], new Date().toISOString());
        saved.splice(0, saved.length, ...Object.values(root.jobs));
        return root.jobs[args[0]];
      }
      Object.assign(saved.find(job => job.id === args[0]), args[1]); return null;
    },
    fetch: () => assert.fail('실제 사이트·Firebase 요청 금지') };
  for (const node of ast.statements.filter(ts.isImportDeclaration)) {
    const bindings = node.importClause?.namedBindings;
    if (node.importClause?.name && !(node.importClause.name.text in context)) context[node.importClause.name.text] = () => null;
    if (bindings && ts.isNamedImports(bindings)) for (const binding of bindings.elements) {
      if (!(binding.name.text in context)) context[binding.name.text] = () => null;
    }
  }
  for (const [name, tag] of Object.entries({ Table: 'table', TableBody: 'tbody', TableHeader: 'thead', TableRow: 'tr', TableCell: 'td', TableHead: 'th', Badge: 'span', Button: 'button' })) {
    context[name] = ({ children }) => React.createElement(tag, null, children);
  }
  let snippet = ast.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(ast)).join('\n').replaceAll('\r\n', '\n');
  snippet = snippet.replace('export default function OrderOpsApp', 'function OrderOpsApp')
    .replace('const ExcelJS = (await import("exceljs")).default;', '')
    .replace('  return (\n    <main', '  globalThis.screenActions = { handleFile, saveJob, queueExecution, openJob, loadJobs, reviewWorkerResult, queueFinalSubmission, markVendorOrderDone, undoVendorOrderDone, refreshSchedule };\n  return (\n    <main');
  vm.createContext(context);
  vm.runInContext(ts.transpileModule(snippet, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText, context);
  const render = () => { cursor = 0; return context.OrderOpsApp(); };
  const elements = tree => {
    if (!tree || typeof tree !== 'object') return [];
    if (Array.isArray(tree)) return tree.flatMap(elements);
    return [tree, ...elements(tree.props?.children)];
  };
  const text = element => elements(element).flatMap(value => React.Children.toArray(value.props?.children).filter(child => typeof child === 'string')).join('');
  const button = (tree, label) => elements(tree).find(element => element.type === context.Button && text(element).includes(label));
  const picker = tree => elements(tree).find(element => element.type === context.WorkbookSheetPicker);
  return { context, render, saved, writes, button, picker, elements };
}

async function file(sheets) {
  const book = new ExcelJS.Workbook();
  for (const [name, state = 'visible', quantity = 1] of sheets) {
    book.addWorksheet(name, { state }).addRows([
      ['주문번호', '납품처', '납품처전화번호', '품명', '주문수량', '비고(내역)'],
      ['TEST', '가상시 모의로 1_모의인', '01000000000', 'BFSH10', quantity, '모의 비고']]);
  }
  return new File([await book.xlsx.writeBuffer()], '20261112_직배(보필) 모의.xlsx');
}

test('예약 기능을 켜도 시간표 첫 조회 전·조회 실패에는 화면을 유지하고 예약을 저장하지 않는다', async () => {
  const app = await screen({enableScheduling:true}); app.render();
  const filename='모의.xlsx';
  app.saved.push({id:'mock-read',filename,sourceSystem:'보필',status:'READY',selectedSheet:'발주',sourceWorkbook:{filename,sheets:[{name:'발주',state:'visible'}]},rows:[{lineNo:2,sourceSheet:'발주',sourceSystem:'보필',productName:'BFSH10',quantity:1,status:'READY'}]});
  app.elements(app.render()).find(node => node.type === 'button' && React.Children.toArray(node.props.children).includes('주문 관리')).props.onClick();
  await app.context.screenActions.openJob('mock-read');
  try {
    for(const failed of [false,true]) {
      if(failed) {
        app.context.loadScheduleSettings = async () => scheduleSettings.readSchedule(null);
        await app.context.screenActions.refreshSchedule();
        assert.doesNotMatch(renderToStaticMarkup(app.render()), /시간표를 불러오는 중입니다/);
        app.context.loadScheduleSettings = async () => { throw Error('가상 시간표 조회 실패'); };
        await app.context.screenActions.refreshSchedule();
      }
      const tree=app.render();
      assert.equal(app.button(tree,'시간표로 준비 예약').props.disabled,true);
      await app.context.screenActions.queueExecution(true);
      assert.equal(app.writes.length,0);
      assert.match(renderToStaticMarkup(app.render()),/시간표를 먼저 불러온 뒤 예약/);
    }
  } finally {schedule.applySchedule(null);}
});

test('주문 목록과 상세는 전체 폭으로 전환하고 새로고침은 목록을 상세로 바꾸지 않는다', async () => {
  const app = await screen();
  const nodes = tree => !tree || typeof tree !== 'object' ? [] : Array.isArray(tree) ? tree.flatMap(nodes) : [tree, ...nodes(tree.props?.children)];
  app.render();
  await app.context.screenActions.handleFile(await file([['발주']]));
  app.render();
  await app.context.screenActions.saveJob();
  let tree = app.render();
  const panel = (tree, label) => nodes(tree).find(node => node.props?.['aria-label'] === label);
  assert.equal(panel(tree, '주문 상세').props.hidden, false);
  assert.equal(panel(tree, '주문 작업 목록').props.hidden, true);
  app.button(tree, '← 주문 목록').props.onClick();
  tree = app.render();
  assert.equal(panel(tree, '주문 작업 목록').props.hidden, false);
  assert.equal(panel(tree, '주문 상세').props.hidden, true);
  await app.context.screenActions.loadJobs(true);
  tree = app.render();
  assert.equal(panel(tree, '주문 작업 목록').props.hidden, false);
  await app.context.screenActions.openJob(app.saved[0].id);
  tree = app.render();
  assert.equal(panel(tree, '주문 상세').props.hidden, false);
  const table = renderToStaticMarkup(React.createElement(app.context.ResponsiveOrderRows, { rows: app.saved[0].rows }));
  assert.match(table, /<table/);
  assert.match(table, /배송 메모/);
  assert.match(table, /모의 비고/);
  // 보필 저장 직후 금액 확인 자동 등록 한 번만 쓰고, 목록·상세 전환은 저장소를 바꾸지 않는다.
  assert.equal(app.writes.length, 1);
  assert.equal(app.writes[0][1].status, 'QUEUED');
  app.button(tree, '← 주문 목록').props.onClick();
  app.render();
  app.context.getOrderJob = async () => null;
  await app.context.screenActions.openJob('missing');
  tree = app.render();
  assert.equal(panel(tree, '주문 작업 목록').props.hidden, false);
  let status = nodes(tree).find(node => node.props?.role === 'status');
  assert.match(renderToStaticMarkup(status), /작업을 불러오지 못했습니다/);
  assert.equal(nodes(panel(tree, '주문 상세')).includes(status), false);
  app.context.listOrderJobs = async () => { throw Error('모의 조회 오류'); };
  await app.context.screenActions.loadJobs();
  tree = app.render();
  status = nodes(tree).find(node => node.props?.role === 'status');
  assert.match(renderToStaticMarkup(status), /작업 목록 오류/);
});

test('통합 화면은 업체별 현황판을 보이고 센터 메뉴는 숨기며 수동 완료·취소 핸들러가 센터 상태도 갱신한다', async () => {
  const filename = '20261116_가상센터.xlsx', at = '2026-11-17T00:00:00.000Z';
  const model = supplierData.records.find(row => row.supplier === '안앤락').model;
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('센터');
  sheet.addRows([['주문번호', '납품처', '납품처전화번호', '품명', '주문수량', '비고(내역)'],
    ['', '가상시 모의로 1 /', '01000000000', model, 1, '모의센터']]);
  const rows = centerQueueModule.parseCenterSheet(sheet, { filename, sourceDate: '2026-11-16', sourceWorkbook: policy.inspectWorkbook(book, filename) });
  const entries = await centerQueueModule.prepareCenterEntries(rows, new Date(at));
  const root = centerQueueModule.uploadCenterEntries({}, entries, 'parts', at);
  const manufacturerFile = '20261117_직배(안앤락) 모의.xlsx';
  centerQueueModule.createJobWithCenters(root, 'manual-center', { filename: manufacturerFile, sourceSystem: '안앤락', status: 'READY',
    selectedSheet: '발주', sourceWorkbook: { filename: manufacturerFile, sheets: [{ name: '발주', state: 'visible', rowCount: 2, headers: [] }] },
    rows: [{ lineNo: 2, sourceSheet: '발주', sourceSystem: '안앤락', productName: model, quantity: '1', status: 'READY', recipientName: '모의인', address: '가상시 모의로 1', recipientPhone: '01000000000' }] }, at, { autoMerge: true });
  const app = await screen({ centerQueue: root['center-queue'] });
  app.saved.push(root.jobs['manual-center']); app.render();
  await app.context.screenActions.loadJobs();
  const html = renderToStaticMarkup(app.render());
  assert.match(html, /오늘 업체별 발주/); assert.doesNotMatch(html, /센터 발주 대기열/);
  await app.context.screenActions.markVendorOrderDone(app.saved[0]); app.render();
  assert.equal(app.saved[0].status, 'COMPLETED');
  assert.equal(root['center-queue'].entries[entries[0].id].state, 'COMPLETED');
  await app.context.screenActions.undoVendorOrderDone(app.saved[0]); app.render();
  assert.equal(app.saved[0].status, 'READY');
  assert.equal(root['center-queue'].entries[entries[0].id].state, 'RESERVED');
  assert.equal(root['center-queue'].entries[entries[0].id].jobId, 'manual-center');
  app.elements(app.render()).find(node => node.type === 'button' && React.Children.toArray(node.props.children).includes('주문 관리')).props.onClick();
  await app.context.screenActions.openJob('manual-center');
  assert.equal(app.button(app.render(), '금액 확인').props.disabled, true);
  const writes = app.writes.length;
  await app.context.screenActions.queueExecution();
  assert.match(renderToStaticMarkup(app.render()), /자동 금액 확인 대상이 아닙니다/);
  await app.context.screenActions.queueFinalSubmission('모의 승인');
  assert.equal(app.writes.length, writes);
});

test('센터 업로드는 수취인 공란을 허용하고 미정 부품을 별도 보류 작업으로 저장·표시·실행 차단한다', async () => {
  const app = await screen(); app.render();
  const book = new ExcelJS.Workbook();
  book.addWorksheet('발주').addRows([
    ['주문번호', '납품처', '납품처전화번호', '품명', '주문수량', '비고(내역)'],
    ['', '가상시 모의로 1 /', '01000000000', 'BFSH10', 1, '가상 비고'],
    ['', '가상시 모의로 1 /', '01000000000', '모의 브레이크 캡', 30, '가상지사 원문 비고'],
    ['', '가상시 모의로 1 / 가상센터', '01000000000', '모의 발걸이띠', 5, '가상 비고'],
  ]);
  await app.context.screenActions.handleFile(new File([await book.xlsx.writeBuffer()], '20261116_직배(가상센터) 모의.xlsx'));
  app.render();
  await app.context.screenActions.saveJob();
  assert.equal(app.saved.length, 2);
  const normal = app.saved.find(value => value.orderKind === 'STANDARD');
  const parts = app.saved.find(value => value.orderKind === classification.PARTS_ORDER_KIND);
  assert.equal(normal.totalRows, 1);
  assert.equal(normal.rows[0].status, 'READY');
  assert.equal(normal.rows[0].recipientName, '가상센터');
  assert.equal(normal.rows[0].centerOrder, true);
  assert.equal(parts.totalRows, 2);
  assert.equal(parts.status, 'HOLD');
  assert.equal(parts.readyRows, 0);
  assert.equal(parts.holdRows, 2);
  assert.equal(parts.rows[0].memo, '가상지사 원문 비고');
  assert.equal(parts.rows[0].sourceFile, '20261116_직배(가상센터) 모의.xlsx');
  assert.equal(parts.sourceSystem, classification.PARTS_ORDER_LABEL);
  app.render();
  await app.context.screenActions.queueExecution();
  await app.context.screenActions.queueExecution(true);
  await app.context.screenActions.queueFinalSubmission('모의승인');
  assert.equal(app.writes.length, 0);
  const tree = app.render();
  assert.equal(app.button(tree, '금액 확인').props.disabled, true);
  assert.ok(renderToStaticMarkup(tree).includes('aria-label="부품 주문(발주처 미정)"'));
  const markup = renderToStaticMarkup(React.createElement(app.context.OrderTable, { rows: parts.rows }));
  assert.ok(markup.includes('센터 발주(수취인: 가상지사)'));
  assert.ok(markup.includes('파일명에 센터·지사 포함'));
});

test('미정 부품 작업이 잘못 큐에 들어와도 워커는 외부 준비를 호출하지 않는다', async () => {
  const filename = '20261116_직배(가상센터) 모의.xlsx';
  const jobs = { parts: { id: 'parts', filename, orderKind: classification.PARTS_ORDER_KIND, sourceSystem: classification.PARTS_ORDER_LABEL,
    status: 'QUEUED', selectedSheet: '발주', sourceWorkbook: { filename, sheets: [{ name: '발주', state: 'visible' }] },
    rows: [{ lineNo: 2, sourceSheet: '발주', productName: '모의 부품', quantity: 1, status: 'HOLD' }] } };
  const worker = await workerHarness(jobs, {}, () => assert.fail('부품 외부 준비 금지'));
  await worker.run();
  assert.equal(jobs.parts.report.canSubmit, false);
  assert.equal(jobs.parts.report.holdRows, 1);
  assert.ok(jobs.parts.report.details[0].reason.includes(classification.PARTS_ORDER_LABEL));
});

test('실제 엑셀 업로드는 공용 규칙으로 이름을 나누고 모호한 행을 저장·표시·워커까지 보류한다', async () => {
  for (const vendor of ['보필', 'THKC']) {
    const app = await screen(); app.render();
    const book = new ExcelJS.Workbook();
    const destinations = ['가상시 모의로 1_모의인', '가상시 모의로 1/모의인',
      '가상시 모의로 1 /모의인', '가상시 모의로 1/ 모의인', '가상시 모의로 1 / 모의인',
      '가상시 모의로 1, 모의인', '가상시 모의로 1 모의인',
      '가상시 모의로 1 101동/102호 /모의인', '가상시 모의로 1 101동/102호',
      '가상시 모의로 1', '가상시 모의로 1 /가상재가복지센터',
      '가상시 모의로 1/모의인D', '가상시 모의로 1_모의인D',
      '가상시 모의로 1, 모의인d', '가상시 모의로 1_MHD',
      '\t"가상시 모의로 1/(주)가상센터 대표님 h"\t',
      '가상시 모의로 1/모의인(가나림)', '가상시 모의로 1/MOCK PERSON',
      '가상시 모의로 1/모의인ㆍ가나림', '가상시 모의로 1/가', '가상시 모의로 1/모*인',
      '가상시 모의로 1/', '가상시 모의로 1/302호', `가상시 모의로 1/${'가'.repeat(21)}`];
    book.addWorksheet('발주').addRows([
      ['주문번호', '납품처', '납품처전화번호', '품명', '주문수량', '비고(내역)'],
      ...destinations.map((destination, i) => ['TEST-' + i, destination, '01000000000',
        vendor === '보필' ? 'BFSH10' : 'DYJ-03', 1, '모의 비고'])]);
    await app.context.screenActions.handleFile(new File([await book.xlsx.writeBuffer()], `20261116_직배(${vendor}) 모의.xlsx`));
    app.render();
    await app.context.screenActions.saveJob();
    const saved = app.saved[0];
    assert.equal(saved.rows.length, destinations.length);
    const vendorId = vendor === '보필' ? 'bofeel' : 'eroum';
    saved.rows.forEach((row, i) => {
      const expected = splitDestination(destinations[i], vendorId);
      const analysis = analyzeDestination(destinations[i], vendorId);
      assert.equal(row.destination, destinations[i]);
      assert.deepEqual(Array.from(row.normalizationNotes), analysis.normalizationNotes);
      assert.equal(row.recipientName, expected?.name ?? '', `${vendor} ${i}`);
      assert.equal(row.address, expected?.address ?? destinations[i]);
      assert.equal(row.status, expected ? 'READY' : 'HOLD');
      assert.equal(row.reason, analysis.reason);
      assert.equal(row.memo, '모의 비고');
    });
    assert.equal(saved.holdRows, 5);
    assert.equal(saved.failedRows, 0);
    // 보류 행이 있으면 보필도 금액 확인을 자동으로 시작하지 않고 사유를 안내한다.
    assert.equal(app.writes.length, 0);
    assert.equal(saved.status, 'HOLD');
    if (vendor === '보필') assert.match(renderToStaticMarkup(app.render()), /보류 5건·실패 0건이 있어 금액 확인을 자동으로 시작하지 않았습니다/);
    const html = renderToStaticMarkup(React.createElement(app.context.OrderTable, { rows: saved.rows }));
    assert.match(html, /납품처에서 수취인 이름을 확정할 수 없음/);
    const held = saved.rows.filter(row => row.status === 'HOLD');
    const result = await prepareHttpJob({ ...saved, rows: held }, { runVendor: () => assert.fail('사이트 접근 금지') });
    for (const detail of result.details) {
      assert.ok(held.some(row => row.reason === detail.reason), detail.reason);
      const source = held.find(row => row.lineNo === detail.lineNo);
      assert.deepEqual(Array.from(detail.normalizationNotes), Array.from(source.normalizationNotes));
    }
  }
});

test('실제 업로드 핸들러는 두 시트 선택 전 저장을 막고 선택한 두 번째 시트만 저장한다', async () => {
  const app = await screen(); app.render();
  await app.context.screenActions.handleFile(await file([['원본'], ['추가', 'visible', 9], ['숨김', 'hidden']]));
  let tree = app.render();
  assert.equal(app.button(tree, '클라우드 저장').props.disabled, true);
  await app.context.screenActions.saveJob();
  assert.equal(app.saved.length, 0);
  const picker = app.picker(tree);
  assert.equal(picker.props.selectedSheet, '');
  assert.equal(picker.props.source.sheets.length, 3);
  picker.props.onSelect('추가');
  tree = app.render();
  assert.equal(app.button(tree, '클라우드 저장').props.disabled, false);
  await app.context.screenActions.saveJob();
  assert.equal(app.saved.length, 1);
  assert.equal(app.saved[0].selectedSheet, '추가');
  assert.equal(app.saved[0].rows.length, 1);
  assert.equal(app.saved[0].rows[0].sourceSheet, '추가');
  assert.equal(app.saved[0].rows[0].quantity, '9');
  assert.equal(app.saved[0].rows[0].memo, '모의 비고');
  // 선택한 시트로 저장한 보필 작업만 금액 확인을 자동 등록한다.
  assert.equal(app.writes.length, 1);
  assert.equal(app.writes[0][0], app.saved[0].id);
});

test('실제 핸들러는 단일 보이는 시트를 자동 선택하고 다시 미선택하면 기존 행·저장 가능 상태를 비운다', async () => {
  const app = await screen(); app.render();
  await app.context.screenActions.handleFile(await file([['숨김', 'hidden'], ['발주']]));
  let tree = app.render();
  assert.equal(app.picker(tree).props.selectedSheet, '발주');
  assert.equal(app.button(tree, '클라우드 저장').props.disabled, false);
  app.picker(tree).props.onSelect('');
  tree = app.render();
  assert.equal(app.button(tree, '클라우드 저장').props.disabled, true);
  await app.context.screenActions.saveJob();
  assert.equal(app.saved.length, 0);
});

test('시트 정보 없는 기존 작업은 화면 준비 버튼과 핸들러에서 모두 막는다', async () => {
  const app = await screen(); app.render();
  await app.context.screenActions.handleFile(await file([['발주']])); app.render();
  app.saved.push({ id: 'legacy', filename: '20261112_모의.xlsx', sourceSystem: '보필', status: 'READY',
    rows: [], totalRows: 0, readyRows: 0, holdRows: 0, failedRows: 0 });
  await app.context.screenActions.openJob('legacy');
  const tree = app.render();
  assert.equal(app.button(tree, '금액 확인').props.disabled, true);
  await app.context.screenActions.queueExecution();
  assert.equal(app.writes.length, 0);
});

test('우편번호의 애매한 복수 결과 사유와 특이사항을 실제 운영 결과 패널에 표시한다', async () => {
  const app = await screen();
  const filename = '20261112_모의.xlsx';
  const item = { roadAddress: '서울 모의구 가상로 1', groundAddress: '서울 모의구 가상동 1', zoneCode: '00000' };
  const job = { filename, selectedSheet: '발주', sourceSystem: '보필', status: 'HOLD',
    sourceWorkbook: { filename, sheets: [{ name: '발주', state: 'visible' }] }, rows: [{
      lineNo: 2, sourceSheet: '발주', sourceSystem: '보필', productName: 'BFSH10', quantity: 1,
      recipientName: '모의인', recipientPhone: '01000000000', address: item.roadAddress, zipcode: '',
      postcodeSearchResponse: { resultData: { codeData: { code: '0' }, addressData: [item, { ...item, zoneCode: '00001' }] } } }] };
  const result = await prepareHttpJob(job, { runVendor: async () => assert.fail('사이트 접근 금지') });
  job.report = { ...result, totalRows: 1, successRows: 0, failedRows: 0, holdRows: 1, finishedAt: new Date().toISOString(), transport: 'HTTP' };
  const html = renderToStaticMarkup(React.createElement(app.context.WorkerReviewPanel, { job, loading: false, onDecision: () => {}, onFinalSubmit: () => assert.fail('제출 금지') }));
  assert.match(html, /특이사항: 우편번호 보류/);
  assert.match(html, /일치하는 결과가 2건 이상/);
  assert.match(html, /보류/);
});

test('금액 확인 화면은 발주서를 대조하고 묶음 총액을 한 번만 표시한다', async () => {
  const app = await screen();
  const reason = '검증 완료. 결제금액 1006000원, 배송비 0원.';
  const job = { sourceSystem: '보필', status: 'HOLD', rows: [
    { lineNo: 8, orderId: '가상주문B', recipientName: '가상수취인', recipientPhone: '01000000000', address: '가상시 모의로 1', addressDetail: '가상동 2호', productName: '가상품목B', option: '모의색상B', quantity: '2', memo: '모의 메모', destination: '가상납품처' },
    { lineNo: 3, orderId: '가상주문A', productName: '가상품목A', quantity: '1' },
  ], report: { totalRows: 3, successRows: 2, holdRows: 1, failedRows: 0, finishedAt: new Date().toISOString(), details: [
    { lineNo: 3, status: 'READY', vendor: 'bofeel', orderGroup: 1, reason, productId: 'TEST-A', optionName: '모의확정A', postcodeDecision: '가상 우편번호 확정' },
    { lineNo: 8, status: 'HOLD', vendor: 'bofeel', orderGroup: 1, reason, productId: 'TEST-B', optionName: '모의확정B', unitPrice: 5000, quantity: 2 },
    { lineNo: 10, status: 'READY', reason: '개별 확인' },
  ] } };
  const snapshot = JSON.stringify(job);
  const html = renderToStaticMarkup(React.createElement(app.context.WorkerReviewPanel, { job, loading: false, onDecision: () => {}, onFinalSubmit: () => assert.fail('제출 금지') }));
  // 접힌 "상세 보기"에는 원문 사유가 그대로 남는다. 보이는 영역에서만 총액이 한 번 나와야 한다.
  const visible = html.replace(/<details[\s\S]*?<\/details>/g, '');
  assert.equal((visible.match(/배송지 묶음 1/g) || []).length, 1);
  assert.equal((visible.match(/결제금액 1,006,000원/g) || []).length, 1);
  assert.equal((visible.match(/배송비 없음/g) || []).length, 1);
  assert.doesNotMatch(visible, /1006000원|배송비 0원/);
  assert.equal((html.match(/결제금액 1006000원, 배송비 0원/g) || []).length, 2, '원문 사유는 상세 보기에 보존');
  assert.match(html, /배송지 묶음 1<\/h4><span[^>]*>보류<\/span>/);
  for (const text of ['가상주문B', '가상수취인', '01000000000', '가상동 2호', '가상품목B', '모의색상B', '모의 메모', '가상납품처', 'TEST-B', '모의확정B', '가상 우편번호 확정', '10,000원', '개별 확인']) assert.ok(html.includes(text), text);
  assert.equal((html.match(/상품 금액/g) || []).length, 1);
  assert.equal(JSON.stringify(job), snapshot);
});

test('주문하기는 승인 코드·최신 정상 보필 결과만 허용하며 검토 저장 실패 뒤 제출하지 않는다', async () => {
  const fixture = () => ({ id: 'two-step', filename: '모의.xlsx', sourceSystem: '보필', status: 'AWAITING_REVIEW',
    selectedSheet: '발주', sourceWorkbook: { filename: '모의.xlsx', sheets: [{ name: '발주', state: 'visible' }] },
    rows: [{ lineNo: 2, sourceSheet: '발주', sourceSystem: '보필', productName: 'BFSH10', quantity: '1', status: 'READY' }],
    report: { totalRows: 1, successRows: 1, failedRows: 0, holdRows: 0, canSubmit: true, transport: 'HTTP',
      finishedAt: new Date().toISOString(), details: [{ lineNo: 2, status: 'READY', reason: '모의 확인', settlePrice: 53000, deliveryCharge: 3000 }] } });
  const cases = [
    ['승인 코드', job => job, ''],
    ['보류', job => ({ ...job, report: { ...job.report, holdRows: 1 } })],
    ['실패', job => ({ ...job, report: { ...job.report, failedRows: 1 } })],
    ['행별 보류', job => ({ ...job, report: { ...job.report, details: [{ lineNo: 2, status: 'HOLD', reason: '모의 보류' }] } })],
    ['오래된 결과', job => ({ ...job, report: { ...job.report, finishedAt: '2000-01-01T00:00:00Z' } })],
    ['미완료', job => ({ ...job, report: { ...job.report, canSubmit: false } })],
    ['이로움', job => ({ ...job, sourceSystem: '이로움' })],
    ['처리 중', job => ({ ...job, status: 'SUBMIT_QUEUED' })],
    ['보류 작업', job => ({ ...job, status: 'HOLD' })],
    // 1단계 결제금액·배송비가 없는 이전 형식 결과는 승인 증명에 금액을 묶을 수 없어 주문하지 않는다.
    ['금액 없음', job => ({ ...job, report: { ...job.report, details: [{ lineNo: 2, status: 'READY', reason: '모의 확인' }] } })],
  ];
  for (const [name, change, code = '모의승인'] of cases) {
    const app = await screen(); app.render(); app.saved.push(change(fixture()));
    await app.context.screenActions.openJob('two-step'); app.render();
    await app.context.screenActions.queueFinalSubmission(code);
    assert.equal(app.writes.length, 0, name);
  }
  const app = await screen({ rejectPatch: patch => patch.status === 'REVIEWED' });
  app.render(); app.saved.push(fixture());
  await app.context.screenActions.openJob('two-step'); app.render();
  await app.context.screenActions.queueFinalSubmission('모의승인');
  assert.equal(app.saved[0].status, 'AWAITING_REVIEW');
  assert.deepEqual(app.writes.map(([, patch]) => patch.status), ['REVIEWED']);
  const html = renderToStaticMarkup(React.createElement(app.context.WorkerReviewPanel, {
    job: { ...fixture(), report: { ...fixture().report, holdRows: 1 } }, loading: false, onDecision: () => {}, onFinalSubmit: () => {} }));
  assert.match(html, /보류 1건·실패 0건이 있어 주문할 수 없습니다/);
  assert.doesNotMatch(html, /2단계 · 주문하기/);
});

test('이로움 한 행도 월 마감 정산·설치비·도서산간비가 확인된 보고서로 검토 수락과 주문 확정이 된다', async () => {
  const app=await screen();app.render();
  const value={ id:'eroum-confirm',filename:'모의.xlsx',sourceSystem:'이로움',status:'AWAITING_REVIEW',
    selectedSheet:'발주',sourceWorkbook:{filename:'모의.xlsx',sheets:[{name:'발주',state:'visible'}]},
    rows:[{lineNo:1,sourceSheet:'발주',sourceSystem:'이로움',productName:'DYJ-03',quantity:1,status:'READY'}],
    report:{totalRows:1,successRows:1,failedRows:0,holdRows:0,canSubmit:true,transport:'HTTP',finishedAt:new Date().toISOString(),
      details:[{lineNo:1,vendor:'eroum',status:'READY',reason:'결제: 월 마감 정산, 설치비 0원, 도서산간비 0원',
        settlePrice:100,deliveryCharge:0,paymentMethod:'월 마감 정산',installationCharge:0,remoteAreaCharge:0}]} };
  app.saved.push(value);await app.context.screenActions.openJob(value.id);app.render();
  await app.context.screenActions.queueFinalSubmission('모의승인');
  assert.deepEqual(app.writes.map(([,patch])=>patch.status),['REVIEWED','SUBMIT_QUEUED']);
  assert.equal(app.saved[0].dashboardReview.finalSubmissionApproved,true);
});

test('이로움 접수 결과의 상세 옵션 미확인 사유를 운영 화면에 표시한다', async () => {
  const app=await screen();
  const reason='HTTP 주문 접수 번호를 확인했습니다. 옵션은 상세 화면에 표시되지 않아 확인하지 못함';
  const value={id:'mock-notice',sourceSystem:'이로움',status:'COMPLETED',rows:[{lineNo:1,productName:'합성 상품',quantity:1}],
    report:{totalRows:1,successRows:1,holdRows:0,failedRows:0,submittedRows:1,details:[{lineNo:1,status:'READY',submissionState:'SUBMITTED',reason}]}};
  const html=renderToStaticMarkup(React.createElement(app.context.WorkerReviewPanel,{job:value,loading:false,onDecision:()=>{},onFinalSubmit:()=>{}}));
  assert.match(html,/옵션은 상세 화면에 표시되지 않아 확인하지 못함/);
});

test('보필 1주문은 금액 확인→주문하기 한 번으로 검토·내용 승인→모의 HTTP 제출→원장·주문번호 기록을 끝까지 거친다', async () => {
  const app = await screen(); app.render();
  const filename = '20261113_보필_모의.xlsx';
  const id = 'bofeel-e2e';
  app.saved.push({ id, filename, selectedSheet: '발주', sourceSystem: '보필', status: 'READY',
    totalRows: 1, readyRows: 1, failedRows: 0, holdRows: 0,
    sourceWorkbook: { filename, sheets: [{ name: '발주', state: 'visible' }] }, rows: [{
      lineNo: 2, sourceSheet: '발주', sourceSystem: '보필', productName: 'BFSH10', quantity: 2, expectedPrice: '10',
      recipientName: '모의인', recipientPhone: '01000000000', address: '서울 모의구 가상로 1', zipcode: '', memo: '모의 비고', status: 'READY' }] });
  const key = 'mock-approval-key-12345';
  const runtime = 'C:/Users/woori/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe';
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT,
    B2B_HTTP_PYTHON: process.env.B2B_HTTP_TEST_PYTHON || (existsSync(runtime) ? runtime : 'python3'),
    ENABLE_B2B_HTTP_CART: 'true', ENABLE_B2B_HTTP_SUBMIT: 'true', B2B_HTTP_SUBMIT_VENDORS: 'bofeel',
    BOFEEL_LOGIN_ID: 'mock-user', BOFEEL_LOGIN_PASSWORD: 'mock-password',
    FINAL_SUBMISSION_APPROVAL_KEY: key, B2B_SUBMISSION_LEDGER_KEY: 'mock-ledger-key-'.repeat(4),
    GITHUB_TOKEN: 'mock-token', GITHUB_REPOSITORY: 'mock/repo' };
  let lookups = 0, posts = 0;
  const runVendor = (vendor, groups, options) => runQueueVendor(vendor, groups, { ...options, timeoutMs: 10_000,
    spawn: (command, args, childOptions) => {
      assert.equal(vendor, 'bofeel');
      const fixture = new URL('../worker/order-runner/test_helpers/bofeel_queue_mock.py', import.meta.url);
      const child = spawn(command, ['-B', '-X', 'utf8', fileURLToPath(fixture)], childOptions);
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk, ...rest) => {
        if (JSON.parse(chunk).submit === true) posts++;
        return write(chunk, ...rest);
      };
      return child;
    } });
  // 워커가 전달하는 실제 원장·행 잠금·저장 콜백까지 그대로 연결한다.
  const worker = await workerHarness({ [id]: app.saved[0] }, env, (job, callbacks) =>
    prepareHttpJob(job, { env, runVendor, ...callbacks, lookupPostcodes: async keywords => {
      lookups++; assert.deepEqual(keywords, ['서울특별시 모의구 가상로 1']);
      return [{ resultData: { codeData: { code: '0' }, addressData: [{
        roadAddress: '서울 모의구 가상로 1', groundAddress: '서울 모의구 가상동 1', zoneCode: '00000' }] } }];
    } }));
  await app.context.screenActions.openJob(id); app.render();
  await app.context.screenActions.queueExecution();
  assert.equal(app.saved[0].status, 'QUEUED');
  // 예약 실행은 없다. 즉시실행기가 운영 페이지의 요청을 보고 이 작업 ID 하나로만 워커 실행을 요청한다.
  const dispatcher = await dispatcherHarness({ jobs: () => Object.fromEntries(app.saved.map(job => [job.id, job])) });
  const dispatchWorker = jobId => {
    dispatcher.tick();
    assert.deepEqual(dispatcher.dispatches.at(-1), { ref: 'main', inputs: { job_id: jobId } });
    env.ORDER_JOB_ID = dispatcher.dispatches.at(-1).inputs.job_id;
  };
  dispatchWorker(id);
  await worker.run(); app.saved[0] = worker.jobs[id];
  assert.equal(worker.jobs[id].status, 'AWAITING_REVIEW', JSON.stringify(worker.jobs[id].report));
  assert.equal(posts, 0); assert.equal(lookups, 1); assert.deepEqual(worker.ledger, []);
  const prepareReport = structuredClone(worker.jobs[id].report);
  assert.equal(prepareReport.canSubmit, true);
  assert.match(prepareReport.details[0].postcodeDecision, /확정: 00000/);
  // 실제 Python 준비 경로가 1단계 결제금액·배송비를 숫자로 남겨 승인 증명에 묶을 수 있다.
  assert.ok(Number.isSafeInteger(prepareReport.details[0].settlePrice) && Number.isSafeInteger(prepareReport.details[0].deliveryCharge));
  assert.equal(worker.jobs[id].rows[0].postcodeSearchResponse.resultData.addressData[0].zoneCode, '00000');
  await app.context.screenActions.openJob(id); app.render();
  const panel = job => renderToStaticMarkup(React.createElement(app.context.WorkerReviewPanel, { job, loading: false, onDecision: () => {}, onFinalSubmit: () => {} }));
  assert.match(panel(app.saved[0]), /배송지 묶음 1/);
  assert.match(panel(app.saved[0]), /BFSH10/);
  assert.match(panel(app.saved[0]), /2단계 · 주문하기/);
  assert.doesNotMatch(panel(app.saved[0]), />검토 수락</);
  const writesBeforeApproval = app.writes.length;
  await app.context.screenActions.queueFinalSubmission(key);
  assert.deepEqual(app.writes.slice(writesBeforeApproval).map(([, patch]) => patch.status), ['REVIEWED', 'SUBMIT_QUEUED']);
  assert.equal(app.saved[0].status, 'SUBMIT_QUEUED');
  assert.equal(app.saved[0].dashboardReview.decision, 'ACCEPTED');
  assert.equal(app.saved[0].dashboardReview.finalSubmissionApproved, true);
  assert.equal(app.saved[0].dashboardReview.reviewedFromStatus, 'REVIEWED');
  assert.match(app.saved[0].dashboardReview.contentApprovalProof, /^[a-f0-9]{64}$/);
  dispatchWorker(id);
  await worker.run(); app.saved[0] = worker.jobs[id];
  assert.equal(app.saved[0].status, 'COMPLETED');
  assert.equal(app.saved[0].submission.rows[2].state, 'SUBMITTED');
  assert.equal(app.saved[0].report.details[0].orderNumber, '20261111000001');
  assert.match(panel(app.saved[0]), /주문번호 20261111000001/);
  assert.equal(worker.ledger.length, 2); assert.equal(posts, 1); assert.equal(lookups, 1);
  await worker.run(); assert.equal(posts, 1);

  // 새 작업 ID와 새 승인 증명도 같은 원본 행의 원장을 우회할 수 없다.
  const duplicate = { ...structuredClone(app.saved[0]), id: 'duplicate', status: 'REVIEWED', executionMode: 'PREPARE',
    report: prepareReport, submission: {}, dashboardReview: { decision: 'ACCEPTED', state: 'ACCEPTED' } };
  app.saved.push(duplicate); worker.jobs.duplicate = duplicate;
  await app.context.screenActions.openJob('duplicate'); app.render();
  await app.context.screenActions.queueFinalSubmission(key);
  dispatchWorker('duplicate');
  await worker.run();
  assert.equal(worker.jobs.duplicate.status, 'HOLD');
  assert.match(worker.jobs.duplicate.report.details[0].reason, /원장/);
  assert.equal(posts, 1);

  const locked = { ...structuredClone(duplicate), id: 'locked', status: 'REVIEWED', executionMode: 'PREPARE',
    report: { ...prepareReport, details: prepareReport.details.map(detail => ({ ...detail, lineNo: 3 })) },
    rows: duplicate.rows.map(row => ({ ...row, lineNo: 3 })), submission: { rows: { 3: { state: 'SUBMITTING' } } },
    dashboardReview: { decision: 'ACCEPTED', state: 'ACCEPTED' } };
  app.saved.push(locked); worker.jobs.locked = locked;
  await app.context.screenActions.openJob('locked'); app.render();
  await app.context.screenActions.queueFinalSubmission(key);
  dispatchWorker('locked');
  await worker.run();
  assert.equal(worker.jobs.locked.status, 'HOLD');
  assert.match(worker.jobs.locked.report.details[0].reason, /잠금/);
  assert.equal(posts, 1);
});

test('보필의 UNKNOWN과 워커 실패 결과는 예외 처리 메뉴와 상세에 표시된다', async () => {
  const app = await screen();
  const job = { id: 'unknown', filename: '모의.xlsx', sourceSystem: '보필', status: 'HOLD', failedRows: 0, holdRows: 0,
    report: { totalRows: 1, successRows: 0, failedRows: 0, holdRows: 1, finishedAt: new Date().toISOString(), transport: 'HTTP',
      details: [{ lineNo: 2, status: 'HOLD', reason: '제출 결과가 불명확합니다.', submissionState: 'UNKNOWN' }] } };
  const html = renderToStaticMarkup(React.createElement(app.context.ExceptionsPage, { jobs: [job], onOpenJob: () => {} }));
  assert.match(html, /모의.xlsx/); assert.match(html, /UNKNOWN/); assert.match(html, /보류 1건/);
  const detail = renderToStaticMarkup(React.createElement(app.context.WorkerReviewPanel, { job, loading: false, onDecision: () => {}, onFinalSubmit: () => {} }));
  assert.match(detail, /UNKNOWN/); assert.match(detail, /재시도 금지/);
  const failed = renderToStaticMarkup(React.createElement(app.context.ExceptionsPage, { jobs: [{ ...job, status: 'FAILED', report: undefined }], onOpenJob: () => {} }));
  assert.match(failed, /모의.xlsx/);
});

test('제출 응답 유실·시간 초과·비정상 종료는 실제 워커 저장부터 상세·예외 화면까지 UNKNOWN을 유지한다', async () => {
  for (const mode of ['timeout', 'close', 'stdin-error', 'malformed', 'before-submit']) {
    const app = await screen(); app.render();
    const filename = '20261113_보필_모의.xlsx', key = 'mock-approval-key-12345', id = 'unknown-' + mode;
    const report = { totalRows: 1, successRows: 1, failedRows: 0, holdRows: 0, canSubmit: true, transport: 'HTTP',
      finishedAt: new Date().toISOString(), details: [{ lineNo: 2, status: 'READY', reason: '모의 준비', settlePrice: 53000, deliveryCharge: 3000 }] };
    const job = { id, filename, selectedSheet: '발주', sourceSystem: '보필', status: 'REVIEWED', executionMode: 'PREPARE',
      totalRows: 1, readyRows: 1, failedRows: 0, holdRows: 0, report, dashboardReview: { decision: 'ACCEPTED', state: 'ACCEPTED' },
      sourceWorkbook: { filename, sheets: [{ name: '발주', state: 'visible' }] }, rows: [{
        lineNo: 2, sourceSheet: '발주', sourceSystem: '보필', productName: 'BFSH10', quantity: 1, zipcode: '00000',
        recipientName: '모의인', recipientPhone: '01000000000', address: '서울 모의구 가상로 1', memo: '', status: 'READY' }] };
    app.saved.push(job);
    const env = { ENABLE_B2B_HTTP_CART: 'true', ENABLE_B2B_HTTP_SUBMIT: 'true', B2B_HTTP_SUBMIT_VENDORS: 'bofeel',
      BOFEEL_LOGIN_ID: 'mock-user', BOFEEL_LOGIN_PASSWORD: 'mock-password', FINAL_SUBMISSION_APPROVAL_KEY: key,
      B2B_SUBMISSION_LEDGER_KEY: 'mock-ledger-key-'.repeat(4), GITHUB_TOKEN: 'mock-token', GITHUB_REPOSITORY: 'mock/repo' };
    let sends = 0;
    const spawn = () => {
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.stdin = new Writable({ write(chunk, encoding, done) {
        const command = JSON.parse(chunk);
        queueMicrotask(() => {
          if (command.groups) {
            if (mode === 'before-submit') return child.emit('close', 1);
            const rows = command.groups.flatMap(group => group.rows);
            child.stdout.write(JSON.stringify({ event: 'prepared', submissionReady: true, cartVerified: true,
              sourceKeys: rows.map(row => row.sourceKey), details: rows.map(row => ({ lineNo: row.lineNo, status: 'READY', reason: '모의 준비', settlePrice: 53000, deliveryCharge: 3000 })) }) + '\n');
          } else if (command.submit) {
            sends++;
            if (mode === 'close') child.emit('close', 1);
            if (mode === 'stdin-error') child.stdin.emit('error', new Error('모의 파이프 유실'));
            if (mode === 'malformed') child.stdout.write('모의 불명 응답\n');
          }
        }); done();
      } });
      child.stdin.on('finish', () => queueMicrotask(() => child.emit('close', 0)));
      child.kill = () => child.emit('close', 1);
      return child;
    };
    const worker = await workerHarness({ [id]: job }, env, (source, callbacks) => prepareHttpJob(source, { env, ...callbacks,
      runVendor: (vendor, groups, options) => runQueueVendor(vendor, groups, { ...options, spawn, timeoutMs: 20 }) }));
    await app.context.screenActions.openJob(id); app.render();
    await app.context.screenActions.queueFinalSubmission(key);
    await worker.run();
    const result = worker.jobs[id];
    assert.equal(result.status, 'HOLD', mode);
    assert.equal(result.report.canSubmit, false);
    assert.equal(sends, mode === 'before-submit' ? 0 : 1);
    const detailHtml = renderToStaticMarkup(React.createElement(app.context.WorkerReviewPanel, { job: result, loading: false, onDecision: () => {}, onFinalSubmit: () => {} }));
    const exceptionHtml = renderToStaticMarkup(React.createElement(app.context.ExceptionsPage, { jobs: [result], onOpenJob: () => {} }));
    if (mode === 'before-submit') {
      assert.equal(result.submission, undefined);
      assert.equal(result.report.details[0].submissionState, 'HOLD');
      assert.doesNotMatch(detailHtml, /UNKNOWN/);
    } else {
      assert.equal(result.submission.rows[2].state, 'UNKNOWN', mode);
      assert.equal(result.report.details[0].submissionState, 'UNKNOWN', mode);
      assert.match(result.report.details[0].reason, /재시도하지/);
      assert.match(detailHtml, /UNKNOWN/); assert.match(detailHtml, /재시도 금지/);
      assert.match(exceptionHtml, /UNKNOWN: 주문내역 확인 필요/);
    }
    await worker.run();
    assert.equal(sends, mode === 'before-submit' ? 0 : 1);
  }
});

async function vendorFile(name) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('발주').addRows([
    ['주문번호', '납품처', '납품처전화번호', '품명', '주문수량', '비고(내역)'],
    ['TEST', '가상시 모의로 1_모의인', '01000000000', 'BFSH10', 1, '모의 비고']]);
  return new File([await book.xlsx.writeBuffer()], name);
}
const vendorTarget = channel => {
  const entry = vendorBoardModule.boardEntries.find(item => item.channel === channel);
  return { key: entry.key, channel: entry.channel, vendor: entry.vendor, method: entry.method };
};

test('업체 카드로 올린 카톡 업체 발주서는 그 업체·회차로 저장되고 금액 확인 없이 사람 완료 표시로 현황판에 반영된다', async () => {
  const app = await screen(); app.render();
  const target = vendorTarget('선인케어');
  await app.context.screenActions.handleFile(await vendorFile('20261117_직배(선인케어) 모의.xlsx'), target);
  app.render();
  await app.context.screenActions.saveJob();
  assert.equal(app.saved.length, 1);
  const job = app.saved[0];
  assert.equal(job.sourceSystem, '선인케어');
  assert.equal(job.scheduleKey, target.key);
  assert.equal(job.rows[0].sourceSystem, '선인케어');
  assert.equal(job.rows[0].memo, '모의 비고');
  let tree = app.render();
  assert.equal(app.button(tree, '금액 확인').props.disabled, true);
  await app.context.screenActions.queueExecution();
  assert.equal(app.writes.length, 0);
  const before = vendorBoardModule.vendorBoard(app.saved).find(item => item.key === target.key);
  assert.equal(before.statusLabel, '진행 중');
  const actions = renderToStaticMarkup(React.createElement(app.context.VendorOrderActions, { job, loading: false, onNotice() {}, onMarkDone() {}, onUndoDone() {} }));
  assert.ok(actions.includes('aria-label="카톡 문구"'));
  assert.ok(actions.includes('비고: 모의 비고'));
  await app.context.screenActions.markVendorOrderDone(job);
  assert.equal(app.writes.length, 1);
  assert.equal(app.writes[0][1].status, 'COMPLETED');
  assert.equal(app.writes[0][1].vendorOrderDone.previousStatus, 'READY');
  const done = vendorBoardModule.vendorBoard(app.saved).find(item => item.key === target.key);
  assert.equal(done.statusLabel, '발주 완료');
  const overview = renderToStaticMarkup(React.createElement(app.context.OverviewPage, { jobs: app.saved, onOpenJob() {}, onOpenInventory() {}, onSelectVendor() {} }));
  assert.ok(overview.includes('aria-label="업체별 발주 현황"'));
  assert.ok(overview.includes('aria-label="선인케어 발주 완료"'));
  assert.ok(overview.includes('aria-label="보필 발주 전"'));
  assert.ok(overview.includes('role="checkbox"'));
  assert.ok(overview.includes('발주없음 표시'));
  assert.ok(!overview.includes('오늘 발주없음으로 표시할까요?'));
  assert.ok(overview.indexOf('보필 발주 전') < overview.indexOf('선인케어 발주 완료'));
  await app.context.screenActions.undoVendorOrderDone(app.saved[0]);
  assert.equal(app.writes[1][1].status, 'READY');
  assert.equal(vendorBoardModule.vendorBoard(app.saved).find(item => item.key === target.key).statusLabel, '진행 중');
});

test('업체 카드와 파일명의 업체가 다르면 미리보기·저장을 막고, 보필 카드는 파일명과 무관하게 보필 규칙과 금액 확인 자동 시작을 쓴다', async () => {
  const app = await screen(); app.render();
  await app.context.screenActions.handleFile(await vendorFile('20261117_직배(보필) 모의.xlsx'), vendorTarget('선인케어'));
  app.render();
  await app.context.screenActions.saveJob();
  assert.equal(app.saved.length, 0);

  const bofeel = await screen(); bofeel.render();
  await bofeel.context.screenActions.handleFile(await vendorFile('20261117_직배 모의.xlsx'), vendorTarget('보필'));
  bofeel.render();
  await bofeel.context.screenActions.saveJob();
  assert.equal(bofeel.saved.length, 1);
  assert.equal(bofeel.saved[0].sourceSystem, '보필');
  assert.equal(bofeel.saved[0].rows[0].customerName, '보필');
  assert.equal(bofeel.saved[0].scheduleKey, '보필|09:30');
  // 보필 카드 업로드도 저장 직후 금액 확인이 자동 등록되어 버튼은 처리 중 상태로 잠긴다.
  assert.equal(bofeel.saved[0].status, 'QUEUED');
  assert.equal(bofeel.writes.length, 1);
  const tree = bofeel.render();
  assert.equal(bofeel.button(tree, '금액 확인').props.disabled, true);
  await bofeel.context.screenActions.markVendorOrderDone(bofeel.saved[0]);
  assert.equal(bofeel.writes.length, 1);
});

test('보필 발주서는 저장 직후 금액 확인을 자동 등록하고, 이로움·저장 실패·재실행은 기존처럼 사람이 버튼으로 진행한다', async () => {
  const book = async (name, product) => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('발주').addRows([
      ['주문번호', '납품처', '납품처전화번호', '품명', '주문수량', '비고(내역)'],
      ['TEST', '가상시 모의로 1_모의인', '01000000000', product, 1, '모의 비고']]);
    return new File([await workbook.xlsx.writeBuffer()], name);
  };
  const statusText = app => renderToStaticMarkup(React.createElement('div', null, app.elements(app.render()).find(node => node.props?.role === 'status')));

  // 1) 보류·실패 없는 보필 작업: 수동 버튼과 같은 PREPARE 내용으로 한 번만 등록한다. 제출 요청은 만들지 않는다.
  const app = await screen(); app.render();
  await app.context.screenActions.handleFile(await book('20261215_직배(보필) 모의.xlsx', 'BFSH10'), vendorTarget('보필'));
  app.render();
  await app.context.screenActions.saveJob();
  assert.equal(app.saved.length, 1);
  assert.equal(app.writes.length, 1);
  const [id, patch] = app.writes[0];
  assert.equal(id, app.saved[0].id);
  assert.deepEqual(Object.keys(patch).sort(), ['dashboardReview', 'executionMode', 'scheduledPreparation', 'status', 'updatedAt']);
  assert.equal(patch.status, 'QUEUED');
  assert.equal(patch.executionMode, 'PREPARE');
  assert.equal(patch.scheduledPreparation, null);
  assert.deepEqual({ ...patch.dashboardReview, updatedAt: undefined }, { state: 'QUEUED', required: true, finalSubmissionApproved: false, updatedAt: undefined });
  assert.equal(app.saved[0].dashboardReview.finalSubmissionApproved, false);
  assert.match(statusText(app), /금액 확인을 자동으로 시작했습니다/);
  assert.doesNotMatch(statusText(app), /서버/);
  assert.equal(jobStageModule.jobStage(app.saved[0]).stage, 'PREPARING');
  let tree = app.render();
  assert.equal(app.button(tree, '금액 확인').props.disabled, true);
  // 상주 실행기는 자동 등록된 이 작업 하나만 준비 실행으로 가져간다.
  const dispatcher = await dispatcherHarness({ jobs: () => Object.fromEntries(app.saved.map(job => [job.id, job])) });
  dispatcher.tick();
  assert.deepEqual(dispatcher.dispatches.at(-1), { ref: 'main', inputs: { job_id: id } });

  // 준비 결과가 이미 있는 작업은 같은 버튼이 '금액 확인 다시 실행'으로 보이고 수동 재실행도 같은 내용을 쓴다.
  Object.assign(app.saved[0], { status: 'AWAITING_REVIEW', report: { totalRows: 1, successRows: 1, failedRows: 0, holdRows: 0, canSubmit: true, transport: 'HTTP', finishedAt: new Date().toISOString(), details: [{ lineNo: 2, status: 'READY', reason: '모의 준비' }] } });
  await app.context.screenActions.openJob(id);
  tree = app.render();
  assert.equal(app.button(tree, '금액 확인 다시 실행').props.disabled, false);
  await app.context.screenActions.queueExecution();
  assert.equal(app.writes.length, 2);
  assert.deepEqual(Object.keys(app.writes[1][1]).sort(), Object.keys(patch).sort());
  assert.equal(app.saved[0].status, 'QUEUED');
  assert.match(statusText(app), /금액 확인을 등록했습니다/);

  // 2) 이로움은 자동 등록하지 않고 지금처럼 '금액 확인 실행' 버튼을 눌러야 한다.
  const eroum = await screen(); eroum.render();
  await eroum.context.screenActions.handleFile(await book('20261215_직배(이로움) 모의.xlsx', 'DYJ-03'), vendorTarget('이로움'));
  eroum.render();
  await eroum.context.screenActions.saveJob();
  assert.equal(eroum.saved.length, 1);
  assert.equal(eroum.saved[0].status, 'READY');
  assert.equal(eroum.writes.length, 0);
  assert.doesNotMatch(statusText(eroum), /자동으로 시작/);
  tree = eroum.render();
  assert.equal(eroum.button(tree, '금액 확인 실행').props.disabled, false);

  // 준비 설정을 명시적으로 켠 이로움도 같은 PREPARE 패치를 쓰며 주문 승인은 만들지 않는다.
  const enabledEroum = await screen({ enableEroum: true }); enabledEroum.render();
  await enabledEroum.context.screenActions.handleFile(await book('20261215_직배(이로움) 모의.xlsx', 'DYJ-03'), vendorTarget('이로움'));
  enabledEroum.render();
  await enabledEroum.context.screenActions.saveJob();
  assert.equal(enabledEroum.writes.length, 1);
  assert.equal(enabledEroum.saved[0].status, 'QUEUED');
  assert.equal(enabledEroum.saved[0].executionMode, 'PREPARE');
  assert.equal(enabledEroum.saved[0].dashboardReview.finalSubmissionApproved, false);

  // 3) 자동 등록 저장이 실패해도 작업은 남고, 실패 사유와 버튼 안내를 보여 준다.
  const failing = await screen(); failing.render();
  // 화면 코드와 같은 실행 영역의 Error로 던져야 실제 브라우저처럼 사유가 전달된다.
  const ScreenError = vm.runInContext('Error', failing.context);
  failing.context.updateOrderJob = async () => { throw new ScreenError('모의 저장 오류'); };
  await failing.context.screenActions.handleFile(await book('20261215_직배(보필) 모의2.xlsx', 'BFSH10'), vendorTarget('보필'));
  failing.render();
  await failing.context.screenActions.saveJob();
  assert.equal(failing.saved.length, 1);
  assert.equal(failing.saved[0].status, 'READY');
  assert.match(statusText(failing), /금액 확인 자동 시작에 실패했습니다\(모의 저장 오류\)/);
  assert.equal(failing.button(failing.render(), '금액 확인 실행').props.disabled, false);

  // 4) 시트 정보가 없는 보필 작업 등 공통 검사에 걸리면 자동 판정도 사유를 돌려준다.
  const legacy = { id: 'legacy', filename: '20261215_모의.xlsx', sourceSystem: '보필', status: 'READY', holdRows: 0, failedRows: 0,
    rows: [{ lineNo: 2, sourceSystem: '보필', status: 'READY', productName: 'BFSH10' }] };
  assert.match(app.context.autoPrepareProblem(legacy), /자동으로 시작하지 않았습니다/);
  assert.match(app.context.autoPrepareProblem({ ...app.saved[0], status: 'READY', rows: [{ ...app.saved[0].rows[0], sourceSystem: '이로움' }] }), /다른 업체 행/);
  assert.match(app.context.autoPrepareProblem({ ...app.saved[0], status: 'READY', orderKind: 'UNASSIGNED_PARTS' }), /자동 준비·제출 대상이 아닙니다/);
  assert.equal(app.context.autoPrepareProblem({ ...eroum.saved[0] }), '금액 확인 자동 시작 대상 업체가 아닙니다.');
  assert.match(app.context.autoPrepareProblem({ ...app.saved[0], status: 'READY', failedRows: 0, rows: [{ ...app.saved[0].rows[0], status: 'FAILED' }] }), /실패 1건이 있어 금액 확인을 자동으로 시작하지 않았습니다/);

  // 5) 판정은 화면 미리보기가 아니라 저장 결과(센터 행 병합 후)를 기준으로 한다. 병합된 행이 보류면 자동 등록하지 않는다.
  const merged = await screen(); merged.render();
  merged.context.createOrderJob = async value => {
    const job = { ...value, id: 'merged', rows: [...value.rows, { ...value.rows[0], lineNo: 99, status: 'HOLD', reason: '모의 센터 보류' }], holdRows: 1, status: 'HOLD' };
    merged.saved.push(job); return job;
  };
  await merged.context.screenActions.handleFile(await book('20261215_직배(보필) 모의3.xlsx', 'BFSH10'), vendorTarget('보필'));
  merged.render();
  await merged.context.screenActions.saveJob();
  assert.equal(merged.saved.length, 1);
  assert.equal(merged.writes.length, 0);
  assert.match(statusText(merged), /보류 1건·실패 0건이 있어 금액 확인을 자동으로 시작하지 않았습니다/);
});

test('통합 현황은 오늘 작업을 다섯 단계 열로 보여 주고 보류·실패와 느린 금액 확인을 표시한다', async () => {
  const app = await screen();
  const now = Date.now();
  const at = minutes => new Date(now - minutes * 60000).toISOString();
  const mk = (id, status, extra = {}) => ({ id, filename: `${id}.xlsx`, sourceSystem: '보필', status, totalRows: 2, holdRows: 0, failedRows: 0, createdAt: at(5), updatedAt: at(1), ...extra });
  const jobs = [mk('wait', 'READY'), mk('prep', 'RUNNING', { updatedAt: at(45) }), mk('rev', 'AWAITING_REVIEW'), mk('bad', 'HOLD', { holdRows: 1 }), mk('conf', 'REVIEWED'), mk('fin', 'COMPLETED')];
  const html = renderToStaticMarkup(React.createElement(app.context.OverviewPage, { jobs, noOrders: [], onOpenJob() {}, onOpenInventory() {}, onSelectVendor() {}, onOpenRuns() {} }));
  for (const label of ['발주서 대기', '금액 확인', '사람 검토', '주문 확정', '완료']) assert.ok(html.includes(`aria-label="${label} 열"`), label);
  for (const label of ['전체', 'B2B몰', 'ERP', '메일', '카톡', '팩스']) assert.ok(html.includes(`>${label}</button>`), label);
  assert.ok(html.includes('aria-label="보류·실패 작업"'));
  assert.ok(html.includes('45분 경과'));
  assert.ok(html.includes('실행 기록 보기'));
  assert.ok(html.includes('마감 09:30'));
  assert.ok(html.includes('aria-label="bad.xlsx 상세 열기"'));
  assert.ok(html.indexOf('aria-label="보류·실패 작업"') < html.indexOf('aria-label="rev.xlsx 상세 열기"'));
  assert.ok(html.includes('aria-label="업체별 발주 현황"'));
});

test('구매 주문발주 양식은 주소를 우편번호·주소로 나누고, 이름이 불확실한 행만 보류하며, 기존 THKC 양식 경로를 바꾸지 않는다', async () => {
  // 합성 데이터만 사용한다. 실제 발주서는 저장소·시험에 넣지 않는다.
  const book = new ExcelJS.Workbook();
  book.addWorksheet('Sheet1').addRows([
    ['No', '주문일', '주문번호', '납품처', '납품처연락처', '주소', '상품명', '옵션', '수량', '메모'],
    [1, '2026-12-08', 'D26120800001', '가상인', '010-1234-5678', '(12345) 가상시 모의로 1 101동', '이동변기 BFMB20 / 블루', '', 2, ''],
    [2, '2026-12-08', 'D26120800002', '가상인(보조인)', '010-1234-5678', '(12345) 가상시 모의로 2', '이동변기 BFMB20', '블루', 1, ''],
    [3, '2026-12-08', 'D26120800003', '가상시센터', '010-1234-5678', '(12345) 가상시 모의로 3', '이동변기 BFMB20', '', 1, ''],
    [4, '2026-12-08', 'D26120800004', '가'.repeat(21), '010-1234-5678', '(12345) 가상시 모의로 4', '이동변기 BFMB20', '', 1, ''],
    [5, '2026-12-08', 'D26120800005', '가상인', '010-1234-5678', '(12345) 가상시 모의로 5', '이동변기 BFMB20 / 블루', '초록', 1, ''],
    [6, '2026-12-08', 'D26120800006', '가상인', '010-1234-5678', '(12345) 가상시 모의로 6', '이동변기 BFMB20 / 블루', '', 1, ''],
  ]);
  const file = new File([await book.xlsx.writeBuffer()], '20261208_구매 주문발주 모의.xlsx');
  const app = await screen(); app.render();
  await app.context.screenActions.handleFile(file, vendorTarget('보필'));
  app.render();
  await app.context.screenActions.saveJob();
  assert.ok(app.saved.length >= 1, '저장된 작업이 없음');
  const rows = app.saved.flatMap(job => job.rows);
  assert.equal(rows.length, 6);
  assert.equal(rows.every(row => row.sourceSystem === '보필'), true);
  assert.ok(app.saved.every(job => job.filename === file.name));
  const [ok, paren, center, long, mismatch, plain] = rows;
  assert.equal(ok.status, 'READY', ok.reason);
  assert.equal(ok.orderId, 'D26120800001');
  assert.equal(ok.recipientName, '가상인');
  assert.equal(ok.recipientPhone, '010-1234-5678');
  assert.equal(ok.zipcode, '12345');
  assert.equal(ok.address, '가상시 모의로 1 101동');
  assert.equal(ok.productName, '이동변기 BFMB20');
  assert.equal(ok.option, '블루');
  assert.equal(ok.quantity, '2');
  assert.equal(ok.customerName, '보필');
  assert.equal(ok.memo, '');
  assert.equal(paren.status, 'READY', paren.reason);
  assert.equal(paren.recipientName, '가상인(보조인)');
  assert.equal(center.status, 'READY', center.reason);
  assert.equal(center.recipientName, '가상시센터');
  assert.equal(long.status, 'HOLD');
  assert.match(long.reason, /20자/);
  assert.equal(mismatch.status, 'HOLD');
  assert.match(mismatch.reason, /옵션/);
  assert.equal(plain.status, 'READY');
  assert.equal(plain.option, '블루');
  assert.equal(plain.productName, '이동변기 BFMB20');
});

test('숨긴 메뉴는 왼쪽 메뉴와 순서 편집에서만 빠지고 통합 현황의 연결 화면은 그대로 열린다', async () => {
  const app = await screen();
  let editor;
  app.context.MenuOrderEditor = props => { editor = props; return null; };
  const nav = () => {
    const tree = app.render();
    app.elements(tree).filter(node => node.type === app.context.MenuOrderEditor).forEach(node => node.type(node.props));
    const menu = app.elements(tree).find(node => node.type === 'nav');
    return app.elements(menu).filter(node => node.type === 'button').map(node => node.props.children.at(-1));
  };
  assert.deepEqual(nav(), ['IMS 메일 발주', '통합 현황', '주문 관리', '시간표', '전체 일정', '실행 기록', '리포트']);
  assert.deepEqual(Array.from(editor.sections, section => section.id), ['ims-mail', 'overview', 'orders', 'schedule', 'calendar', 'runs', 'reports']);
  // 숨기기 전에 저장한 순서에 숨긴 메뉴가 들어 있어도 나머지 순서만 따른다.
  editor.onSaved({ sections: ['overview', 'orders', 'ims-mail', 'center-queue', 'inventory', 'schedule', 'channels', 'settings'], groups: [] });
  assert.deepEqual(nav(), ['통합 현황', '주문 관리', 'IMS 메일 발주', '시간표', '전체 일정', '실행 기록', '리포트']);
  app.elements(app.render()).find(node => node.type === 'button' && React.Children.toArray(node.props.children).includes('통합 현황')).props.onClick();
  app.elements(app.render()).find(node => node.type === app.context.OverviewPage).props.onOpenCenterQueue();
  assert.equal(app.elements(app.render()).find(node => node.type === 'h1').props.children, '센터 발주 대기열');
});
