# Live results — 28 November 2026

## Current result: PASSED through the GPT-OSS adapter

The saved subscription conversation was forked into a new Codex thread using
GPT-OSS-20B on Amazon Bedrock Mantle. A local compatibility adapter was required;
an unmodified native provider switch did not pass.

- Source thread: `01a220a5-871e-7df0-901e-782ae3685533`, provider `openai`,
  authenticated with the ChatGPT subscription.
- Successful target thread: `01a220f4-01e3-7ae1-89be-13b134926ab7`, provider
  `bedrock-oss-bridge`, forwarding exclusively to `openai.gpt-oss-20b` at
  `bedrock-mantle.us-east-1.api.aws/v1/responses`.
- Successful run: 2026-11-28 06:59:49–07:00:23 UTC.
- All 12 Bedrock requests returned HTTP 200 and emitted `response.completed`.
  AWS request IDs and translation counts are recorded in `report.json`.
- Conversation-only challenge: exact match. The token was supplied only in the
  original subscription prompt, was absent from project files before the fork,
  and was not supplied in the Bedrock follow-up. No hand-written task summary
  replaced the original history.
- Tool log reviewed: the fallback ran the stage-2 test, read `greet.mjs`, edited
  it, and reran the test successfully. The logged commands did not read the
  harness state or parent directories.
- Final behavior: `greet('  alice  ')` returns `Hello, Alice!`, retaining the
  subscription leg's whitespace trimming and adding capitalization.
- The host independently executed stage 2, returning `stage-2 passed`, and
  verified that its test file was unchanged.

The adapter preserves text and message roles, converts Codex-specific historical
tool records to standard function-call history, and uses explicit GPT-OSS model
metadata. See [the implementation notes](README.md#why-gpt-oss-needs-the-adapter).

**Limits:** this proves one small coding task continued at a deliberate boundary
between completed turns. Actual allowance exhaustion, automatic detection,
partial-turn recovery, switching back, and production reliability are untested.

Evidence: ignored run directory
`artifacts/continuity/1795844048083-198184ed/`, especially `report.json`,
`subscription.jsonl`, `bedrock.jsonl`, and `project/`. Credentials are not in these
artifacts; the synthetic challenge and prompts can appear in the event logs.

## Earlier investigation (before the successful adapter run)

Pinned CLI: `codex-cli 0.171.0`. Run:
`artifacts/continuity/1795844048083-198184ed/`.

Follow-up: [IAM audit, successful control invocations, and direct endpoint
checks](ACCESS-CHECK.md) reproduced the GPT-model access failure independently
of Codex on both Runtime and Mantle. Basic AWS authentication and control
inference succeeded. At that stage, continuity was blocked on access to a
compatible model; the later GPT-OSS experiment above resolved that path.

- Subscription authentication: existing ChatGPT login confirmed; API key overrides
  removed and `forced_login_method="chatgpt"` set for the source run.
- Source turn: completed. The agent trimmed the greeting input and passed an
  independently executed stage-1 test without modifying its test file.
- Source session: `01a220a5-871e-7df0-901e-782ae3685533`; saved provider `openai`.
- Initial Bedrock fork: a distinct thread was created:
  `01a220a5-b18a-77d1-bc1a-73e3b6d2de77`.
- Initial Bedrock model request: **blocked** with `failed to load AWS credentials`.
  The `dev` AWS assume-role profile requests MFA. The harness now resolves
  credentials via the AWS CLI so it can use an authenticated CLI cache.
- After the user completed MFA, AWS CLI credential export succeeded. A second
  distinct fork, `01a220ae-fdd8-7820-ae8c-895f59409167`, reached
  `https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses` and received
  **HTTP 403**: `openai.gpt-6-sol is not available for this account`.
- Read-only account availability checks in `us-east-1` returned
  `agreementAvailability.status=NOT_AVAILABLE`, `authorizationStatus=AUTHORIZED`,
  `entitlementAvailability=AVAILABLE`, and `regionAvailability=AVAILABLE` for
  `openai.gpt-6-sol`, `openai.gpt-6-luna`, `openai.gpt-6.1-sol`,
  `openai.gpt-5.4`, and `openai.gpt-6.2-sol`. Catalog/profile listings showed these
  models, but the runtime request and account agreement checks did not establish
  usable access. No agreement, subscription, or IAM policy was changed.
- The harness now checks account model availability before issuing an inference
  request and records the result. A working MFA session alone does not clear
  this second blocker.
- At this earlier stage, conversation-only recall, stage-2 coding, and Bedrock
  completion were not proven. Automatic exhaustion handling was not tested.

## GPT-OSS-20B follow-up

- Direct Responses request to
  `https://bedrock-mantle.us-east-1.api.aws/v1/responses`, model
  `openai.gpt-oss-20b`, returned HTTP 200, status `completed`, and text `OK`.
- UTC: 2026-11-28 06:28:24. Request ID:
  `req_4jfnym2bc4lohp6bwnxompdiktc6gcofsyaxas76r4oaotwge3nq`.
- Usage: 72 input tokens, 17 output tokens, 89 total.
- Evidence: `artifacts/gpt-oss-responses-2026-11-28.json`.
- The harness now defaults to GPT-OSS-20B through Mantle's `/v1` endpoint and
  verifies the expected Mantle provider in the fork's session metadata.
- The pinned CLI accepted the overridden provider endpoint in its strict startup
  configuration check. This validates configuration parsing, not inference.
- The first Codex continuation attempt stopped at AWS credential export: the
  `dev` profile requested MFA again. History recall, coding and tool execution
  through this model were still unproven at that point, pending a refreshed
  session. Subsequent work found the history-format incompatibility and added
  the adapter used by the successful run above.

After refreshing MFA, continue the saved source session with:

```sh
npm run continuity -- \
  --continue /home/max/projects/notes/rock-in-the-bed/artifacts/continuity/1795844048083-198184ed \
  --aws-profile dev --aws-region us-east-1 \
  --bedrock-model openai.gpt-oss-20b
```

The failed Bedrock attempt's events and errors are retained in the ignored run
directory. Continuing now archives the previous report and per-leg logs before
writing new evidence. The source thread and private challenge state remain.
