import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from '../admin/node_modules/typescript/lib/typescript.js';

async function loadOverview() {
  const source = ts.transpileModule(
    await readFile(new URL('../admin/src/lib/overview.ts', import.meta.url), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } },
  ).outputText;
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
}

test('overview resource modules stay aligned with the admin routes', async () => {
  const overview = await loadOverview();
  assert.deepEqual(overview.OVERVIEW_RESOURCES.map((item: { kind: string }) => item.kind), [
    'tool', 'source', 'effect', 'asset', 'platform',
  ]);
  assert.deepEqual(overview.OVERVIEW_RESOURCES.map((item: { route: string }) => item.route), [
    'tools', 'sources', 'effects', 'assets', 'platforms',
  ]);
});

test('overview completion share is a pure percentage', async () => {
  const overview = await loadOverview();
  assert.equal(overview.completionShare(0, 0), 0);
  assert.equal(overview.completionShare(3, 25), 10.7);
  assert.equal(overview.completionShare(8642, 1286), 87);
});

test('dashboard uses the single aggregate payload, not per-module list requests', async () => {
  const source = await readFile(new URL('../admin/src/screens/DashboardScreen.tsx', import.meta.url), 'utf8');
  assert.equal(source.includes('loadOverviewDetails'), false);
  assert.equal(source.includes('paymentOrders.list'), false);
  assert.equal(source.includes('resourcesApi.list'), false);
  assert.ok(source.includes('data.library.resources'));
  assert.ok(source.includes('data.payments'));
});
