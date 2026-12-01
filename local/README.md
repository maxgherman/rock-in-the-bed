# Subscription-to-Bedrock continuity experiment

This local Linux/macOS experiment tests a provider switch using the pinned native
Codex CLI. It deliberately switches between completed
turns in its default mode. The opt-in automatic handoff path is described separately
in [the handoff guide](HANDOFF.md), including its simulation and validation limits.

**Live result: passed with GPT-OSS-20B through a local compatibility adapter.**
See [the recorded evidence](RESULTS.md). Directly changing the native provider
was not sufficient for this saved history.

## Run

```sh
cd rock-in-the-bed
npm ci
./node_modules/.bin/codex login status
# If needed, choose ChatGPT subscription sign-in:
./node_modules/.bin/codex login --device-auth

# Authenticate your existing AWS profile, completing MFA in your terminal:
aws sts get-caller-identity --profile dev

# Inspect the commands without invoking a model:
npm run continuity -- --dry-run

# Run the two small live turns (Bedrock inference uses AWS billing):
npm run continuity -- --aws-profile dev --aws-region us-east-1 \
  --bedrock-model openai.gpt-oss-20b
```

The model and source Region must be supported and enabled in your AWS account.
The harness checks `get-foundation-model-availability` for OpenAI model/profile
IDs before inference. A model listed as active in the catalog can still be
unavailable to your account; missing agreement, entitlement, authorization, or
Region availability stops the run and is recorded in the report.
The default now uses GPT-OSS-20B through Mantle in the selected Region, with
model ID `openai.gpt-oss-20b` and the `/v1` base path. GPT-OSS Responses is not
supported on Bedrock Runtime. A direct Mantle Responses request succeeded in
this account. The completed experiment also proved tool use and conversation
recall through the adapter described below. Global/Geo model IDs select the Runtime
provider and can route inference outside the source Region.
`--subscription-model MODEL` optionally selects the first leg's model; otherwise
the pinned CLI uses its default.

The script uses your existing Codex login and AWS profile. It does not copy
credentials to files, alter global configuration, create cloud infrastructure, or fall
back to OpenAI API billing. The subscription leg requires ChatGPT authentication
and removes API-key overrides from the child environment. The Bedrock leg uses
the explicitly selected profile instead of ambient AWS access keys or bearer
tokens. It resolves the profile with `aws configure export-credentials`, so an
MFA-backed assume-role profile can use the AWS CLI's existing cache. Temporary
credentials remain in memory. For GPT-OSS they are held by the local adapter;
the Codex process receives an ephemeral loopback bearer token instead of AWS
access keys. Credentials are never written to artifacts or printed. CLI
invocations ignore personal user configuration and execpolicy rules;
model-driven tools retain the workspace-write sandbox with approvals disabled,
so commands requiring additional permission fail rather than being approved.

## What counts as passing

1. A subscription-backed turn trims whitespace in a small greeting function and
   passes a test run independently by the harness.
2. That turn receives a random token, with instructions to retain it only in
   conversation history. The token is not supplied in the Bedrock follow-up.
3. `codex exec fork SOURCE_ID` creates a Bedrock-backed thread using the source
   history and the same project directory. The source ID is explicit; the script
   never uses `--last` or resumes an unrelated user session.
4. Bedrock recalls the token, adds capitalization, and passes a second independent
   test. The harness checks that the agent did not modify the tests.
5. Saved session metadata records `openai` for the source and
   `bedrock-oss-bridge` for the adapted target, with distinct thread IDs.
   The adapter audit must additionally confirm completed HTTP-200 responses
   from Bedrock Mantle for the selected model. HTTP 200 alone is insufficient:
   a server can report a validation error inside the event stream.

The supported cross-provider operation is a **fork with history**, not changing
the provider of an existing thread in place. A generated answer saying
"bedrock-ok" is not accepted as route evidence.

## Why GPT-OSS needs the adapter

The saved subscription history contains Codex-specific `additional_tools`,
`custom_tool_call`, and `custom_tool_call_output` records. Mantle's GPT-OSS
Responses endpoint rejected that request. `gpt-oss-catalog.json` selects direct
function tools and text-only model capabilities for the pinned CLI. The local
`oss-bridge.mjs` then:

- Preserves message roles and text, using standard input-message strings for
  previous assistant output rather than provider-owned output IDs.
- Represents historical tool definitions as a developer message marked
  historical, and converts old freeform calls/results into paired function
  calls/results. Completed actions are retained as history, not replayed.
- Exposes the active native `apply_patch` tool as a JSON function to GPT-OSS,
  then translates its streamed function call back to Codex's native freeform
  patch call. This preserves real file editing rather than asking the model to
  emulate the patch tool through shell quoting.
- Removes Codex transport hints and the request for hosted encrypted reasoning.
  It rejects unknown history types rather than silently discarding them.
- Disables the collaboration namespace for this single-agent experiment. App
  and plugin tools are disabled in the CLI configuration.
- Signs and forwards requests to the fixed Mantle host and `/v1/responses`
  path, accepting only the selected model. It records request IDs, status,
  completion events, and transformation counts without logging AWS credentials.

The adapter binds an ephemeral loopback port and requires a random bearer token.
It is stopped after the leg completes. This demonstrates task continuity with
explicit history translation; it is not a claim of an unmodified native switch,
general compatibility with all Codex features, or production readiness.

## Evidence and recovery

Each run creates an ignored `artifacts/continuity/RUN/` directory containing the
disposable project, JSONL events, stderr logs, private challenge state, and
`report.json`. It also creates normal Codex session records in your Codex home.
No artifact directory is committed. Event logs can contain prompts, source, and
the synthetic challenge; review them before sharing.

If the subscription leg succeeds but AWS authentication or model access blocks
the second leg, reuse the saved source thread:

```sh
npm run continuity -- --continue /absolute/path/to/artifacts/continuity/RUN \
  --aws-profile dev --aws-region us-east-1 \
  --bedrock-model openai.gpt-oss-20b
```

Do not run concurrent continuations against the same directory. Each model turn
has a three-minute process deadline. A failure is recorded as blocked; the
script does not retry paid inference automatically or call an unrelated provider.

Even a full pass establishes continuity only at this deliberate turn boundary.
Automatic allowance detection, partial-turn recovery, replay of outstanding tool
calls, and returning to the subscription remain separate experiments.

## Sources

- [Codex provider mismatch and thread fork](https://learn.chatgpt.com/docs/app-server#resume-a-thread)
- [Non-interactive CLI](https://learn.chatgpt.com/docs/non-interactive-mode)
- [Amazon Bedrock provider](https://learn.chatgpt.com/docs/amazon-bedrock)
- [GPT-OSS-20B APIs and endpoint paths](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-oss-20b.html)
