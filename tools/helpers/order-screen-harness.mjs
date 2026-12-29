// 운영 화면(app/order-ops-app.tsx)의 실제 함수·핸들러를 가짜 저장소와 React 상태로 실행하는 공용 도구.
// tools/order-upload.test.mjs의 screen()을 이카운트 시험용으로 옮긴 사본이다(그 파일은 다른 작업이 함께 고치므로 건드리지 않는다).
// 브라우저·운영 DB 접근 없음.
// 실제 화면 함수·핸들러를 가짜 저장소와 React 상태로 실행한다. 브라우저·운영 DB 접근 없음.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { File } from 'node:buffer';
import { webcrypto } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import ExcelJS from 'exceljs';
import * as policy from '../../worker/order-runner/workbook-policy.mjs';
import * as schedule from '../../worker/order-runner/schedule.mjs';
import * as scheduleSettings from '../../worker/order-runner/schedule-settings.mjs';
import * as vendorBoardModule from '../../worker/order-runner/vendor-board.mjs';
import * as jobStageModule from '../../worker/order-runner/job-stage.mjs';
import * as jobSelectionModule from '../../worker/order-runner/job-selection.mjs';
import * as reviewDisplayModule from '../../worker/order-runner/review-display.mjs';
import * as centerQueueModule from '../../worker/order-runner/center-queue.mjs';
import * as recipientRetentionModule from '../../worker/order-runner/recipient-retention.mjs';
import { autoPreparationChannels } from '../../worker/order-runner/auto-preparation.mjs';
import supplierData from '../../worker/order-runner/data/supplier-map.json' with { type: 'json' };
import { splitDestination, analyzeDestination, centerOrderContext, DESTINATION_HOLD_REASON, RECIPIENT_MAX_LENGTH } from '../../worker/order-runner/b2b-destination.mjs';
import { submissionContent, approvalAmountProblem } from '../../worker/order-runner/order-approval.mjs';
import * as classification from '../../worker/order-runner/order-classification.mjs';

import * as ecountOrders from '../../worker/order-runner/ecount-orders.mjs';
import { analyzeEcountDestination } from '../../worker/order-runner/ecount-destination.mjs';
import ecountProductMap from '../../worker/order-runner/data/ecount-product-map.json' with { type: 'json' };

export async function screen({ centerQueue, rejectPatch, enableScheduling = false, enableEroum = false } = {}) {
  const source = await readFile(new URL('../../app/order-ops-app.tsx', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('screen.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let cursor = 0;
  const slots = [], saved = [], writes = [];
  const state = initial => {
    const index = cursor++;
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
    return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
  };
  const context = { React, ExcelJS, console, window: { crypto: webcrypto }, TextEncoder, autoPreparationChannels,
    process: { env: { NEXT_PUBLIC_ENABLE_ORDER_PREPARATION_SCHEDULING: String(enableScheduling), NEXT_PUBLIC_ENABLE_EROUM_HTTP_PREPARE: String(enableEroum) } }, ...policy, ...schedule, ...scheduleSettings, ...vendorBoardModule, ...jobStageModule, ...jobSelectionModule, ...reviewDisplayModule, ...recipientRetentionModule, ...classification, ...ecountOrders, ecountProductMap, analyzeEcountDestination, splitDestination, analyzeDestination, centerOrderContext, DESTINATION_HOLD_REASON, RECIPIENT_MAX_LENGTH, submissionContent, approvalAmountProblem,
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
