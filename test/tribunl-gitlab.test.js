'use strict';

// Mock tests only: fetch is stubbed, no network call is made, nothing
// is submitted to Tribunl, and nothing is spent.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { computeReleaseState, deriveIdempotencyKey, run } = require('../src/tribunl-gitlab.js');

const SHA = 'abc123def456abc123def456abc123def456abcd';
const BASE_SHA = '1111111111111111111111111111111111111111';
const JUDGED_AT = '2026-12-20T12:00:00.000Z';
const JUDGED_MS = Date.parse(JUDGED_AT);
const DEADLINE = '2026-12-22T12:00:00.000Z';
const SECRET = 'test-secret-key-do-not-log';

function verdictTask(verdict = 'complete', overrides = {}) {
  const bundle = {
    jobId: 9,
    evaluator: '0xsigner',
    judgedAt: JUDGED_AT,
    checks: [
      { id: 'does-the-job', result: verdict === 'complete' ? 'pass' : 'fail', detail: 'x' },
    ],
    ...(overrides.bundle || {}),
  };
  if (overrides.unsigned) delete bundle.evaluator;
  return {
    id: 'task-1',
    status: { state: 'TASK_STATE_COMPLETED' },
    artifacts: [
      { name: 'tribunl-verdict-text', parts: [{ text: 'Summary.' }] },
      {
        name: 'tribunl-verdict-data',
        parts: [
          {
            data: {
              verdict,
              leaf: overrides.noLeaf ? '' : 'leaf-xyz',
              rubricVersion: 'code-v3',
              receiptUrl: 'https://thetribunl.com/verdicts/9',
              evidenceBundle: bundle,
            },
          },
        ],
      },
    ],
  };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

function harness({ inputs = {}, tribunl, nowMs = JUDGED_MS + 1000, env: envOverrides = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tribunl-gitlab-'));
  const env = {
    CI_COMMIT_SHA: SHA,
    CI_PROJECT_ID: '42',
    CI_PROJECT_PATH: 'acme/widgets',
    CI_MERGE_REQUEST_IID: '7',
    CI_MERGE_REQUEST_TITLE: 'Fix the retry loop',
    CI_MERGE_REQUEST_DESCRIPTION: 'Retries must stop after three attempts.',
    CI_MERGE_REQUEST_DIFF_BASE_SHA: BASE_SHA,
    TRIBUNL_INPUT_API_KEY: SECRET,
    TRIBUNL_INPUT_POLL_INTERVAL_SECONDS: '0',
    TRIBUNL_INPUT_DELIVERABLE: 'the delivered code',
    TRIBUNL_INPUT_DIFF: 'false',
    TRIBUNL_INPUT_RECEIPT_FILE: path.join(dir, 'tribunl-receipt.json'),
    TRIBUNL_INPUT_OUTPUT_ENV_FILE: path.join(dir, 'tribunl-output.env'),
  };
  for (const [key, value] of Object.entries(inputs)) {
    env[`TRIBUNL_INPUT_${key.toUpperCase().replace(/-/g, '_')}`] = value;
  }
  Object.assign(env, envOverrides);
  const calls = [];
  const logs = [];
  const fetchFn = async (url, options = {}) => {
    const call = { url, method: options.method || 'GET', headers: options.headers || {}, body: options.body };
    calls.push(call);
    if (url.startsWith('https://a2a.thetribunl.com')) return tribunl(call);
    throw new Error(`Unexpected fetch: ${call.method} ${url}`);
  };
  const outputs = () => {
    const text = fs.readFileSync(env.TRIBUNL_INPUT_OUTPUT_ENV_FILE, 'utf8');
    const out = {};
    for (const line of text.split('\n')) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m) out[m[1]] = m[2];
    }
    return out;
  };
  const receipt = () => JSON.parse(fs.readFileSync(env.TRIBUNL_INPUT_RECEIPT_FILE, 'utf8'));
  return {
    env,
    dir,
    calls,
    logs,
    deps: { fetchFn, sleepFn: async () => {}, log: (line) => logs.push(line), now: () => nowMs },
    outputs,
    receipt,
    submits: () => calls.filter((c) => c.method === 'POST'),
    assertNoSecretLogged() {
      assert.ok(!logs.join('\n').includes(SECRET), 'api key never in logs');
      const receiptText = fs.existsSync(env.TRIBUNL_INPUT_RECEIPT_FILE)
        ? fs.readFileSync(env.TRIBUNL_INPUT_RECEIPT_FILE, 'utf8')
        : '';
      assert.ok(!receiptText.includes(SECRET), 'api key never in receipt');
      const dotenvText = fs.existsSync(env.TRIBUNL_INPUT_OUTPUT_ENV_FILE)
        ? fs.readFileSync(env.TRIBUNL_INPUT_OUTPUT_ENV_FILE, 'utf8')
        : '';
      assert.ok(!dotenvText.includes(SECRET), 'api key never in dotenv outputs');
    },
  };
}

