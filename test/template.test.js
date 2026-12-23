'use strict';

// Structural checks on the component template: inputs, dotenv outputs
// artifact, key handling, and that the embedded script is byte-equal
// to src/tribunl-gitlab.js. No network, no GitLab account needed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const template = fs.readFileSync(
  path.join(root, 'templates', 'tribunl-verdict', 'template.yml'),
  'utf8'
);
const src = fs.readFileSync(path.join(root, 'src', 'tribunl-gitlab.js'), 'utf8');

test('template declares spec inputs with types and defaults', () => {
  assert.ok(template.startsWith('# Tribunl Verdict'));
  assert.match(template, /^spec:\n  inputs:/m);
  for (const input of [
    'api-key', 'stage', 'image', 'brief', 'brief-file', 'deliverable',
    'deliverable-file', 'diff', 'diff-base-sha', 'job-type',
    'job-value-usd', 'rubric', 'fail-on-reject', 'base-url',
    'poll-timeout-seconds', 'poll-interval-seconds', 'fork-behavior',
    'finality', 'appeal-waived', 'idempotency-key', 'rail-job-id',
    'prior-receipt-file', 'receipt-file', 'output-env-file',
  ]) {
    assert.match(template, new RegExp(`^    ${input}:$`, 'm'), `input ${input} declared`);
    assert.ok(
      template.includes(`$[[ inputs.${input} ]]`),
      `input ${input} is wired into the job`
    );
  }
  assert.match(template, /type: boolean/);
  assert.match(template, /type: number/);
  assert.match(template, /- appeal-window\n        - immediate/);
});

test('api key is a variable reference, never a literal', () => {
  assert.ok(template.includes('default: "$TRIBUNL_API_KEY"'));
  assert.ok(template.includes('TRIBUNL_INPUT_API_KEY: $[[ inputs.api-key ]]'));
  assert.ok(!/TRIBUNL_INPUT_API_KEY: [^$]/.test(template), 'no literal key value');
});

test('outputs are a dotenv report plus receipt artifact, uploaded always', () => {
  assert.match(template, /^---$/m);
  assert.match(template, /^tribunl-verdict:$/m);
  assert.ok(template.includes('when: always'));
  assert.ok(template.includes('reports:\n      dotenv: $[[ inputs.output-env-file ]]'));
  assert.ok(template.includes('- $[[ inputs.receipt-file ]]'));
  assert.ok(template.includes('GIT_DEPTH: "0"'));
});

test('embedded script is byte-equal to src/tribunl-gitlab.js', () => {
  const lines = template.split('\n');
  const start = lines.findIndex((l) => l.includes("<<'TRIBUNL_SCRIPT_EOF'"));
  assert.ok(start > 0, 'heredoc start found');
  const end = lines.findIndex((l, i) => i > start && l.trim() === 'TRIBUNL_SCRIPT_EOF');
  assert.ok(end > start, 'heredoc end found');
  const embedded = lines
    .slice(start + 1, end)
    .map((line) => (line === '' ? '' : line.replace(/^ {6}/, '')))
    .join('\n');
  assert.equal(embedded + '\n', src);
});
