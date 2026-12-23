'use strict';

/*
 * Tribunl Verdict for GitLab CI (CI/CD Catalog component staging).
 *
 * Port of the Tribunl GitHub Action v1.1.0 releasable logic. Plain
 * Node 20, standard library only, global fetch, no dependencies. The
 * component template embeds this exact file (see
 * scripts/build-template.mjs); what is in src/ is what runs.
 *
 * Flow: build a brief and deliverable (merge request diff by default),
 * submit to the Tribunl bridge as a JSON-RPC SendMessage call, poll the
 * task to a terminal state, then report through a dotenv artifact
 * (downstream job variables), a Release Signal receipt JSON artifact,
 * and the job log.
 *
 * Pay on Complete (spec v0.1,
 * https://thetribunl.com/standard/pay-on-complete-0.1/): the
 * TRIBUNL_RELEASABLE dotenv variable is the string "true" only on a
 * signed complete verdict that is final: immediate finality chosen up
 * front, an appeal waiver, or the 48 hour appeal window passed.
 * Reject, payment required, judge error, timeout, unknown verdict,
 * unsigned verdict, validation failure, and fork skip all hold:
 * releasable false, state held (or pending-finality inside the appeal
 * window). Every path writes the dotenv outputs and the receipt
 * artifact before exiting, so a downstream job never has to guess:
 * absence of outputs also means held. Tribunl never holds funds and
 * never signs payments; the downstream release job is the caller's own
 * rail code and must dedupe on TRIBUNL_IDEMPOTENCY_KEY.
 *
 * Idempotency: submit is not server-idempotent, so a rerun could
 * create (and charge for) a second verdict. The derived idempotency
 * key is stable across reruns of the same project, commit,
 * deliverable, and checklist. To finalize without re-judging, restore
 * the receipt artifact from the first run and pass it as
 * prior-receipt-file: the recorded receipt is verified against the
 * current task state (fail closed if it cannot be verified), finality
 * stays pinned to the value chosen before judging, and no new submit
 * happens. A prior-receipt-file that is set but unreadable holds and
 * fails instead of submitting, so a broken artifact restore cannot
 * double-charge.
 *
 * The API key comes from a masked, protected CI/CD variable. This
 * script never prints it and redacts it from every log line and error.
 * The deliverable is never logged either; only sizes and verdict
 * metadata reach the log.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const CAPS = { brief: 8000, deliverable: 40000, total: 120000 };
const DEFAULT_BASE_URL = 'https://a2a.thetribunl.com';
const VERDICTS_URL = 'https://thetribunl.com/verdicts';
const TERMINAL_STATES = new Set([
  'completed',
  'failed',
  'canceled',
  'cancelled',
  'input-required',
  'auth-required',
]);
const SPEC_VERSION = '0.1';
const APPEAL_WINDOW_MS = 48 * 60 * 60 * 1000;
const FINALITIES = new Set(['appeal-window', 'immediate']);
// House checklist names by job type, mirroring the GitHub Action and SDKs.
const HOUSE_CHECKLISTS = {
  research: 'core-research',
  code: 'core-code',
  data: 'core-data',
  retail: 'retail',
  b2b: 'b2b',
  core: 'core-research',
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// Component inputs arrive as TRIBUNL_INPUT_<NAME> job variables, mapped
// in template.yml. Direct TRIBUNL_<NAME> is accepted too so the script
// can run outside the component (local runs, tests, plain include).
function getInput(env, name) {
  const key = name.toUpperCase().replace(/-/g, '_');
  const value =
    env[`TRIBUNL_INPUT_${key}`] !== undefined
      ? env[`TRIBUNL_INPUT_${key}`]
      : env[`TRIBUNL_${key}`];
  return value === undefined || value === null ? '' : String(value).trim();
}

function parseBool(value, fallback) {
  if (value === '' || value === undefined || value === null) return fallback;
  const v = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(v)) return true;
  if (['false', '0', 'no', 'off'].includes(v)) return false;
  return fallback;
}

function parseNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function truncateToCap(text, cap, label) {
  const str = String(text == null ? '' : text);
  if (str.length <= cap) return { text: str, truncated: false, originalLength: str.length };
  const note =
    `\n\n[${label} truncated by the Tribunl component: ` +
    `${str.length} characters submitted as the first part only, ` +
    `cut to fit the ${cap} character cap. ` +
    `The judge did not see the omitted tail.]`;
  const room = Math.max(0, cap - note.length);
  return { text: str.slice(0, room) + note, truncated: true, originalLength: str.length };
}

function normalizeState(raw) {
  if (!raw) return '';
  return String(raw)
    .trim()
    .toLowerCase()
    .replace(/^task_state_/, '')
    .replace(/_/g, '-');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function strOrNull(value) {
  return typeof value === 'string' && value ? value : null;
}

function checklistIdFor(jobType, rubric) {
  if (rubric) return 'custom-rubric';
  return HOUSE_CHECKLISTS[jobType] || jobType || 'core-code';
}

// Dedupe key for the agreement. Stable across reruns of the same
// project, commit, and deliverable, so a downstream release job can
// dedupe on it and a pipeline rerun cannot pay twice.
function deriveIdempotencyKey({ projectPath, sha, deliverableHash, checklistId }) {
  return (
    'tribunl-gitlab-' +
    sha256Hex([projectPath || '', sha || '', deliverableHash || '', checklistId || ''].join('\n'))
  );
}

// Pay on Complete state from a verdict, per spec v0.1 sections 6 and 7.
// releasable is true only for a signed complete that is final. Every
// other outcome holds. This function never throws.
function computeReleaseState({ verdict, leaf, signer, finality, appealWaived, appealDeadline, nowMs }) {
  const held = (reason) => ({ state: 'held', reason, releasable: false });
  if (verdict === 'reject') return held('reject');
  if (verdict !== 'complete') return held('unknown-verdict');
  if (!leaf || !signer) return held('unsigned-verdict');
  if (finality === 'immediate' || appealWaived) {
    return { state: 'released', reason: null, releasable: true };
  }
  const deadlineMs = appealDeadline ? Date.parse(appealDeadline) : Number.NaN;
  if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
    return { state: 'released', reason: null, releasable: true };
  }
  return { state: 'pending-finality', reason: 'appeal-window', releasable: false };
}

// Release Signal receipt (spec v0.1 schema). Unknown upstream fields
// are null, never invented. The API key never appears here.
function buildReceipt(fields) {
  return {
    specVersion: SPEC_VERSION,
    agreementId: fields.idempotencyKey || null,
    idempotencyKey: fields.idempotencyKey || null,
    rail: fields.rail || 'gitlab-ci',
    railJobId: fields.railJobId || null,
    buyer: null,
    seller: null,
    verdictId: fields.taskId || null,
    taskId: fields.taskId || null,
    jobId:
      fields.jobId !== null && fields.jobId !== undefined && Number.isFinite(Number(fields.jobId))
        ? Number(fields.jobId)
        : null,
    verdict:
      fields.verdict === 'complete' || fields.verdict === 'reject' ? fields.verdict : null,
    state: fields.state,
    reason: fields.reason || null,
    checklistId: fields.checklistId || null,
    checklistHash: fields.checklistHash || null,
    deliverableHash: fields.deliverableHash || null,
    evidenceRef: fields.receiptUrl || fields.leaf || null,
    leaf: fields.leaf || null,
    receiptUrl: fields.receiptUrl || null,
    signer: fields.signer || null,
    judgedAt: fields.judgedAt || null,
    appealDeadline: fields.appealDeadline || null,
    finality: fields.finality || null,
    releaseState: fields.state,
    jobValueUsd: fields.jobValueUsd === undefined ? null : fields.jobValueUsd,
    failedChecks: (fields.failedChecks || []).map((c) => ({
      id: String((c && c.id) || 'check'),
      result: String((c && c.result) || 'fail'),
      detail: String((c && (c.detail || c.reason)) || ''),
    })),
  };
}

// Dotenv values must be single-line. Strip anything that could break
// the file or smuggle a second variable into downstream jobs.
function dotenvValue(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
}

function renderDotenv(outputs) {
  return (
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${dotenvValue(value)}`)
      .join('\n') + '\n'
  );
}

// ---------------------------------------------------------------------------
// Verdict parsing (same artifact shapes as the GitHub Action)
// ---------------------------------------------------------------------------

function artifactParts(artifact) {
  if (!artifact || typeof artifact !== 'object') return [];
  if (Array.isArray(artifact.parts)) return artifact.parts;
  const parts = [];
  if (typeof artifact.text === 'string') parts.push({ text: artifact.text });
  if (artifact.data && typeof artifact.data === 'object') parts.push({ data: artifact.data });
  return parts;
}

function parseVerdictTask(task) {
  const artifacts = task && Array.isArray(task.artifacts) ? task.artifacts : [];
  let summary = '';
  let data = null;
  for (const artifact of artifacts) {
    const name = String((artifact && artifact.name) || '');
    for (const part of artifactParts(artifact)) {
      if (name === 'tribunl-verdict-text' && typeof part.text === 'string') {
        summary = part.text;
      }
      if (name === 'tribunl-verdict-data' && part.data && typeof part.data === 'object') {
        data = part.data;
      }
    }
  }
  if (!data) {
    for (const artifact of artifacts) {
      for (const part of artifactParts(artifact)) {
        if (part.data && typeof part.data === 'object' && part.data.verdict) data = part.data;
      }
    }
  }
  if (!summary) {
    for (const artifact of artifacts) {
      for (const part of artifactParts(artifact)) {
        if (typeof part.text === 'string' && part.text.trim()) {
          summary = part.text;
          break;
        }
      }
      if (summary) break;
    }
  }
  const bundle = (data && data.evidenceBundle) || {};
  const checks = Array.isArray(bundle.checks) ? bundle.checks : [];
  const failedChecks = checks.filter(
    (c) => String((c && c.result) || '').toLowerCase() !== 'pass'
  );
  const leaf =
    data && data.leaf !== undefined && data.leaf !== null
      ? typeof data.leaf === 'string'
        ? data.leaf
        : JSON.stringify(data.leaf)
      : '';
  return {
    verdict: data && data.verdict ? String(data.verdict).toLowerCase() : '',
    summary: summary || '',
    leaf,
    rubricVersion: data && data.rubricVersion ? String(data.rubricVersion) : '',
    receiptUrl: data && data.receiptUrl ? String(data.receiptUrl) : '',
    jobId: bundle.jobId ? String(bundle.jobId) : '',
    signer:
      strOrNull(data && data.tvfSigner) ||
      strOrNull(bundle.tvfSigner) ||
      strOrNull(bundle.evaluator) ||
      '',
    judgedAt: strOrNull(bundle.judgedAt) || '',
    appealDeadline: strOrNull(data && data.appealDeadline) || '',
    checklistHash:
      strOrNull(data && data.checklistHash) ||
      strOrNull(data && data.rubricHash) ||
      strOrNull(bundle.checklistHash) ||
      '',
    checks,
    failedChecks,
    passedCount: checks.length - failedChecks.length,
    data,
  };
}

function taskState(task) {
  if (!task || typeof task !== 'object') return '';
  const raw =
    (task.status && task.status.state) ||
    task.state ||
    (typeof task.status === 'string' ? task.status : '') ||
    '';
  return normalizeState(raw);
}

function taskMessage(task) {
  if (!task || typeof task !== 'object') return '';
  const status = task.status || {};
  const candidates = [
    status.message && status.message.parts
      ? status.message.parts.map((p) => p && p.text).filter(Boolean).join(' ')
      : '',
    typeof status.message === 'string' ? status.message : '',
    task.message || '',
    task.error && (task.error.message || String(task.error)),
  ];
  return candidates.filter(Boolean).join(' ').trim();
}

function findCheckoutUrl(task) {
  const seen = new Set();
  const queue = [task];
  while (queue.length) {
    const node = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string') {
        if (/checkout|payment/i.test(key) && /^https?:\/\//.test(value)) return value;
      } else if (value && typeof value === 'object') {
        queue.push(value);
      }
    }
  }
  const text = JSON.stringify(task || {});
  const match = text.match(/https?:\/\/[^\s"'\\]+(?:checkout|pay)[^\s"'\\]*/i);
  return match ? match[0] : '';
}

