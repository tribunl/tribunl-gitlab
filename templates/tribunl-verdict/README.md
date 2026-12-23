# Tribunl Verdict component

Judge a merge request diff (or an explicit deliverable) with Tribunl,
an independent evaluator, and emit a Pay on Complete releasable
signal for a downstream job. Complete releases, reject holds.
Tribunl never holds funds and never signs payments; the release job
is your own rail code.

Status: staging for the GitLab CI/CD Catalog, not published. There is
no Catalog listing yet and the include path below is a placeholder
for the future component project. Tests in this repository are mock
tests only.

## Usage

Save a Tribunl API key as a masked, protected CI/CD variable named
`TRIBUNL_API_KEY`, then include the component:

```yaml
include:
  - component: $CI_SERVER_FQDN/tribunl/tribunl-gitlab/tribunl-verdict@1.1.0
    inputs:
      api-key: $TRIBUNL_API_KEY
```

This adds a `tribunl-verdict` job in the `test` stage. By default it
judges the merge request diff against a brief from the merge request
title and description, and fails the job on a reject. To restrict
when it runs, override the job in your own `.gitlab-ci.yml`; GitLab
merges your keys over the component's:

```yaml
tribunl-verdict:
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
```

## Inputs

| Input | Type | Default | Notes |
| --- | --- | --- | --- |
| `api-key` | string | `$TRIBUNL_API_KEY` | Variable reference to a masked, protected CI/CD variable. Never a literal key. |
| `stage` | string | `test` | Pipeline stage for the job. |
| `image` | string | `node:20` | Needs Node 20+ and git. |
| `brief` | string | MR title and description | What the work was supposed to do. Max 8000 characters. |
| `brief-file` | string | (none) | File holding the brief, used when `brief` is empty. |
| `deliverable` | string | (none) | Delivered work as text. Max 40000 characters. Wins over the diff. |
| `deliverable-file` | string | (none) | File holding the deliverable. Wins over `deliverable` and the diff. |
| `diff` | boolean | `true` | Judge the MR diff when no deliverable input is set. Job sets `GIT_DEPTH: 0`. |
| `diff-base-sha` | string | `CI_MERGE_REQUEST_DIFF_BASE_SHA` | Base commit for the diff. |
| `job-type` | string | `code` | Job type sent to Tribunl. Code work sits under the core trial pool. |
| `job-value-usd` | number | `100` | Stated job value in USD. At least 25 for `code` and `core`. |
| `rubric` | string | (none) | Optional checklist override, plain text or a JSON string. |
| `fail-on-reject` | boolean | `true` | Fail the job when the verdict is reject. |
| `base-url` | string | `https://a2a.thetribunl.com` | Tribunl bridge base URL. |
| `poll-timeout-seconds` | number | `600` | How long to wait for the verdict. |
| `poll-interval-seconds` | number | `5` | Seconds between verdict polls. |
| `fork-behavior` | string | `skip` | `skip` or `fail` on fork MRs with no API key. |
| `finality` | string | `appeal-window` | Pay on Complete finality: `appeal-window` or `immediate`. See below. |
| `appeal-waived` | boolean | `false` | Losing party waived appeal. Only with a real waiver. |
| `idempotency-key` | string | derived | Dedupe key for the downstream release step. |
| `rail-job-id` | string | `project/path!mr@sha` | Job id on your rail, bound into the receipt. |
| `prior-receipt-file` | string | (none) | Restored receipt from the first run; finalizes with no new submit. Set but unreadable holds and fails. |
| `receipt-file` | string | `tribunl-receipt.json` | Receipt JSON artifact path. |
| `output-env-file` | string | `tribunl-output.env` | Dotenv outputs artifact path. |

Brief plus deliverable must stay under 120000 characters total.
Oversized briefs and diffs are truncated to their caps with an
explicit note inside the submitted text saying the judge did not see
the omitted tail, and the changed files list is always included so
the scope of the change is visible even when the diff body is cut.

## Outputs

GitLab components have no formal outputs block, so the job emits a
dotenv report artifact. Downstream jobs that `need` the
`tribunl-verdict` job receive these variables, and the receipt JSON
is a file artifact. Artifacts upload `when: always`, including held
and failed outcomes. Absence of the variables also means held: gate
on the exact string `true`.

| Variable | Notes |
| --- | --- |
| `TRIBUNL_VERDICT` | `complete`, `reject`, `skipped`, or `auth-required`. |
| `TRIBUNL_RELEASABLE` | Pay on Complete release signal, string `true` or `false`. |
| `TRIBUNL_STATE` | `released`, `pending-finality`, or `held`. |
| `TRIBUNL_REASON` | Why payment is held or pending. Empty when releasable. |
| `TRIBUNL_APPEAL_DEADLINE` | When the 48 hour appeal window ends. |
| `TRIBUNL_IDEMPOTENCY_KEY` | Dedupe key for the downstream release step. |
| `TRIBUNL_TASK_ID` | Tribunl task id. |
| `TRIBUNL_LEAF` | Evidence leaf for the verdict. |
| `TRIBUNL_RECEIPT_URL` | Public receipt URL. |
| `TRIBUNL_FAILED_CHECKS` | Comma-separated ids of failed checks. Empty when all pass. |

## Pay on Complete

`TRIBUNL_RELEASABLE` is `true` only on a signed complete verdict that
is final. Reject, payment required, judge error, timeout, unknown
verdict, unsigned verdict, fork skip, and invalid input all hold.
Finality defaults to the 48 hour appeal window: complete inside the
window is `pending-finality`, and a rerun after the deadline with the
receipt artifact restored as `prior-receipt-file` (or with a real
appeal waiver) finalizes from the recorded receipt with no new
judging and no new charge. Finality is pinned in the receipt;
switching to `immediate` after seeing the verdict does not release.
`finality: immediate` is explicit opt-in chosen before judging.

Dotenv variables are available in a downstream job's script, not its
`rules`, so gate inside the script and dedupe the release on
`TRIBUNL_IDEMPOTENCY_KEY`. Full example:
[examples/pay-on-complete.gitlab-ci.yml](../../examples/pay-on-complete.gitlab-ci.yml).
Spec: [Pay on Complete v0.1](https://thetribunl.com/standard/pay-on-complete-0.1/).

## Data flow

The brief and deliverable (by default, your merge request diff) are
sent to `https://a2a.thetribunl.com` over HTTPS with the API key in
the `X-API-Key` header. The key is never printed, is redacted from
log lines and errors, and never appears in the dotenv outputs or the
receipt. Pass it only as a variable reference to a masked, protected
CI/CD variable. Judging a diff means sharing that diff with Tribunl.
