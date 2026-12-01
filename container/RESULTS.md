# Docker proof: passed

The subsequent [automatic handoff experiment](../local/HANDOFF.md#live-synthetic-limit-result)
also passed with a synthetic allowance failure and real subscription/Bedrock
inference. It recorded six completed Bedrock requests within its planning budget
and passed replacement-container verification. Actual quota detection remains
unvalidated. The original explicit-switch proof is recorded below.

On 2026-11-28, a fresh two-stage experiment completed inside the packaged Linux
container. Codex started through the ChatGPT subscription, then an explicit fork
continued through GPT-OSS-20B on Amazon Bedrock Mantle in `us-east-1`.

## Clean run

- Run: `/data/runs/1795860365095-39b8851e`.
- Started: `2026-11-28T10:06:05.095Z`; finished: `2026-11-28T10:06:29.040Z`.
- Subscription thread: `01a2219e-7fac-71a2-88c8-06458ac987e6`, provider `openai`.
- Fork: `01a2219e-adef-7661-998e-8c282d24f988`, provider `bedrock-oss-bridge`.
- All five Bedrock requests returned HTTP 200 and `response.completed`.
- The adapter translated one active patch call back into Codex's native tool.
- The fork recalled the exact random marker from the subscription conversation.
  The harness checked that the marker was absent from the project before switching.
- The code change passed the unchanged independent stage-2 test.
- A new container on the same volume verified both saved histories, challenge
  state and passed report, and reran the test successfully without model calls.

The ignored host copy of the report is
`artifacts/docker-clean-pass-2026-11-28.json`. Full task logs and private challenge
state remain in the named volume, `rock-in-the-bed-state`.

## What the failed attempts taught us

The earlier container run, `/data/runs/1795859883911-4e9d6440`, first failed its
Bedrock leg despite completed HTTP responses. One attempt produced a broken edit;
another recalled the marker but did not implement the code change and attempted
an unavailable patch tool. The independent checks rejected both.

The adapter already translated historical freeform tool calls. It now also
advertises the active `apply_patch` tool as a standard function taking patch text,
then translates streamed function results back into the native Codex custom-tool
format. This lets the model use the actual patch executor rather than inventing
a shell command for it. Unit tests cover the request and response conversion.

After that fix, continuing the saved subscription thread passed at
`2026-11-28T10:04:36.879Z`, with five completed Bedrock requests. Its replacement
container check also passed. Earlier reports and per-leg logs were archived
alongside the run; the subsequent clean run above used a new project and marker.

## Runtime and limits

The image uses Node v22.23.5, Codex CLI 0.171.0 and AWS CLI 2.31.16. The 16
continuity/adapter tests passed inside the image. Credentials are supplied at
runtime through stdin; they are excluded from the image and build context.

The live run used UID 1000, a read-only root filesystem, dropped capabilities,
`no-new-privileges`, a PID limit, temporary `/tmp`, and one state volume. It did
not mount the host repository, home directory or Docker socket.

Two host-specific limitations matter:

- Docker bridge connectivity failed here, so build and live inference used host
  networking. The launcher defaults to bridge networking. Host networking allows
  access to host-local services and is recorded explicitly in the report.
- The inner Codex sandbox could not create its required namespaces. The controlled
  test used explicit `--container-isolation`: Docker supplied the execution
  boundary while the inner sandbox was disabled. Agent commands could access
  writable container state, including the persisted Codex login.

This proves packaged task continuity and persisted evidence for a small controlled
task. It does not prove automatic allowance detection, interrupted-turn recovery,
production isolation, model equivalence or reliable performance on larger tasks.
