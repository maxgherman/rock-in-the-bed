# Cloud live verification, adapter fix and cleanup (2026-11-30)

## Live natural exhaustion on Fargate: passed

On 2026-11-30, after fixing the GPT-OSS-20B tool-calling regression below and
passing all **70 offline tests** on both the host and inside the rebuilt
`linux/amd64` Docker image (`bridge-fix-20261130-01`, digest
`sha256:188c183180da8841b70a22196a145f3234d4611d6426509bed6fc7afead42d7c`), we
updated `rock-in-the-bed-worker` and ran a live job while the personal ChatGPT
Codex subscription was genuinely exhausted (no `--simulate-allowance`, no
`continuationPrompt`).

- Job: `bridge-fix-slug-20261130-01`; task ID
  `ac866d43bea746618ce0351eab120e8a`; duration 59s; exit code `0`.
- Operational CloudWatch events: `preparing` -> `running` -> `completed`.
- The worker hit natural subscription exhaustion, automatically handed off to
  Bedrock GPT-OSS-20B through the updated adapter, updated `slug.mjs`, and
  passed `node test.mjs`.
- A matching local run on the same exhausted subscription confirmed the exact
  App Server error sequence (`codexErrorInfo: usageLimitExceeded` on `error` and
  terminal `turn/completed`), setting `automaticExhaustionTested: true`,
  `completedProvider: "bedrock"`, `acceptanceCheck: "passed"`, 4/4 completed
  Bedrock requests, 1 native `apply_patch` call, and **0 stderr errors**.

Note: Both live natural-exhaustion runs hit the usage limit on turn 1 before
edits began. Mid-task natural exhaustion (after partial edits in an active
session) and interrupted/failed tool recovery remain unvalidated.

## Multi-task series regression and adapter fix

Immediately after the passing `planned-handoff-20261130-01` run, three varied
planned-continuation jobs (`series-slug-20261130-01`,
`series-invoice-20261130-01`, `series-tags-20261130-01`) all passed their
subscription `initialCheck` and failed in the Bedrock leg:

- `series-slug-20261130-01` (`68cc7bac13e148a0be0c58c40aae022b`, exit 1): 7/7
  budgeted Bedrock requests consumed; 8th rejected by the planning budget after
  repeated `unsupported call: exec`.
- `series-invoice-20261130-01` (`b6b3864f94de4db39ad54deba1cedd3d`, exit 1):
  7/7 budgeted Bedrock requests consumed; 8th rejected by the planning budget
  after repeated `unsupported call: exec`, `exec<|channel|>commentary`, and
  `execcommentary`.
- `series-tags-20261130-01` (`292a844fb5bb49708c90b3551d93c39d`, exit 1): 5/5
  Bedrock requests, exact marker recall, 4× `unsupported call: exec`, and
  `finalCheck: failed`.

Root cause from inspecting the real captured fork payload:

- During the subscription stage, Codex runs commands and patches via a JS-REPL
  custom tool named `exec`. The initial adapter converted those historical
  `custom_tool_call(name="exec")` items into callable `function_call(name="exec")`
  records even though `exec` does not exist in GPT-OSS-20B's active tool set
  (`exec_command`, `write_stdin`, `apply_patch`), while dumping ~30 KB of
  retired `additional_tools` schemas into a developer message.
- GPT-OSS-20B imitated those calls, occasionally appending Harmony channel
  markers (`<|channel|>commentary`, `commentary`) onto tool names, and burned
  through the 7-request planning budget.

Fix in `local/oss-bridge.mjs` and `local/gpt-oss-catalog.json`:

- Non-callable historical tool calls and paired outputs (such as `exec`) are
  preserved verbatim as `assistant`/`developer` text history instead of fake
  `function_call` items; active wrapped freeform tools (`apply_patch`) remain
  paired function calls.
- `additional_tools` now emits a concise developer summary of retired vs.
  currently callable tools (shrinking the captured fork payload from 114.8 KB
  to 84.1 KB).
- `responseTranslator` strips Harmony prefixes/channel suffixes (`functions.`,
  `<|...`, trailing `commentary`/`analysis`/`final`) **only** when the cleaned
  name exact-matches an active declared tool, audited via `sanitizedToolNames`.
- `gpt-oss-catalog.json` explicitly directs GPT-OSS-20B not to call `exec` and
  to invoke `exec_command` and `apply_patch` directly.

Re-running the exact saved 2026-11-28 `exec`-history thread locally dropped
Bedrock usage from **12 requests and 6 router errors** to **4 requests and 0
stderr errors** in 11s (with 1 live Harmony `apply_patch` sanitization, exact
marker recall, and `stage-2 passed`).

## Cloud planned continuation: passed

Earlier on 2026-11-30, a real Fargate job used the cloud worker's planned
continuation mode. A subscription-backed App Server turn completed the first
coding task; the worker checkpointed the checkout and forked its history to
GPT-OSS-20B on Bedrock for a separate follow-up. The saved journal recorded
`planned-continuation`, not a simulated or actual allowance failure.

- Job: `planned-handoff-20261130-01`; task ID
  `f37eda6252b24a72a9cfb9452dc3e0c8`.
- Source provider `openai`; target provider `bedrock-oss-bridge`; final provider
  `bedrock`. All five Bedrock requests returned HTTP 200 and completed events.
- The final independent check passed; the tracked test file was unchanged, and
  the greeting file changed after the handoff checkpoint.
- The continuation response included the exact synthetic marker from the first
  prompt. The follow-up prompt did not contain it, and it was absent from the
  final workspace. The checkpoint captured hashes rather than file contents, so
  this last check did not independently establish marker absence at the exact
  moment of handoff.
- A read-only verification task inspected the private EFS report, checkout and
  marker match without printing the marker.

Prior to that run, `cloud-smoke-20261130-01` (task
`fb373a12c7f04471aac822b8e351b919`) passed subscription-only execution. Two
earlier synthetic-failure Fargate trials ran separately: the first stopped after
seven completed Bedrock requests when the planning budget rejected another
request (due to the `exec` tool-calling issue above); the second passed in five
completed Bedrock requests.

## AWS cleanup completed (2026-11-30)

After live verification finished, all AWS resources created for this experiment
in `us-east-1` were deleted and verified empty:

- Deleted CloudFormation stacks `rock-in-the-bed-worker` and
  `rock-in-the-bed-bootstrap` (ECS cluster, IAM roles/policies, security groups,
  EFS mount targets).
- Explicitly removed all retained resources (`DeletionPolicy: Retain`): EFS
  access point and file system (0 AWS Backup recovery points existed), versioned
  S3 input bucket (all 11 object versions/delete markers removed first), ECR
  repository (force-deleted), Secrets Manager login secret (force-deleted without
  recovery), CloudWatch log group (`/ecs/rock-in-the-bed-worker`), and all 18
  ECS task definition revisions across worker and diagnostic families.

## Earlier offline preparation validation (2026-11-29)

Prepared on 2026-11-29 before initial deployment:

- Host suite: 64 tests passed (now 70 tests after the adapter/Harmony tests).
- Local Docker cloud-ready image suite: 64 tests passed (now 70 tests).
- Both CloudFormation templates passed `cfn-lint 1.61.0` in a network-disabled
  validation container, using the `us-east-1` resource schemas.
- A network-disabled end-to-end local cloud-worker smoke run
  (`cloud-smoke-1795946285972`, evidence in `artifacts/cloud-smoke/result.json`)
  completed with its acceptance check passing using mock AWS/Codex executables,
  confirming operational stdout excluded login, prompt, and model output.

See [the cloud runbook](README.md) for deployment and cleanup instructions.
