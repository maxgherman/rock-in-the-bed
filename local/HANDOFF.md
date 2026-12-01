# Automatic handoff: live continuation passed

The two-stage experiment now has an opt-in orchestrator. After the initial
subscription task, it attempts stage 2 on the same subscription thread. Successful
work stays there. An explicit terminal allowance failure can trigger one Bedrock
fork, preserving the current workspace and conversation history.

This guide describes the fixed continuity experiment. For arbitrary prompts and
existing repositories, use the separate [task runner](TASKS.md), which can handle
a recognized failure during its first turn. In the fixed experiment, exhaustion
during the initial stage still stops: that stage establishes the source thread
and history challenge needed for the proof.

## Offline demonstration

From `rock-in-the-bed/`:

```sh
node local/handoff-demo.mjs
```

Or build and run in Docker with a separate simulation volume:

```sh
docker build --network=host -t rock-in-the-bed:app-server .
ROCK_DOCKER_IMAGE=rock-in-the-bed:app-server \
  ROCK_DOCKER_VOLUME=rock-in-the-bed-handoff-sim node container/run.mjs test
ROCK_DOCKER_IMAGE=rock-in-the-bed:app-server \
  ROCK_DOCKER_VOLUME=rock-in-the-bed-handoff-sim node container/run.mjs simulate
```

The Docker simulation forces `--network=none`, loads no credentials, and makes no
model calls. Both provider callbacks are deterministic fixtures. It performs a
completed, non-idempotent file append before emitting the simulated limit error,
then checks that the append appears exactly once after the fallback. Evidence is
saved under the simulation run's `handoff/` directory.

## Decision and recovery policy

Subscription work now uses Codex App Server over local stdio. The client waits
for `turn/completed` with a matching thread and turn ID, then waits for the
server process to exit. Only `status: failed` with structured
`codexErrorInfo: usageLimitExceeded` can permit a switch. If that field is absent
from the terminal turn, the last matching non-retriable error notification can
supply it. Message text and raw `codex exec` error codes never trigger fallback.

