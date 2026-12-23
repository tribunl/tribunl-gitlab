# Tribunl Verdict for GitLab CI

Judge a merge request with Tribunl, an independent evaluator, and get
the verdict where the work happens: a `tribunl-verdict` job, a
Release Signal receipt artifact, and dotenv variables a downstream
job can gate on.

Tribunl checks delivered work against a brief (the checklist the work
is judged by) inside a trusted execution environment and returns a
complete or reject verdict with a Merkle evidence bundle. Anyone can
re-check the receipt later at
[thetribunl.com/verdicts](https://thetribunl.com/verdicts). Tribunl
is verification, not permission: it never holds funds and it does not
decide whether you may merge. Your merge request approvals and
pipeline rules do that, and this component can feed them by failing
the job on a reject.

## Status: source published Dec 22, 2026, Catalog pending

Source published Dec 22, 2026. Not listed in the GitLab CI/CD Catalog yet, no published component to include yet, include path is a placeholder. Tests are mock tests 21/21: no real network call, verdict, or spend. Still needs a GitLab project under the Tribunl namespace, a Catalog release with a semantic version tag, and a live smoke pipeline. Treat the YAML as reviewed source, not a listing.

The logic is a port of the Tribunl GitHub Action v1.1.0 releasable
signal, adapted to GitLab: component inputs instead of action inputs,
a dotenv report artifact instead of step outputs, the receipt JSON as
a file artifact, and a restored prior receipt instead of the PR
comment for finalization reruns.

## Quick start (once published)

1. Get a Tribunl API key from [thetribunl.com](https://thetribunl.com)
   and save it as a masked, protected CI/CD variable named
   `TRIBUNL_API_KEY` in your project.
2. Include the component and gate your release job on
   `TRIBUNL_RELEASABLE`. See
   [examples/pay-on-complete.gitlab-ci.yml](examples/pay-on-complete.gitlab-ci.yml).

```yaml
include:
  - component: $CI_SERVER_FQDN/tribunl/tribunl-gitlab/tribunl-verdict@1.1.0
    inputs:
      api-key: $TRIBUNL_API_KEY
```

The namespace and version above are placeholders until the component
project exists. By default the job judges the merge request diff
(`base...head`, with a changed files list) against a brief taken from
the merge request title and description. A clear merge request
description makes a better brief. If your descriptions are not the
spec, pass `brief` or `brief-file` explicitly.

Component reference, inputs, and outputs:
[templates/tribunl-verdict/README.md](templates/tribunl-verdict/README.md).

## Pay on Complete: gate a release job on the verdict

The merge moment and the pay moment are the same shape: work is
delivered, an independent judge checks it against a checklist locked
before judging, complete releases, reject holds. This component emits
that signal for CI. Spec:
[Pay on Complete v0.1](https://thetribunl.com/standard/pay-on-complete-0.1/).
Guide: [thetribunl.com/pay-on-complete](https://thetribunl.com/pay-on-complete/).

`TRIBUNL_RELEASABLE` is the string `true` only on a signed complete
verdict that is final. Every other outcome holds with
`TRIBUNL_RELEASABLE=false`:

| Outcome | `TRIBUNL_STATE` | `TRIBUNL_REASON` |
| --- | --- | --- |
| Complete, final | `released` | (empty) |
| Complete, inside appeal window | `pending-finality` | `appeal-window` |
| Reject | `held` | `reject` |
| Payment required for the verdict fee | `held` | `payment-required` |
| Judge error or poll timeout | `held` | `error` or `timeout` |
| Unknown verdict value | `held` | `unknown-verdict` |
| Complete but unsigned (no leaf or signer) | `held` | `unsigned-verdict` |
| Fork skip, invalid input | `held` | `skipped` or `validation` |

Finality defaults to `appeal-window`: a complete verdict inside the
48 hour appeal window returns `pending-finality` and releasable stays
false. Rerun after the `TRIBUNL_APPEAL_DEADLINE`, restoring the
receipt artifact and passing it as `prior-receipt-file`, or set
`appeal-waived: true` with a real waiver from the losing party, and
the rerun finalizes from the recorded receipt. No new judging, no new
charge. Finality is pinned in that receipt: switching the `finality`
input to `immediate` after seeing the verdict does not release, and
the job warns instead. `finality: immediate` is explicit opt-in
chosen before judging; it makes releasable true on complete, and a
later appeal can change the record and reputation, not money already
released.

Gate the release job on the variable, and dedupe the release itself
on `TRIBUNL_IDEMPOTENCY_KEY`. A pipeline rerun can run the release
job again, so the rail call must treat the same key as the same
payment. Note that dotenv variables from a needed job are available
in the downstream job's script, not in its `rules`, so the example
gates inside the script and exits cleanly when held. Tribunl never
holds funds and never signs payments. The release job is your own
rail code: pay the seller, release escrow on your rail, or mark the
invoice payable. There is no take rate; the verdict fee is the usual
price.

One honest limit: an appeal verdict is a separate record from the
original task. Before releasing on a finalized signal, if an appeal
was filed, check the current verdict at the receipt URL. The rerun
verifies the recorded task state before flipping releasable, and
holds if it cannot verify, but it does not read the appeal ledger for
you.

## Reruns and idempotency

Submitting is not idempotent on the server side: every submit can
create a new verdict and may charge again. The derived idempotency
key is stable across reruns of the same project, commit, deliverable,
and checklist, which protects the downstream release. To protect the
judging itself, restore the first run's receipt artifact and pass
`prior-receipt-file`: when the receipt binds this exact agreement,
the job reuses it instead of submitting. If `prior-receipt-file` is
set but the file is missing or unparseable, the job holds and fails
rather than submitting, so a broken artifact restore cannot
double-charge. Clear the input to judge fresh on purpose.

## Fork merge requests

Pipelines for merge requests from a fork do not receive protected
CI/CD variables, so `api-key` arrives empty. The job detects this and
skips with a notice (the job passes, `TRIBUNL_VERDICT=skipped`,
releasable false) rather than failing every outside contribution. Set
`fork-behavior: fail` if you would rather the pipeline go red. A
maintainer can get a verdict on fork work by pushing the branch into
the target project and opening the merge request from there. Do not
unprotect the API key variable just to hand it to fork pipelines.

## Pricing and trials

A code verdict costs $2. Free trials cover the core and retail job
types, and code work (`job-type: code`) counts under core, so trial
verdicts can judge merge requests. Trial verdicts run on testnet.

When payment is needed and none is set up, Tribunl returns an
auth-required state. CI cannot pay interactively, so the job fails
with a clear message and surfaces the checkout URL when one is
provided. Set up a free trial, a prepaid balance, or a card on file
for the API key, then rerun the pipeline.

## What gets sent where

The brief and the deliverable (by default, your merge request diff)
are sent to the Tribunl bridge at `https://a2a.thetribunl.com` over
HTTPS with your API key in the `X-API-Key` header. Pass the key only
as a variable reference to a masked, protected CI/CD variable: GitLab
then masks it in job logs, and the script additionally never prints
it and redacts it from every log line and error. A literal key pasted
into `.gitlab-ci.yml` is not masked; never do that. Neither the key
nor the deliverable is written to the job log, the dotenv outputs, or
the receipt. Only sizes, the task id, the verdict, and the receipt
URL are logged. Keep that data flow in mind for private projects:
judging a diff means sharing that diff with Tribunl.

## Development

Plain Node 20, standard library only, no dependencies and no
bundler. `src/tribunl-gitlab.js` is the source of truth;
`templates/tribunl-verdict/template.yml` embeds it verbatim in a
heredoc so the component is self-contained and fetches nothing at
pipeline time. Regenerate the template after editing the source or
`scripts/template-head.yml`:

```sh
node scripts/build-template.mjs
npm test
```

Tests use `node:test` with a mocked `fetch` for the Tribunl bridge
and cover create and poll, the releasable matrix (pending finality,
immediate, waiver, unsigned and unknown holds), auth-required, poll
timeout, fork skipping, validation holds, idempotency key stability,
prior-receipt finalization with finality pinning, fail-closed
verification, key redaction, diff deliverable building, and template
structure including embedded-script drift. No test makes a real
network call or spends anything.