// ---------------------------------------------------------------------------
// Diff deliverable
// ---------------------------------------------------------------------------

function buildDiffDeliverable({ files, diff }) {
  const header = [
    'Merge request diff submitted for judging.',
    '',
    `Changed files (${files.length}):`,
    ...files.map((f) => `- ${f}`),
    '',
    'Diff:',
    '',
  ].join('\n');
  const combined = header + diff;
  const { text, truncated, originalLength } = truncateToCap(combined, CAPS.deliverable, 'Diff');
  return { text, truncated, originalLength, files };
}

function gitDiff({ baseSha, headSha, exec }) {
  const run =
    exec ||
    ((args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  const range = `${baseSha}...${headSha}`;
  let filesOut;
  let diffOut;
  try {
    filesOut = run(['diff', '--name-only', range]);
    diffOut = run(['diff', '--no-color', range]);
  } catch (err) {
    throw new Error(
      `git diff ${range} failed. The checkout likely does not contain both commits. ` +
        'The component sets GIT_DEPTH 0; if you overrode it, restore full history ' +
        'so the base and head commits are present.'
    );
  }
  const files = String(filesOut).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return buildDiffDeliverable({ files, diff: String(diffOut) });
}

// ---------------------------------------------------------------------------
// Tribunl bridge client: create (SendMessage) and get (poll) a verdict
// ---------------------------------------------------------------------------

function createTribunlClient({ fetchFn, baseUrl, apiKey }) {
  const root = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const headers = {
    'Content-Type': 'application/json',
    'X-API-Key': apiKey,
  };

  async function readJson(res, what) {
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      const detail =
        (body && body.error && (body.error.message || JSON.stringify(body.error))) ||
        (body && body.message) ||
        `HTTP ${res.status}`;
      throw new Error(`${what} failed: ${detail}`);
    }
    if (body && body.error) {
      throw new Error(`${what} failed: ${body.error.message || JSON.stringify(body.error)}`);
    }
    return body;
  }

  return {
    async submit({ brief, deliverable, jobType, jobValueUsd, rubric }) {
      const messageId = crypto.randomUUID();
      const data = { brief, deliverable, sources: [], jobType, jobValueUsd };
      if (rubric !== undefined && rubric !== null && rubric !== '') data.rubric = rubric;
      const payload = {
        jsonrpc: '2.0',
        id: messageId,
        method: 'SendMessage',
        params: {
          message: {
            messageId,
            role: 'ROLE_USER',
            parts: [{ text: brief }, { data }],
          },
        },
      };
      const res = await fetchFn(`${root}/`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      const body = await readJson(res, 'Tribunl submit');
      const task =
        (body && body.result && (body.result.task || body.result)) || (body && body.task) || null;
      const taskId = task && (task.id || task.taskId);
      if (!taskId) throw new Error('Tribunl submit returned no task id.');
      return { taskId: String(taskId), task };
    },

    async pollOnce(taskId) {
      const res = await fetchFn(`${root}/tasks/${encodeURIComponent(taskId)}`, {
        method: 'GET',
        headers,
      });
      const body = await readJson(res, 'Tribunl poll');
      return (
        (body && body.result && (body.result.task || body.result)) || (body && body.task) || body
      );
    },
  };
}

async function pollToTerminal({ client, taskId, timeoutSeconds, intervalSeconds, sleepFn, log }) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let lastState = '';
  for (;;) {
    const task = await client.pollOnce(taskId);
    const state = taskState(task);
    if (state && state !== lastState) {
      log(`Tribunl task ${taskId} state: ${state}`);
      lastState = state;
    }
    if (TERMINAL_STATES.has(state)) return { task, state };
    if (Date.now() >= deadline) {
      const err = new Error(
        `Timed out after ${timeoutSeconds}s waiting for Tribunl task ${taskId} ` +
          `(last state: ${lastState || 'unknown'}). Raise poll-timeout-seconds if judging needs longer.`
      );
      err.code = 'timeout';
      throw err;
    }
    await sleepFn(Math.max(0, intervalSeconds * 1000));
  }
}

// ---------------------------------------------------------------------------
// Main run
// ---------------------------------------------------------------------------

async function run(env, deps = {}) {
  const fetchFn = deps.fetchFn || globalThis.fetch;
  const sleepFn = deps.sleepFn || sleep;
  const rawLog = deps.log || ((line) => console.log(line));
  const readFile = deps.readFile || ((p, enc) => fs.readFileSync(p, enc));
  const writeFile =
    deps.writeFile ||
    ((p, text) => {
      fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
      fs.writeFileSync(p, text);
    });
  const now = deps.now || (() => Date.now());
  const exec = deps.exec;

  const apiKey = getInput(env, 'api-key');
  // Key masking: the key lives in a masked, protected CI/CD variable,
  // so GitLab masks it in job logs. Belt and braces here: it is never
  // printed, and every log line and error is redacted before output.
  const redact = (value) =>
    apiKey ? String(value).split(apiKey).join('***') : String(value);
  const log = (line) => rawLog(redact(line));
  const fail = (message) => {
    log(`ERROR: ${message}`);
    return 1;
  };

  const receiptFile = getInput(env, 'receipt-file') || 'tribunl-receipt.json';
  const outputEnvFile = getInput(env, 'output-env-file') || 'tribunl-output.env';

  // Emit the Pay on Complete outputs as a dotenv artifact (downstream
  // variables) plus the receipt JSON artifact. releasable is the
  // string "true" only on a signed, final complete; every other path
  // emits "false" with state held or pending-finality. If a releasable
  // signal cannot be written to disk, this throws and the outer
  // handler holds and fails: an unwritten release signal must never
  // look like a release.
  let releaseEmitted = false;
  const emitRelease = ({ verdict, state, reason, releasable, receipt, taskId, leaf, receiptUrl, failedChecks }) => {
    const outputs = {
      TRIBUNL_VERDICT: verdict || '',
      TRIBUNL_RELEASABLE: releasable ? 'true' : 'false',
      TRIBUNL_STATE: state,
      TRIBUNL_REASON: reason || '',
      TRIBUNL_APPEAL_DEADLINE: (receipt && receipt.appealDeadline) || '',
      TRIBUNL_IDEMPOTENCY_KEY: (receipt && receipt.idempotencyKey) || '',
      TRIBUNL_TASK_ID: taskId || (receipt && receipt.taskId) || '',
      TRIBUNL_LEAF: leaf || (receipt && receipt.leaf) || '',
      TRIBUNL_RECEIPT_URL: receiptUrl || (receipt && receipt.receiptUrl) || '',
      TRIBUNL_FAILED_CHECKS: (failedChecks || []).join(','),
    };
    try {
      writeFile(outputEnvFile, renderDotenv(outputs));
      if (receipt) writeFile(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
    } catch (err) {
      if (releasable) throw err;
      log(`WARNING: Could not write Tribunl output artifacts: ${err.message}`);
    }
    releaseEmitted = true;
    return outputs;
  };
  const emitHeld = (reason, extra = {}) =>
    emitRelease({
      verdict: extra.verdict || '',
      state: 'held',
      reason,
      releasable: false,
      receipt: extra.receipt || buildReceipt({ state: 'held', reason, ...extra.receiptFields }),
      taskId: extra.taskId,
      leaf: extra.leaf,
      receiptUrl: extra.receiptUrl,
      failedChecks: extra.failedChecks,
    });

  try {
    const sha = env.CI_COMMIT_SHA || 'unknown';
    const projectPath = env.CI_PROJECT_PATH || '';
    const mrIid = env.CI_MERGE_REQUEST_IID || '';
    const forkBehavior = (getInput(env, 'fork-behavior') || 'skip').toLowerCase();
    const failOnReject = parseBool(getInput(env, 'fail-on-reject'), true);
    const finality = (getInput(env, 'finality') || 'appeal-window').toLowerCase();
    const appealWaived = parseBool(getInput(env, 'appeal-waived'), false);

    if (!FINALITIES.has(finality)) {
      emitHeld('validation');
      return fail(
        `Input finality must be "appeal-window" or "immediate"; got "${finality}". ` +
          'Immediate releases on complete and a later appeal cannot pull money back, ' +
          'so it is explicit opt-in chosen before judging.'
      );
    }

    // Fork merge requests do not receive protected variables, so the
    // key arrives empty. Skip with a clear notice instead of failing
    // every outside contribution.
    const isForkMr =
      Boolean(env.CI_MERGE_REQUEST_SOURCE_PROJECT_ID) &&
      Boolean(env.CI_PROJECT_ID) &&
      String(env.CI_MERGE_REQUEST_SOURCE_PROJECT_ID) !== String(env.CI_PROJECT_ID);
    if (isForkMr && !apiKey) {
      const message =
        'Tribunl verdict skipped: this merge request comes from a fork, so protected ' +
        'CI/CD variables (including the Tribunl API key) are not available to the ' +
        'pipeline. A maintainer can rerun judging from a branch in the target project.';
      emitHeld('skipped', { verdict: 'skipped' });
      if (forkBehavior === 'fail') return fail(message);
      log(`NOTICE: ${message}`);
      return 0;
    }
    if (!apiKey) {
      emitHeld('error');
      return fail(
        'No Tribunl API key. Save one as a masked, protected CI/CD variable named ' +
          'TRIBUNL_API_KEY and pass it to the component as a variable reference: ' +
          'api-key: $TRIBUNL_API_KEY. Never paste the literal key into .gitlab-ci.yml.'
      );
    }
    if (/\s/.test(apiKey)) {
      emitHeld('validation');
      return fail('The Tribunl API key contains whitespace; check the CI/CD variable value.');
    }

    const jobType = (getInput(env, 'job-type') || 'code').toLowerCase();
    const jobValueUsd = parseNumber(getInput(env, 'job-value-usd'), 100);
    if ((jobType === 'code' || jobType === 'core') && jobValueUsd < 25) {
      emitHeld('validation');
      return fail(`job-value-usd must be at least 25 for job-type ${jobType}; got ${jobValueUsd}.`);
    }

    // Brief: explicit input, then file, then MR title and description.
    let brief = getInput(env, 'brief');
    const briefFile = getInput(env, 'brief-file');
    if (!brief && briefFile) brief = readFile(path.resolve(briefFile), 'utf8');
    if (!brief && (env.CI_MERGE_REQUEST_TITLE || env.CI_MERGE_REQUEST_DESCRIPTION)) {
      brief = [env.CI_MERGE_REQUEST_TITLE, env.CI_MERGE_REQUEST_DESCRIPTION]
        .filter(Boolean)
        .join('\n\n');
    }
    if (!brief) {
      brief =
        'Judge the delivered work against the brief. For a code change, check that ' +
        'the change does what it claims, handles edge cases, and does not break ' +
        'existing behavior.';
    }
    const briefCapped = truncateToCap(brief, CAPS.brief, 'Brief');
    brief = briefCapped.text;
    if (briefCapped.truncated) {
      log(`WARNING: Brief truncated from ${briefCapped.originalLength} to ${CAPS.brief} characters.`);
    }

    // Deliverable: explicit file, then text, then the MR diff.
    let deliverable = '';
    const deliverableFile = getInput(env, 'deliverable-file');
    const deliverableText = getInput(env, 'deliverable');
    const useDiff = parseBool(getInput(env, 'diff'), true);
    if (deliverableFile) {
      deliverable = readFile(path.resolve(deliverableFile), 'utf8');
    } else if (deliverableText) {
      deliverable = deliverableText;
    } else if (useDiff) {
      const baseSha =
        getInput(env, 'diff-base-sha') ||
        env.CI_MERGE_REQUEST_DIFF_BASE_SHA ||
        env.CI_COMMIT_BEFORE_SHA ||
        '';
      if (!baseSha || /^0+$/.test(baseSha) || !env.CI_COMMIT_SHA) {
        emitHeld('validation');
        return fail(
          'diff is enabled but no base commit was found (CI_MERGE_REQUEST_DIFF_BASE_SHA ' +
            'or CI_COMMIT_BEFORE_SHA). Run in a merge request pipeline, pass ' +
            'diff-base-sha, or pass deliverable / deliverable-file instead.'
        );
      }
      const built = gitDiff({ baseSha, headSha: env.CI_COMMIT_SHA, exec });
      deliverable = built.text;
      log(
        `Deliverable built from git diff ${baseSha}...${env.CI_COMMIT_SHA}: ` +
          `${built.files.length} changed file(s), ${deliverable.length} characters` +
          (built.truncated ? ` (truncated from ${built.originalLength})` : '') +
          '.'
      );
    } else {
      emitHeld('validation');
      return fail(
        'No deliverable: pass deliverable, deliverable-file, or set diff: true in a ' +
          'merge request pipeline.'
      );
    }
    const deliverableCapped = truncateToCap(deliverable, CAPS.deliverable, 'Deliverable');
    deliverable = deliverableCapped.text;
    if (deliverableCapped.truncated) {
      log(
        `WARNING: Deliverable truncated from ${deliverableCapped.originalLength} to ${CAPS.deliverable} characters.`
      );
    }
    if (brief.length + deliverable.length > CAPS.total) {
      emitHeld('validation');
      return fail(
        `Brief plus deliverable is ${brief.length + deliverable.length} characters, ` +
          `over the ${CAPS.total} total cap. Shorten the brief or deliverable.`
      );
    }

    let rubric = getInput(env, 'rubric');
    if (rubric && (rubric.startsWith('{') || rubric.startsWith('['))) {
      try {
        rubric = JSON.parse(rubric);
      } catch {
        emitHeld('validation');
        return fail('Input rubric looks like JSON but does not parse. Fix it or pass plain text.');
      }
    }

    // Agreement binding for the receipt. The deliverable hash covers
    // the exact text submitted (after caps), and the idempotency key
    // is stable across reruns unless overridden.
    const checklistId = checklistIdFor(jobType, rubric);
    const deliverableHash = `sha256:${sha256Hex(deliverable)}`;
    const idempotencyKey =
      getInput(env, 'idempotency-key') ||
      deriveIdempotencyKey({ projectPath, sha, deliverableHash, checklistId });
    const railJobId =
      getInput(env, 'rail-job-id') ||
      (projectPath
        ? `${projectPath}${mrIid ? `!${mrIid}` : ''}@${sha}`
        : sha);
    const receiptBase = {
      idempotencyKey,
      railJobId,
      checklistId,
      checklistHash: rubric
        ? `sha256:${sha256Hex(typeof rubric === 'string' ? rubric : JSON.stringify(rubric))}`
        : null,
      deliverableHash,
      finality,
      jobValueUsd,
    };
    const heldReceipt = (reason, extra = {}) =>
      buildReceipt({ ...receiptBase, state: 'held', reason, ...extra });

    const client = createTribunlClient({
      fetchFn,
      baseUrl: getInput(env, 'base-url') || DEFAULT_BASE_URL,
      apiKey,
    });

    // Idempotency guard / finalization rerun. When a prior receipt is
    // restored from the first run's artifact and it binds this exact
    // agreement (same idempotency key and deliverable hash), reuse it:
    // verify the recorded task, keep finality pinned, emit the updated
    // signal, and never submit (or charge) again.
    const priorReceiptFile = getInput(env, 'prior-receipt-file');
    if (priorReceiptFile) {
      let prior = null;
      try {
        prior = JSON.parse(readFile(path.resolve(priorReceiptFile), 'utf8'));
      } catch (err) {
        emitRelease({
          verdict: '',
          state: 'held',
          reason: 'validation',
          releasable: false,
          receipt: heldReceipt('validation'),
        });
        return fail(
          `prior-receipt-file ${priorReceiptFile} could not be read or parsed (${err.message}). ` +
            'Holding instead of submitting, so a broken artifact restore cannot ' +
            'create a second verdict and charge again. Fix the restore, or clear ' +
            'prior-receipt-file to judge fresh on purpose.'
        );
      }
      if (
        prior &&
        prior.idempotencyKey === idempotencyKey &&
        prior.deliverableHash === deliverableHash &&
        (prior.verdict === 'complete' || prior.verdict === 'reject')
      ) {
        log(
          `Prior receipt found for this agreement (${prior.verdict}); reusing it. ` +
            'No new verdict will be submitted.'
        );
        const pinnedFinality = FINALITIES.has(prior.finality) ? prior.finality : finality;
        if (finality !== pinnedFinality) {
          log(
            `WARNING: finality input is "${finality}" but this agreement was judged ` +
              `with "${pinnedFinality}". Finality is chosen before judging and cannot ` +
              'change after the verdict; using the recorded value.'
          );
        }
        let verdictNow = prior.verdict;
        let leafNow = prior.leaf || '';
        let signerNow = prior.signer || '';
        let refreshFailed = false;
        if (verdictNow === 'complete') {
          // Best-effort current-state check before releasing on a
          // recorded receipt. Fail closed if it cannot be verified.
          // Note: an appeal verdict is a separate record; if an appeal
          // was filed, check the receipt URL before releasing.
          if (!prior.taskId) {
            refreshFailed = true;
          } else {
            try {
              const taskNow = await client.pollOnce(prior.taskId);
              const stateNow = taskState(taskNow);
              if (stateNow === 'completed') {
                const parsedNow = parseVerdictTask(taskNow);
                if (parsedNow.verdict) {
                  verdictNow = parsedNow.verdict;
                  leafNow = parsedNow.leaf || leafNow;
                  signerNow = parsedNow.signer || signerNow;
                } else {
                  refreshFailed = true;
                }
              } else if (TERMINAL_STATES.has(stateNow)) {
                refreshFailed = true;
              }
            } catch (err) {
              refreshFailed = true;
              log(`WARNING: Could not verify the recorded verdict before release: ${err.message}`);
            }
          }
        }
        const computed = refreshFailed
          ? { state: 'held', reason: 'error', releasable: false }
          : computeReleaseState({
              verdict: verdictNow,
              leaf: leafNow,
              signer: signerNow,
              finality: pinnedFinality,
              appealWaived,
              appealDeadline: prior.appealDeadline,
              nowMs: now(),
            });
        const updatedReceipt = {
          ...prior,
          verdict: verdictNow === 'complete' || verdictNow === 'reject' ? verdictNow : null,
          state: computed.state,
          releaseState: computed.state,
          reason: computed.reason,
          finality: pinnedFinality,
        };
        emitRelease({
          verdict: verdictNow,
          state: computed.state,
          reason: computed.reason,
          releasable: computed.releasable,
          receipt: updatedReceipt,
          taskId: prior.taskId || '',
          leaf: leafNow,
          receiptUrl: prior.receiptUrl || '',
          failedChecks: (prior.failedChecks || []).map((c) => c.id || 'check'),
        });
        log(
          `Pay on Complete state: ${computed.state}` +
            (computed.reason ? ` (${computed.reason})` : '') +
            `. Releasable: ${computed.releasable ? 'true' : 'false'}.`
        );
        if (verdictNow === 'reject' && failOnReject) {
          return fail('Tribunl verdict for this agreement is reject (from the recorded receipt).');
        }
        return 0;
      }
      log(
        'WARNING: prior receipt does not bind this agreement (different idempotency ' +
          'key, deliverable, or no verdict); judging fresh. A fresh submit can charge again.'
      );
    }

    let taskId = '';
    let task;
    let state;
    try {
      ({ taskId } = await client.submit({
        brief,
        deliverable,
        jobType,
        jobValueUsd,
        rubric: rubric || undefined,
      }));
      log(`Tribunl task submitted: ${taskId}. Polling for the verdict.`);
      const timeoutSeconds = parseNumber(getInput(env, 'poll-timeout-seconds'), 600);
      const intervalSeconds = parseNumber(getInput(env, 'poll-interval-seconds'), 5);
      ({ task, state } = await pollToTerminal({
        client,
        taskId,
        timeoutSeconds,
        intervalSeconds,
        sleepFn,
        log,
      }));
    } catch (err) {
      // Judge error and poll timeout hold: releasable false.
      const reason = err && err.code === 'timeout' ? 'timeout' : 'error';
      emitRelease({
        verdict: '',
        state: 'held',
        reason,
        releasable: false,
        receipt: heldReceipt(reason, { taskId: taskId || null }),
        taskId,
      });
      throw err;
    }

    if (state === 'auth-required') {
      const checkoutUrl = findCheckoutUrl(task);
      emitRelease({
        verdict: 'auth-required',
        state: 'held',
        reason: 'payment-required',
        releasable: false,
        receipt: heldReceipt('payment-required', { taskId }),
        taskId,
      });
      return fail(
        'Tribunl needs payment before judging this commit (auth-required). ' +
          'CI cannot pay interactively. Set up a free trial, a prepaid balance, or a ' +
          'card on file for the API key, then rerun the pipeline.' +
          (checkoutUrl ? ` Checkout: ${checkoutUrl}` : '')
      );
    }
    if (state === 'input-required') {
      emitRelease({
        verdict: '',
        state: 'held',
        reason: 'error',
        releasable: false,
        receipt: heldReceipt('error', { taskId }),
        taskId,
      });
      return fail(
        `Tribunl task ${taskId} is waiting for more input (input-required), which CI cannot provide. ` +
          `Check the task at ${VERDICTS_URL} and rerun with a fuller brief or deliverable.`
      );
    }
    if (state === 'failed' || state === 'canceled' || state === 'cancelled') {
      const detail = taskMessage(task);
      emitRelease({
        verdict: '',
        state: 'held',
        reason: 'error',
        releasable: false,
        receipt: heldReceipt('error', { taskId }),
        taskId,
      });
      return fail(
        `Tribunl task ${taskId} ended in state ${state}.` + (detail ? ` ${detail}` : '')
      );
    }

    const parsed = parseVerdictTask(task);
    if (!parsed.verdict) {
      emitRelease({
        verdict: '',
        state: 'held',
        reason: 'unknown-verdict',
        releasable: false,
        receipt: heldReceipt('unknown-verdict', { taskId }),
        taskId,
      });
      return fail(
        `Tribunl task ${taskId} completed but no verdict artifact was found in the response.`
      );
    }

    // Appeal deadline: upstream value when given, else judged-at plus
    // the 48 hour window, else now plus the window. The receipt names
    // the deadline the state was computed against.
    const judgedMs = parsed.judgedAt ? Date.parse(parsed.judgedAt) : Number.NaN;
    const appealDeadline =
      parsed.appealDeadline ||
      new Date((Number.isFinite(judgedMs) ? judgedMs : now()) + APPEAL_WINDOW_MS).toISOString();
    const computed = computeReleaseState({
      verdict: parsed.verdict,
      leaf: parsed.leaf,
      signer: parsed.signer,
      finality,
      appealWaived,
      appealDeadline,
      nowMs: now(),
    });
    const receipt = buildReceipt({
      ...receiptBase,
      taskId,
      jobId: parsed.jobId,
      verdict: parsed.verdict,
      state: computed.state,
      reason: computed.reason,
      checklistHash: parsed.checklistHash || receiptBase.checklistHash,
      leaf: parsed.leaf || null,
      receiptUrl: parsed.receiptUrl || null,
      signer: parsed.signer || null,
      judgedAt: parsed.judgedAt || null,
      appealDeadline,
      failedChecks: parsed.failedChecks,
    });
    emitRelease({
      verdict: parsed.verdict,
      state: computed.state,
      reason: computed.reason,
      releasable: computed.releasable,
      receipt,
      taskId,
      leaf: parsed.leaf,
      receiptUrl: parsed.receiptUrl,
      failedChecks: parsed.failedChecks.map((c) => c.id || 'check'),
    });
    if (computed.state === 'pending-finality') {
      log(
        `NOTICE: Pay on Complete: complete inside the appeal window. Releasable is false ` +
          `until ${appealDeadline}. Rerun with the receipt artifact restored as ` +
          'prior-receipt-file after the deadline, or with appeal-waived: true and a ' +
          'real waiver, to flip releasable to true without re-judging.'
      );
    } else if (!computed.releasable && parsed.verdict === 'complete') {
      log(
        `WARNING: Pay on Complete: complete verdict held (${computed.reason}). ` +
          'Releasable is false; no payment should release for this commit.'
      );
    }
    log(
      `Tribunl verdict: ${parsed.verdict}. Passed ${parsed.passedCount} of ${parsed.checks.length} checks.` +
        (parsed.receiptUrl ? ` Receipt: ${parsed.receiptUrl}` : '')
    );
    if (parsed.verdict === 'reject' && failOnReject) {
      return fail(
        'Tribunl verdict is reject. See the receipt artifact for the failed checks.'
      );
    }
    return 0;
  } catch (err) {
    if (!releaseEmitted) {
      try {
        emitHeld(err && err.code === 'timeout' ? 'timeout' : 'error');
      } catch {
        // Outputs are best-effort on the error path; the failure stands
        // and absence of outputs means held downstream.
      }
    }
    return fail(err && err.message ? err.message : String(err));
  }
}

if (require.main === module) {
  run(process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.log(`ERROR: ${err && err.message ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  );
}

module.exports = {
  CAPS,
  DEFAULT_BASE_URL,
  getInput,
  parseBool,
  truncateToCap,
  normalizeState,
  buildDiffDeliverable,
  gitDiff,
  createTribunlClient,
  pollToTerminal,
  parseVerdictTask,
  taskState,
  findCheckoutUrl,
  checklistIdFor,
  deriveIdempotencyKey,
  computeReleaseState,
  buildReceipt,
  renderDotenv,
  dotenvValue,
  run,
};