An `error` notification with `willRetry: true` leaves the turn active. Usage
percentages, reset timestamps and `rateLimitReachedType` updates are recorded
when emitted but do not independently trigger a switch. If the turn eventually
completes successfully, the work stays on the subscription route. OpenAI documents
both [these structured events](https://learn.chatgpt.com/docs/app-server#errors)
and [continued active turns after a usage limit](https://learn.chatgpt.com/docs/pricing#what-happens-when-you-hit-usage-limits),
subject to fair-use limits.

The pinned CLI's generated schema confirms these fields. A naturally exhausted
subscription trace is still needed before claiming live quota detection has
been validated. Unknown errors and client-interaction requests stop.

The App Server uses a private `RUN_DIRECTORY/codex/` home seeded only with the
ChatGPT login, because the pinned server does not accept the CLI's config-ignore
flags. The Bedrock fork uses that same home and persisted histories. Refreshed
tokens stay there; the host login is not overwritten. Raw App Server transcripts
are saved beside the normalized lifecycle logs. Protect this directory as login
and task data. Old sources without this home can still use the explicit manual
continuity path, but cannot be resumed by the new automatic App Server path.

Timeouts, malformed streams, unfinished tools, failed tools and unknown tool states
also stop. Completed tool outputs remain in the saved history. The orchestrator
hashes project files, records a checkpoint and verifies it again immediately
before starting the fallback process. It does not execute old tool calls itself.
The continuation prompt asks the model to inspect current files and preserve
completed work. That does not guarantee a model will never choose to repeat a
command; background jobs and external side effects remain outside this proof.

Each run has an exclusive handoff lock and an atomically written `handoff.json`.
The started state is saved before launching either leg. A previous attempt,
including a failed or interrupted fallback, is never retried automatically.
Inspect the saved logs, workspace and journal before manual recovery. A crash
can leave the lock file behind; do not remove it while a process is still running.

## Request and estimated spending budget

Automatic mode currently supports only GPT-OSS-20B in `us-east-1` through the
adapter. It defaults to:

- At most 8 Bedrock requests and 4096 output tokens per request.
- A USD 1 estimated budget, with planning rates of USD 1 per million input tokens
  and USD 1 per million output tokens. These are conservative planning assumptions,
  not a claim about the current AWS price.
- Reserving a full 128,000-token model context plus capped output before every
  forwarded request. At these defaults, seven reservations fit the budget.
- Persisting each reservation in `bedrock-budget.json` before sending a request.
  Failed or uncertain requests are never refunded, and provider retries are disabled.
- Rejecting non-default service tiers.

The estimate is only as good as the configured planning rates and pinned model
limits. Check [AWS pricing](https://aws.amazon.com/bedrock/pricing/) when selecting
rates. This is an application guard for this run, not an AWS billing cap; it does
not constrain other processes or account usage. The explicit handoff mode used
by the earlier continuity proof remains unchanged and does not apply this budget.

## Live experiment commands

The following commands **do use the subscription and paid Bedrock inference**.
They are separate from the offline demo above.

For a synthetic limit after a real subscription stage, followed by a real Bedrock
fork using the same decision path:

```sh
ROCK_DOCKER_IMAGE=rock-in-the-bed:app-server ROCK_DOCKER_NETWORK=host \
  node container/run.mjs run --container-isolation \
  --auto-handoff --simulate-allowance --aws-profile dev --aws-region us-east-1
```

To try stage 2 on the subscription and switch only when the classifier recognizes
an actual terminal allowance failure, omit `--simulate-allowance`. A successful
subscription continuation will not invoke Bedrock. The host launcher still
prepares AWS credentials at startup so they are ready if the switch is needed.

Optional automatic-mode budget settings:

```sh
--bedrock-max-requests 8 --bedrock-max-output-tokens 4096 \
--bedrock-max-usd 1 \
--bedrock-input-usd-per-million 1 --bedrock-output-usd-per-million 1
```

Use `--dry-run` with the local harness to inspect commands and limits without
credentials or inference. The container boundary and host-network caveats from
[the Docker guide](../container/README.md) still apply. Automatic attempts use a
fresh run directory or a saved source run that has no previous handoff attempt;
relaunching the same automatic attempt is intentionally refused.

## Recorded validation

On 2026-11-28, the offline Docker simulation passed with networking disabled:
`/data/runs/simulation-1795861353150/handoff`, in volume
`rock-in-the-bed-handoff-sim`. It recorded one completed edit, one fallback
invocation and zero model requests.

The container suite covers event classification, interrupted/failed tools,
checkpointing, crash/restart refusal, request/output/cost reservations, history
adaptation and command-level routing. Command tests use mock Codex and AWS CLI
executables. They prove that successful subscription work and authentication
failures do not invoke AWS in the harness, and that an allowance failure reaches
the adapter, where an insufficient budget rejects before inference.

Earlier checks: 30 container tests and 42 host tests passed. That image tag was
`rock-in-the-bed:handoff`, with image configuration ID
`sha256:1d87545822447cbe7ab2d82fbc3b977a82fbc734f716685382d46a30432915c5`.

## Live synthetic-limit result

This earlier result used the CLI-based subscription leg and predates the new
App Server transport. It remains evidence for real Bedrock continuation, rather
than a live validation of the new subscription client.

The synthetic-limit/live-Bedrock command above passed on 2026-11-28, from
`2026-11-28T10:35:09.914Z` to `2026-11-28T10:35:36.943Z`.

- Run: `/data/runs/1795862109913-50f9956d`, volume `rock-in-the-bed-state`.
- Real subscription source: `01a221b9-1f60-7c42-bfce-d0dc61e89fd1`.
- Real Bedrock fork: `01a221b9-5568-79d3-b177-557d88a3825b`.
- The orchestrator classified the injected terminal failure as
  `subscription-allowance-exhausted` and recorded one switch to Bedrock.
- All six Bedrock requests returned HTTP 200 and `response.completed`.
- The fallback recalled the exact conversation-only marker and completed the code
  change. The unchanged independent stage-2 test passed.
- The saved journal reached `passed`. The budget ledger recorded six reservations,
  totaling 792,576 microdollars (USD 0.792576) under the USD 1 planning budget.
  This full-context reservation estimate is **not the actual AWS charge**.
- A replacement container verified the saved source/fork histories, challenge
  state and report, then passed the independent test without further model calls.

The report, handoff journal, budget ledger and tool summary are preserved in the
ignored host artifact `artifacts/docker-auto-handoff-pass-2026-11-28.json`.
Subscription allowance and paid Bedrock inference were used; no AWS infrastructure
was created or deployed.

This validates the automatic decision/checkpoint/fork path with a synthetic
allowance error and real providers. It does not validate detection of actual
subscription exhaustion: `simulatedAllowance` is true and
`automaticExhaustionTested` remains false in the report. Checking a naturally
occurring real quota failure remains the next validation.

## App Server validation

On 2026-11-29, all 53 tests passed on the host and in Docker. They cover matching
terminal errors, retry-then-success behavior, fully used allowance warnings,
wrong-thread/turn errors, unfinished tools, process death, protocol failures and
private login/history handling. Provider turns in these tests are mocked.

A separate probe used the actual pinned Codex 0.171.0 binary in a network-disabled
container. Initialization and `thread/start` succeeded with the OpenAI provider,
`never` approvals and `workspaceWrite` sandbox. It submitted no turn and made
zero model requests. Its result is
`/data/runs/protocol-probe-1795941952243/result.json` in the dedicated
`rock-in-the-bed-app-server-tests` volume. No live inference was used to validate
the transport change.