function judgeOnce(task) {
  return (call) => {
    if (call.method === 'POST') return jsonResponse({ result: { task: { id: 'task-1' } } });
    return jsonResponse(task);
  };
}

test('computeReleaseState matrix fails closed', () => {
  const base = {
    leaf: 'l',
    signer: 's',
    finality: 'appeal-window',
    appealWaived: false,
    appealDeadline: DEADLINE,
    nowMs: JUDGED_MS,
  };
  assert.deepEqual(computeReleaseState({ ...base, verdict: 'complete' }), {
    state: 'pending-finality',
    reason: 'appeal-window',
    releasable: false,
  });
  assert.equal(computeReleaseState({ ...base, verdict: 'complete', nowMs: Date.parse(DEADLINE) }).releasable, true);
  assert.equal(computeReleaseState({ ...base, verdict: 'complete', finality: 'immediate' }).releasable, true);
  assert.equal(computeReleaseState({ ...base, verdict: 'complete', appealWaived: true }).releasable, true);
  assert.equal(computeReleaseState({ ...base, verdict: 'reject', finality: 'immediate' }).reason, 'reject');
  assert.equal(computeReleaseState({ ...base, verdict: 'maybe' }).reason, 'unknown-verdict');
  assert.equal(computeReleaseState({ ...base, verdict: 'complete', signer: '' }).reason, 'unsigned-verdict');
  assert.equal(computeReleaseState({ ...base, verdict: 'complete', leaf: '' }).reason, 'unsigned-verdict');
});

test('create then poll: complete inside appeal window is pending-finality', async () => {
  const h = harness({ tribunl: judgeOnce(verdictTask('complete')) });
  assert.equal(await run(h.env, h.deps), 0);
  // Create: JSON-RPC SendMessage with the key in the header only.
  assert.equal(h.submits().length, 1);
  const submit = h.submits()[0];
  assert.equal(submit.headers['X-API-Key'], SECRET);
  const payload = JSON.parse(submit.body);
  assert.equal(payload.method, 'SendMessage');
  assert.ok(!submit.body.includes(SECRET), 'key not in submit body');
  // Get: poll by task id.
  assert.ok(h.calls.some((c) => c.method === 'GET' && c.url.endsWith('/tasks/task-1')));
  const out = h.outputs();
  assert.equal(out.TRIBUNL_VERDICT, 'complete');
  assert.equal(out.TRIBUNL_RELEASABLE, 'false');
  assert.equal(out.TRIBUNL_STATE, 'pending-finality');
  assert.equal(out.TRIBUNL_REASON, 'appeal-window');
  assert.equal(out.TRIBUNL_APPEAL_DEADLINE, DEADLINE);
  assert.equal(out.TRIBUNL_TASK_ID, 'task-1');
  assert.equal(out.TRIBUNL_LEAF, 'leaf-xyz');
  assert.ok(out.TRIBUNL_IDEMPOTENCY_KEY.startsWith('tribunl-gitlab-'));
  const receipt = h.receipt();
  assert.equal(receipt.specVersion, '0.1');
  assert.equal(receipt.rail, 'gitlab-ci');
  assert.equal(receipt.railJobId, `acme/widgets!7@${SHA}`);
  assert.equal(receipt.state, 'pending-finality');
  assert.equal(receipt.idempotencyKey, out.TRIBUNL_IDEMPOTENCY_KEY);
  h.assertNoSecretLogged();
});

test('immediate finality releases on signed complete', async () => {
  const h = harness({
    inputs: { finality: 'immediate' },
    tribunl: judgeOnce(verdictTask('complete')),
  });
  assert.equal(await run(h.env, h.deps), 0);
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'true');
  assert.equal(h.outputs().TRIBUNL_STATE, 'released');
  assert.equal(h.outputs().TRIBUNL_REASON, '');
});

test('reject holds and fails the job by default', async () => {
  const h = harness({ tribunl: judgeOnce(verdictTask('reject')) });
  assert.equal(await run(h.env, h.deps), 1);
  const out = h.outputs();
  assert.equal(out.TRIBUNL_VERDICT, 'reject');
  assert.equal(out.TRIBUNL_RELEASABLE, 'false');
  assert.equal(out.TRIBUNL_STATE, 'held');
  assert.equal(out.TRIBUNL_REASON, 'reject');
  assert.equal(out.TRIBUNL_FAILED_CHECKS, 'does-the-job');
});

