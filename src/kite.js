'use strict';

/**
 * kite.js — the Kite layer (Kite x SERV Builder Rewards, Dec 2026).
 *
 * Kite Agent Passport gives an agent an identity, a funded wallet, and
 * owner-approved spending sessions (budget, per-transaction limit, TTL);
 * the agent then pays x402 services on the owner's behalf.
 * Docs: https://docs.gokite.ai/passport and
 *       https://docs.gokite.ai/passport/payments
 *       https://docs.gokite.ai/passport/seller
 *
 * AIJajan already had the owner's rules; this layer connects them to
 * Kite's rails without weakening them:
 *
 *   1. Jaja requests a paid service. The service answers HTTP 402 with
 *      x402 payment terms (`accepts[]`, scheme "exact").
 *   2. The deterministic policy engine (policy.js) judges the quoted
 *      price against the owner's rules — ALLOW / ASK / BLOCK, rule
 *      cited. Kite never overrides the verdict; a BLOCK means the
 *      payment is not even attempted.
 *   3. Only on ALLOW does payment execute, via the official `kpass`
 *      CLI (`kpass session execute --url ... --method GET`), inside a
 *      spending session the owner approved with their passkey.
 *
 * The owner's policy also derives the spending-session request itself
 * (sessionPlan): per-transaction limit = the auto-allow ceiling, total
 * budget = the weekly allowance, so the Kite session envelope and the
 * policy engine can never disagree about what Jaja may spend alone.
 *
 * Modes mirror SERV_MOCK / PAYPAL_MOCK: unless KITE_PASSPORT_ENABLED=1
 * (and the `kpass` CLI is installed and signed in), the client runs in
 * mock mode — quotes and verdicts are real, but no payment is executed
 * and the result says so (`executed: false`). Mock mode never claims a
 * settlement happened. No secrets live in this repo: Passport auth is
 * the CLI's own passkey session, configured outside the app.
 */

const { execFile } = require('node:child_process');
const policyEngine = require('./policy');

// Chains Kite Agent Passport settles on (docs.gokite.ai/passport/seller).
// x402 v1 network names; v2 uses CAIP-2 ids (e.g. eip155:8453 for Base).
const SUPPORTED_NETWORKS = new Set([
  'base', 'polygon', 'avalanche', 'tempo', 'solana', 'robinhood', 'arc',
  'eip155:8453', 'eip155:137', 'eip155:43114',
]);

// USDC (the Passport settlement asset) has 6 decimals; x402 quotes
// maxAmountRequired in the asset's smallest unit.
const DEFAULT_ASSET_DECIMALS = 6;

function kiteError(message) {
  const err = new Error(message);
  err.code = 'KITE_X402';
  return err;
}

/**
 * Parse and validate an x402 402 response body (v1 shape, as documented
 * in the Kite seller guide). Returns the chosen payment terms — the
 * first `exact`-scheme entry on a Passport-supported network — with the
 * price converted to USD. Throws on anything unverifiable: a quote we
 * cannot parse is a quote Jaja must not pay.
 */
function parsePaymentRequired(body, { assetDecimals = DEFAULT_ASSET_DECIMALS } = {}) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.accepts) || body.accepts.length === 0) {
    throw kiteError('402 response carries no x402 accepts[] payment terms.');
  }
  const terms = body.accepts.find(
    (a) => a && a.scheme === 'exact' && SUPPORTED_NETWORKS.has(String(a.network || '').toLowerCase()),
  );
  if (!terms) {
    throw kiteError('No x402 "exact" payment option on a Kite Passport-supported network.');
  }
  const amountRaw = String(terms.maxAmountRequired ?? '');
  if (!/^\d+$/.test(amountRaw)) {
    throw kiteError(`x402 maxAmountRequired is not an integer amount: "${amountRaw}".`);
  }
  if (!terms.payTo || typeof terms.payTo !== 'string') {
    throw kiteError('x402 payment terms carry no payTo address.');
  }
  if (!terms.asset || typeof terms.asset !== 'string') {
    throw kiteError('x402 payment terms carry no asset contract.');
  }
  const priceUsd = Number(amountRaw) / 10 ** assetDecimals;
  return {
    scheme: terms.scheme,
    network: String(terms.network).toLowerCase(),
    asset: terms.asset,
    payTo: terms.payTo,
    amountRaw,
    priceUsd,
    resource: terms.resource || null,
    description: terms.description || null,
    merchantName: terms.merchantName || null,
    maxTimeoutSeconds: Number(terms.maxTimeoutSeconds) || null,
    x402Version: body.x402Version || 1,
  };
}

