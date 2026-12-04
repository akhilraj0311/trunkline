import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getWorkspace, todayIST } from '../src/store.js';
import { planWithGemini, setClientForTests } from '../src/orchestrator.js';
import { executeWrite, decideApproval } from '../src/tools.js';
import { planDemo } from '../src/demo.js';

function fakeResponse({ calls, text }) {
  const parts = calls ? calls.map((c) => ({ functionCall: c, thoughtSignature: 'sig' })) : [{ text }];
  return { functionCalls: calls, text, candidates: [{ content: { role: 'model', parts } }] };
}

test('Gemini tool loop: reads run, writes are proposed, then executed after yes', async () => {
  const ws = getWorkspace('test-gemini');
  const date = todayIST(3);
  const script = [
    { calls: [{ id: '1', name: 'lookup_site', args: { query: 'Site 14' } }, { id: '2', name: 'check_stock', args: { part: 'pump seal 40mm' } }] },
    { calls: [
      { id: '3', name: 'create_service_ticket', args: { site_id: 'S-14', issue: 'Seal leak', priority: 'high' } },
      { id: '4', name: 'raise_purchase_request', args: { sku: 'PSK-40', quantity: 1, source: 'WH-HYD', reason: 'x' } }, // no stock -> rejected
      { id: '5', name: 'raise_purchase_request', args: { sku: 'PSK-40', quantity: 1, source: 'WH-SEC', reason: 'x', for_site_id: 'S-14' } },
      { id: '6', name: 'book_visit', args: { site_id: 'S-14', date, slot: '09:00-11:00', purpose: 'Repair' } },
    ] },
    { text: '```json\n{"transcript":"site 14 lo leak","language":"Telugu","readback":"సరే, చేస్తాను. Okay?","readback_english":"Okay, shall I?"}\n```' },
  ];
  const seen = [];
  setClientForTests({ models: { generateContent: async (p) => { seen.push(p); return fakeResponse(script[seen.length - 1]); } } });
  const r = await planWithGemini(ws, { text: 'site 14 lo leak' });
  assert.equal(r.language, 'Telugu');
  assert.equal(r.actions.length, 3);
  assert.ok(r.trace.some((t) => t.kind === 'rejected'));
  // function responses are sent back with ids, and model turns keep thought signatures
  const last = seen.at(-1).contents;
  assert.equal(last[1].parts[0].thoughtSignature, 'sig');
  assert.equal(last.at(-1).parts[0].functionResponse.id, '3');
  const ctx = {};
  for (const a of r.actions) assert.ok(executeWrite(ws.data, a, ctx).ok);
  assert.equal(ws.data.tickets.length, 1);
  assert.equal(ws.data.inventory.find((p) => p.sku === 'PSK-40').stock['WH-SEC'], 2);
  setClientForTests(null);
});

test('Demo planner: purchase above limit needs approval and approval updates PR', () => {
  const ws = getWorkspace('test-demo');
  const r = planDemo(ws, { text: 'Site 31 VFD drive kharab, naya drive order karo, ticket banao, Sharma ji ko batao Monday ko aaunga' });
  assert.equal(r.actions.length, 4);
  const ctx = {};
  r.actions.forEach((a) => executeWrite(ws.data, a, ctx));
  const apr = ws.data.approvals[0];
  assert.equal(apr.status, 'pending');
  decideApproval(ws.data, apr.id, 'approve');
  assert.equal(ws.data.purchaseRequests[0].status, 'ordered');
});