test('unsigned and unknown verdicts hold', async () => {
  const unsigned = harness({ tribunl: judgeOnce(verdictTask('complete', { unsigned: true })) });
  assert.equal(await run(unsigned.env, unsigned.deps), 0);
  assert.equal(unsigned.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(unsigned.outputs().TRIBUNL_REASON, 'unsigned-verdict');

  const unknown = harness({ tribunl: judgeOnce(verdictTask('maybe')) });
  await run(unknown.env, unknown.deps);
  assert.equal(unknown.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(unknown.outputs().TRIBUNL_REASON, 'unknown-verdict');
});

test('auth-required holds as payment-required', async () => {
  const task = { id: 'task-1', status: { state: 'TASK_STATE_AUTH_REQUIRED' }, checkoutUrl: 'https://example.test/checkout/1' };
  const h = harness({ tribunl: judgeOnce(task) });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_VERDICT, 'auth-required');
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(h.outputs().TRIBUNL_REASON, 'payment-required');
});

test('poll timeout holds, outputs still written', async () => {
  const working = { id: 'task-1', status: { state: 'TASK_STATE_WORKING' } };
  const h = harness({
    inputs: { 'poll-timeout-seconds': '0.001' },
    tribunl: judgeOnce(working),
  });
  // parseNumber rejects 0.001? No: finite and > 0, so timeout is 1ms and
  // the second poll check trips it. sleepFn is instant.
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(h.outputs().TRIBUNL_REASON, 'timeout');
  assert.equal(h.receipt().state, 'held');
});

test('submit error holds and redacts the key from the error', async () => {
  const h = harness({
    tribunl: () => jsonResponse({ error: { message: `bad key ${SECRET}` } }, 401),
  });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(h.outputs().TRIBUNL_REASON, 'error');
  h.assertNoSecretLogged();
});

test('missing key on a fork MR skips held; missing key otherwise fails held', async () => {
  const fork = harness({
    tribunl: () => { throw new Error('must not submit'); },
    env: { TRIBUNL_INPUT_API_KEY: '', CI_MERGE_REQUEST_SOURCE_PROJECT_ID: '99' },
  });
  assert.equal(await run(fork.env, fork.deps), 0);
  assert.equal(fork.outputs().TRIBUNL_VERDICT, 'skipped');
  assert.equal(fork.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(fork.outputs().TRIBUNL_REASON, 'skipped');
  assert.equal(fork.submits().length, 0);

  const noKey = harness({
    tribunl: () => { throw new Error('must not submit'); },
    env: { TRIBUNL_INPUT_API_KEY: '' },
  });
  assert.equal(await run(noKey.env, noKey.deps), 1);
  assert.equal(noKey.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(noKey.submits().length, 0);
});

test('validation failures hold without submitting', async () => {
  const badFinality = harness({
    inputs: { finality: 'whenever' },
    tribunl: () => { throw new Error('must not submit'); },
  });
  assert.equal(await run(badFinality.env, badFinality.deps), 1);
  assert.equal(badFinality.outputs().TRIBUNL_REASON, 'validation');
  assert.equal(badFinality.outputs().TRIBUNL_RELEASABLE, 'false');

  const lowValue = harness({
    inputs: { 'job-value-usd': '10' },
    tribunl: () => { throw new Error('must not submit'); },
  });
  assert.equal(await run(lowValue.env, lowValue.deps), 1);
  assert.equal(lowValue.outputs().TRIBUNL_REASON, 'validation');
});

test('idempotency key is stable across reruns and binds the deliverable', async () => {
  const a = harness({ tribunl: judgeOnce(verdictTask('complete')) });
  await run(a.env, a.deps);
  const b = harness({ tribunl: judgeOnce(verdictTask('complete')) });
  await run(b.env, b.deps);
  assert.equal(a.outputs().TRIBUNL_IDEMPOTENCY_KEY, b.outputs().TRIBUNL_IDEMPOTENCY_KEY);

  const c = harness({
    inputs: { deliverable: 'different work' },
    tribunl: judgeOnce(verdictTask('complete')),
  });
  await run(c.env, c.deps);
  assert.notEqual(c.outputs().TRIBUNL_IDEMPOTENCY_KEY, a.outputs().TRIBUNL_IDEMPOTENCY_KEY);

  assert.equal(
    deriveIdempotencyKey({ projectPath: 'acme/widgets', sha: SHA, deliverableHash: 'sha256:x', checklistId: 'core-code' }),
    deriveIdempotencyKey({ projectPath: 'acme/widgets', sha: SHA, deliverableHash: 'sha256:x', checklistId: 'core-code' })
  );
});

test('prior receipt finalizes after the deadline with no new submit', async () => {
  const first = harness({ tribunl: judgeOnce(verdictTask('complete')) });
  assert.equal(await run(first.env, first.deps), 0);
  assert.equal(first.outputs().TRIBUNL_STATE, 'pending-finality');
  const priorPath = path.join(first.dir, 'prior-receipt.json');
  fs.copyFileSync(first.env.TRIBUNL_INPUT_RECEIPT_FILE, priorPath);

  let submits = 0;
  const second = harness({
    inputs: { 'prior-receipt-file': priorPath },
    nowMs: Date.parse(DEADLINE) + 1000,
    tribunl: (call) => {
      if (call.method === 'POST') submits += 1;
      return jsonResponse(verdictTask('complete'));
    },
  });
  assert.equal(await run(second.env, second.deps), 0);
  assert.equal(submits, 0, 'finalization rerun must not re-judge or re-charge');
  assert.equal(second.outputs().TRIBUNL_RELEASABLE, 'true');
  assert.equal(second.outputs().TRIBUNL_STATE, 'released');
  assert.equal(second.receipt().finality, 'appeal-window');
});

test('finality stays pinned: switching to immediate on rerun does not release', async () => {
  const first = harness({ tribunl: judgeOnce(verdictTask('complete')) });
  await run(first.env, first.deps);
  const priorPath = path.join(first.dir, 'prior-receipt.json');
  fs.copyFileSync(first.env.TRIBUNL_INPUT_RECEIPT_FILE, priorPath);

  const second = harness({
    inputs: { 'prior-receipt-file': priorPath, finality: 'immediate' },
    nowMs: JUDGED_MS + 1000,
    tribunl: (call) => {
      assert.notEqual(call.method, 'POST', 'must not submit');
      return jsonResponse(verdictTask('complete'));
    },
  });
  assert.equal(await run(second.env, second.deps), 0);
  assert.equal(second.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(second.outputs().TRIBUNL_STATE, 'pending-finality');
  assert.ok(second.logs.join('\n').includes('cannot'), 'pinning is explained in the log');
});

test('appeal waiver on rerun finalizes inside the window', async () => {
  const first = harness({ tribunl: judgeOnce(verdictTask('complete')) });
  await run(first.env, first.deps);
  const priorPath = path.join(first.dir, 'prior-receipt.json');
  fs.copyFileSync(first.env.TRIBUNL_INPUT_RECEIPT_FILE, priorPath);

  const second = harness({
    inputs: { 'prior-receipt-file': priorPath, 'appeal-waived': 'true' },
    nowMs: JUDGED_MS + 1000,
    tribunl: () => jsonResponse(verdictTask('complete')),
  });
  assert.equal(await run(second.env, second.deps), 0);
  assert.equal(second.outputs().TRIBUNL_RELEASABLE, 'true');
});

test('unreadable prior receipt holds and fails instead of submitting', async () => {
  const h = harness({
    inputs: { 'prior-receipt-file': '/nonexistent/prior-receipt.json' },
    tribunl: () => { throw new Error('must not submit'); },
  });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(h.outputs().TRIBUNL_REASON, 'validation');
  assert.equal(h.submits().length, 0);
});

test('prior receipt that cannot be verified holds (fail closed)', async () => {
  const first = harness({ tribunl: judgeOnce(verdictTask('complete')) });
  await run(first.env, first.deps);
  const priorPath = path.join(first.dir, 'prior-receipt.json');
  fs.copyFileSync(first.env.TRIBUNL_INPUT_RECEIPT_FILE, priorPath);

  const second = harness({
    inputs: { 'prior-receipt-file': priorPath, 'appeal-waived': 'true' },
    tribunl: () => jsonResponse({ error: { message: 'bridge down' } }, 502),
  });
  // Job passes (the verdict was complete) but the signal holds:
  // releasable false is the fail-closed part, as in the GitHub Action.
  assert.equal(await run(second.env, second.deps), 0);
  assert.equal(second.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(second.outputs().TRIBUNL_STATE, 'held');
  assert.equal(second.outputs().TRIBUNL_REASON, 'error');
});

test('diff deliverable is built from git and judged', async () => {
  const h = harness({
    inputs: { diff: 'true', deliverable: '' },
    tribunl: judgeOnce(verdictTask('complete')),
  });
  h.deps.exec = (args) => {
    assert.equal(args[0], 'diff');
    assert.ok(args.includes(`${BASE_SHA}...${SHA}`));
    return args.includes('--name-only') ? 'src/retry.js\n' : 'diff --git a/src/retry.js b/src/retry.js\n+fix\n';
  };
  assert.equal(await run(h.env, h.deps), 0);
  const payload = JSON.parse(h.submits()[0].body);
  const data = payload.params.message.parts[1].data;
  assert.ok(data.deliverable.includes('src/retry.js'));
  assert.ok(data.brief.includes('Fix the retry loop'));
});