/**
 * Derive the Kite Passport spending-session request from the owner's
 * policy, so the session envelope mirrors the policy engine:
 * per-transaction limit = auto-allow ceiling, total = weekly allowance.
 * Returns the exact `kpass session create` argv from the official docs.
 */
function sessionPlan(policy, { taskSummary = 'AIJajan: pay for x402 services within owner rules', ttl = '24h' } = {}) {
  const p = { ...policyEngine.DEFAULT_POLICY, ...(policy || {}) };
  const maxPerTx = Number(p.maxPerPurchase);
  const maxTotal = Number(p.weeklyAllowance);
  return {
    taskSummary,
    maxAmountPerTx: maxPerTx,
    maxTotalAmount: maxTotal,
    ttl,
    assets: ['USDC'],
    argv: [
      'session', 'create',
      '--task-summary', taskSummary,
      '--max-amount-per-tx', String(maxPerTx),
      '--max-total-amount', String(maxTotal),
      '--ttl', ttl,
      '--assets', 'USDC',
      '--output', 'json',
    ],
  };
}

function defaultExecFile(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 120000 }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

/**
 * Create the Kite client. Live mode requires KITE_PASSPORT_ENABLED=1;
 * anything else is mock mode (real quotes + verdicts, no execution).
 * fetchImpl / execFileImpl are injectable for tests.
 */
function createKiteClient({ env = process.env, fetchImpl = fetch, execFileImpl = defaultExecFile } = {}) {
  const enabled = env.KITE_PASSPORT_ENABLED === '1';
  const mode = enabled ? 'live' : 'mock';
  const kpassBin = env.KITE_KPASS_BIN || 'kpass';
  const assetDecimals = Number(env.KITE_ASSET_DECIMALS) || DEFAULT_ASSET_DECIMALS;
  const identity = {
    agentId: env.KITE_AGENT_ID || null,
    agentName: env.KITE_AGENT_NAME || 'Jaja (AIJajan)',
  };

  /** Request a service and read its x402 terms. Never pays. */
  async function quoteService(url) {
    const res = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json' } });
    if (res.status === 200) {
      return { paid: false, free: true, status: 200, terms: null };
    }
    if (res.status !== 402) {
      throw kiteError(`Service answered HTTP ${res.status}, not an x402 402 quote.`);
    }
    let body = null;
    try { body = await res.json(); } catch { /* fall through to parse error */ }
    const terms = parsePaymentRequired(body, { assetDecimals });
    return { paid: false, free: false, status: 402, terms };
  }

  /**
   * The full policy-gated x402 purchase:
   * quote -> policy verdict -> execute only on ALLOW (live mode only).
   * ASK and BLOCK never reach the payment step. Mock mode stops after
   * the verdict and reports executed:false — no fake settlement.
   */
  async function payService(url, ctx) {
    const quote = await quoteService(url);
    if (quote.free) {
      return { outcome: 'free', mode, executed: false, quote, verdict: null };
    }
    const { terms } = quote;
    const purchase = {
      name: terms.description || terms.merchantName || new URL(url).hostname,
      price: terms.priceUsd,
      category: 'api-services',
      subscription: false,
    };
    const verdict = policyEngine.evaluate(purchase, ctx);
    if (verdict.decision !== 'ALLOW') {
      return { outcome: verdict.decision === 'ASK' ? 'ask' : 'blocked', mode, executed: false, quote, verdict, purchase };
    }
    if (!enabled) {
      return {
        outcome: 'authorized-mock',
        mode,
        executed: false,
        quote,
        verdict,
        purchase,
        note: 'Policy ALLOWed this x402 payment, but Kite Passport is not configured (KITE_PASSPORT_ENABLED unset) — no payment was executed and no money moved.',
      };
    }
    // Official CLI flow (docs.gokite.ai/passport/payments step 5): the
    // approved spending session pays the service's x402 price in USDC.
    const { stdout } = await execFileImpl(kpassBin, [
      'session', 'execute', '--url', url, '--method', 'GET', '--output', 'json',
    ]);
    let receipt = null;
    try { receipt = JSON.parse(stdout); } catch { receipt = { raw: String(stdout).slice(0, 500) }; }
    return { outcome: 'paid', mode, executed: true, quote, verdict, purchase, receipt };
  }

  return { mode, identity, quoteService, payService, sessionPlan: (policy, opts) => sessionPlan(policy, opts) };
}

module.exports = { createKiteClient, parsePaymentRequired, sessionPlan, SUPPORTED_NETWORKS };
