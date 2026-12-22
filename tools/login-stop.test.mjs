import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

test('실제 다시 켜기 저장은 허용 계정 확인·현재 번호 1회·오래된 번호 거부', async () => {
  const source = readFileSync('lib/firebase-order-ops.ts', 'utf8');
  const ast = ts.createSourceFile('ops.ts', source, ts.ScriptTarget.Latest, true);
  const code = ast.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(ast)).join('\n').replace(/export /g, '');
  let writes = 0, allowed = true;
  let root = { 'login-guard': { id: '현재정지', paused: true, at: '2026-12-22', reason: 'stop_signal' } };
  const context = vm.createContext({
    allowedOperatorId: async () => { if (!allowed) throw Error('허용 계정 아님'); return '모의운영자'; },
    databaseRequest: async (path, init) => {
      if (init.method === 'PUT') { writes++; root = JSON.parse(init.body); return { ok: true, status: 200 }; }
      return { ok: true, headers: { get: () => '모의동시변경값' }, json: async () => structuredClone(root) };
    },
  });
  vm.runInContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  allowed = false; await assert.rejects(context.resumeLoginStop('현재정지')); assert.equal(writes, 0);
  allowed = true; await assert.rejects(context.resumeLoginStop('오래된정지')); assert.equal(writes, 0);
  await context.resumeLoginStop('현재정지'); assert.equal(writes, 1); assert.equal(root['login-guard'].resumeRequest.by, '모의운영자');
  await assert.rejects(context.resumeLoginStop('현재정지')); assert.equal(writes, 1);
});

test('실제 운영 알림은 고정 한국어 사유·시각·조치를 표시하고 확인 취소 시 재개하지 않는다', async () => {
  const source = readFileSync('app/order-ops-app.tsx', 'utf8');
  const ast = ts.createSourceFile('ops.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let banner;
  function visit(node) {
    if (ts.isJsxElement(node) && node.openingElement.getText(ast).includes('role="alert"') && node.getText(ast).includes('보필 자동 주문이 멈췄습니다')) banner = node.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast); assert.ok(banner);
  let confirmed = false, requested = [], busy = false;
  const context = vm.createContext({ React, loginStop: { id: '현재정지', paused: true, at: '2026-12-22T00:00:00Z', reason: '서버원문-출력금지' },
    resumingLogin: false, formatDateTime: value => value, Button: 'button', window: { confirm: () => confirmed },
    resumeLoginStop: async id => requested.push(id), setResumingLogin: value => { busy = value; }, setMessage() {}, loadJobs: async () => {},
  });
  vm.runInContext(ts.transpileModule('globalThis.banner = (' + banner + ');', { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText, context);
  const html = renderToStaticMarkup(context.banner);
  assert.match(html, /로그인 결과를 확인할 수 없습니다/); assert.doesNotMatch(html, /서버원문-출력금지/);
  assert.match(html, /2026-12-22/); assert.match(html, /보필몰에 직접 로그인/); assert.match(html, /재시작할 필요가 없습니다/);
  const button = context.banner.props.children.find(child => child?.type === 'button');
  await button.props.onClick(); assert.deepEqual(requested, []);
  confirmed = true; await button.props.onClick(); assert.deepEqual(requested, ['현재정지']); assert.equal(busy, false);
});
