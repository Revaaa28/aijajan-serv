'use strict';

/**
 * kite.test.js — the Kite layer: x402 quote parsing, policy-derived
 * spending-session plan, and the policy-gated payment flow. The core
 * claim under test: Kite can never spend past the policy engine —
 * BLOCK/ASK/kill-switch verdicts never reach the payment step, and
 * mock mode never claims a settlement happened.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createKiteClient, parsePaymentRequired, sessionPlan } = require('../src/kite');
const { DEFAULT_POLICY } = require('../src/policy');

const CTX = { policy: { ...DEFAULT_POLICY }, frozen: false, balance: 50, monthSpent: {} };

// x402 v1 402 body in the exact shape of the Kite seller guide example.
function quoteBody(amountRaw) {
  return {
    error: 'X-PAYMENT header is required',
    accepts: [{
      scheme: 'exact',
      network: 'base',
      maxAmountRequired: amountRaw,
      resource: 'https://api.example.com/weather',
      description: 'Weather API call',
      mimeType: 'application/json',
      payTo: '0x1111111111111111111111111111111111111111',
      maxTimeoutSeconds: 300,
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      extra: { name: 'USD Coin', version: '2' },
      merchantName: 'Example Weather',
    }],
    x402Version: 1,
  };
}

function fetch402(amountRaw) {
  return async () => ({ status: 402, json: async () => quoteBody(amountRaw) });
}

test('parsePaymentRequired converts USDC smallest units to USD', () => {
  const terms = parsePaymentRequired(quoteBody('1000000'));
  assert.equal(terms.priceUsd, 1);
  assert.equal(terms.network, 'base');
  assert.equal(terms.scheme, 'exact');
  assert.equal(parsePaymentRequired(quoteBody('250000')).priceUsd, 0.25);
});

test('parsePaymentRequired rejects unverifiable quotes', () => {
  assert.throws(() => parsePaymentRequired(null), /accepts/);
  assert.throws(() => parsePaymentRequired({ accepts: [] }), /accepts/);
  const badScheme = quoteBody('1000000');
  badScheme.accepts[0].scheme = 'upto';
  assert.throws(() => parsePaymentRequired(badScheme), /exact/);
  const badNetwork = quoteBody('1000000');
  badNetwork.accepts[0].network = 'dogechain';
  assert.throws(() => parsePaymentRequired(badNetwork), /supported network/);
  assert.throws(() => parsePaymentRequired(quoteBody('1.5')), /integer/);
  const noPayTo = quoteBody('1000000');
  delete noPayTo.accepts[0].payTo;
  assert.throws(() => parsePaymentRequired(noPayTo), /payTo/);
});

test('sessionPlan mirrors the owner policy into the kpass session envelope', () => {
  const plan = sessionPlan({ maxPerPurchase: 15, weeklyAllowance: 50 });
  assert.equal(plan.maxAmountPerTx, 15);
  assert.equal(plan.maxTotalAmount, 50);
  assert.deepEqual(plan.argv.slice(0, 2), ['session', 'create']);
  assert.ok(plan.argv.includes('--max-amount-per-tx'));
  assert.ok(plan.argv.includes('--assets'));
});

test('mock mode: ALLOWed quote is authorized but honestly not executed', async () => {
  const kite = createKiteClient({ env: {}, fetchImpl: fetch402('2000000') }); // $2
  assert.equal(kite.mode, 'mock');
  const result = await kite.payService('https://api.example.com/weather', CTX);
  assert.equal(result.outcome, 'authorized-mock');
  assert.equal(result.executed, false);
  assert.equal(result.verdict.decision, 'ALLOW');
  assert.match(result.note, /no payment was executed/);
});

test('policy BLOCK never reaches payment, even in live mode', async () => {
  let execCalls = 0;
  const kite = createKiteClient({
    env: { KITE_PASSPORT_ENABLED: '1' },
    fetchImpl: fetch402('100000000'), // $100, above the $40 ask ceiling
    execFileImpl: async () => { execCalls += 1; return { stdout: '{}' }; },
  });
  const result = await kite.payService('https://api.example.com/weather', { ...CTX, balance: 500 });
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.verdict.rule, 'above-max-ask');
  assert.equal(execCalls, 0);
});

test('ASK verdict stops before payment', async () => {
  let execCalls = 0;
  const kite = createKiteClient({
    env: { KITE_PASSPORT_ENABLED: '1' },
    fetchImpl: fetch402('20000000'), // $20: above $15 auto-allow, under $40
    execFileImpl: async () => { execCalls += 1; return { stdout: '{}' }; },
  });
  const result = await kite.payService('https://api.example.com/weather', CTX);
  assert.equal(result.outcome, 'ask');
  assert.equal(result.verdict.rule, 'ask-above-threshold');
  assert.equal(execCalls, 0);
});

test('kill switch blocks x402 payments too', async () => {
  const kite = createKiteClient({ env: {}, fetchImpl: fetch402('1000000') });
  const result = await kite.payService('https://api.example.com/weather', { ...CTX, frozen: true });
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.verdict.rule, 'kill-switch');
});

test('live mode executes via the official kpass session execute argv', async () => {
  const calls = [];
  const kite = createKiteClient({
    env: { KITE_PASSPORT_ENABLED: '1' },
    fetchImpl: fetch402('2000000'),
    execFileImpl: async (file, args) => {
      calls.push({ file, args });
      return { stdout: JSON.stringify({ status: 'paid', tx: '0xabc' }) };
    },
  });
  const result = await kite.payService('https://api.example.com/weather', CTX);
  assert.equal(result.outcome, 'paid');
  assert.equal(result.executed, true);
  assert.equal(result.receipt.tx, '0xabc');
  assert.deepEqual(calls, [{
    file: 'kpass',
    args: ['session', 'execute', '--url', 'https://api.example.com/weather', '--method', 'GET', '--output', 'json'],
  }]);
});

test('free service (HTTP 200) needs no payment and no verdict', async () => {
  const kite = createKiteClient({
    env: {},
    fetchImpl: async () => ({ status: 200, json: async () => ({ ok: true }) }),
  });
  const result = await kite.payService('https://api.example.com/free', CTX);
  assert.equal(result.outcome, 'free');
  assert.equal(result.executed, false);
});

test('non-402 error responses are refused, not paid', async () => {
  const kite = createKiteClient({
    env: {},
    fetchImpl: async () => ({ status: 500, json: async () => ({}) }),
  });
  await assert.rejects(() => kite.payService('https://api.example.com/broken', CTX), /HTTP 500/);
});
