# Rock in the bed

An experiment toward a coding workspace that uses a Codex subscription first,
then continues through Amazon Bedrock when the subscription allowance is exhausted.
The implementation runs locally with the native Codex CLI, in a Linux Docker
container, or as a private single-job ECS Fargate worker. The working files,
saved conversations, adapter and orchestrator share the same execution environment.

## Proven so far

- A subscription-backed coding task continued in a distinct GPT-OSS-20B Bedrock
  fork, with conversation-only recall, code edits and independent tests passing.
- The same workflow passed in Docker. A replacement container verified persisted
  histories and workspace state and reran the independent test without model calls.
- The opt-in orchestrator handled a synthetic allowance failure and automatically
  continued through real Bedrock inference in Docker and on ECS Fargate.
- A live ECS Fargate deployment ran planned continuation (`planned-handoff-20261130-01`)
  and exposed a GPT-OSS-20B tool-calling regression on a three-task series
  (`unsupported call: exec` and Harmony `<|channel|>commentary` leakage). Fixing
  non-callable historical tool formatting and active-tool name sanitization in
  `local/oss-bridge.mjs` cut the saved `exec`-history thread from 12 requests and
  6 router errors to 4 requests and 0 stderr errors.
- Naturally occurring subscription exhaustion (`codexErrorInfo: usageLimitExceeded`
  via App Server, with no `--simulate-allowance`) triggered automatic handoff to
  Bedrock GPT-OSS-20B and passed independent acceptance checks both locally
  (`automaticExhaustionTested: true`, 4/4 requests, 0 stderr errors) and on ECS
  Fargate (`bridge-fix-slug-20261130-01`, exit 0). All temporary AWS resources
  from the cloud trial have since been deleted and verified clean.

Mid-task natural exhaustion (after partial edits in an active session),
interrupted or failed tool recovery, larger multi-file tasks, and switching back
to the subscription after reset remain unvalidated. The orchestrator stops on
ambiguous errors or unfinished tools and refuses to retry an attempted handoff
automatically. Subscription-side detection uses App Server's structured terminal
errors; retry notifications and exhausted-allowance warnings do not interrupt a
successful turn.

```sh
npm run task -- --repo /path/to/repository \
  --prompt 'Fix the failing parser tests and explain the change.' --check 'npm test'
```

## Start here

- [Run your own prompt locally or in Docker](local/TASKS.md).
- [Cloud Fargate worker runbook](cloud/README.md) and [cloud results](cloud/RESULTS.md) —
  verified live on ECS Fargate on 2026-11-30 and torn down afterward; no AWS
  resources are currently provisioned.
- [Local setup and explicit provider switch](local/README.md).
- [Docker setup, credentials and execution boundary](container/README.md).
- [Automatic handoff, offline simulation and live commands](local/HANDOFF.md).
- [Local results](local/RESULTS.md) and [Docker results](container/RESULTS.md).

Requires Node.js 22+ for the local harness, an existing Codex subscription login,
and AWS credentials with GPT-OSS-20B access in `us-east-1` for live inference.
Docker packages its own pinned tools. Credentials are supplied at runtime.

From this directory:

```sh
npm ci
npm test
npm run continuity -- --dry-run
node local/handoff-demo.mjs
```

All 70 offline unit tests pass on the host and inside the Docker image. The dry
run and offline demo make no model requests. Live experiments consume subscription
allowance and paid Bedrock inference. Automatic mode has request, output-token
and estimated spending limits; these are application guards rather than an AWS
account billing cap.

Continuity reports and disposable projects are stored under ignored `artifacts/`
locally. Generic task reports default to `~/.local/state/rock-in-the-bed/tasks/`.
Docker uses a named state volume. Review task logs before sharing them.
The state volume contains a persistent Codex login and must be protected.
