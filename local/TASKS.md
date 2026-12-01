# Run your own task

The task runner accepts a text prompt and an existing Git repository. It submits
that prompt directly through the Codex subscription. If an explicit terminal
allowance error occurs, it checkpoints the current repository and continues in
one Bedrock fork using the saved thread and original prompt.

It does not create experiment files, replace project instructions, reset changes,
commit work, or require a marker/JSON answer. Existing `AGENTS.md` files remain
in place. The fixed continuity experiment remains a separate command.

## Local use

From `rock-in-the-bed/`, after installing dependencies and signing in to Codex:

```sh
npm ci
npm run task -- --repo /path/to/repository \
  --prompt 'Fix the failing parser tests and explain the change.' \
  --check 'npm test'
```

Prompts can also come from a UTF-8 file or stdin:

```sh
npm run task -- --repo /path/to/repository --prompt-file /path/to/task.md
npm run task -- --repo /path/to/repository --prompt-file - < /path/to/task.md
```

Omitting both prompt flags reads stdin. Whitespace, Unicode and literal shell
syntax in the prompt are preserved; prompts are passed to Codex through stdin,
not executed as shell commands. Input is limited to 1 MB and the selected models'
context limits still apply. This interface accepts text, not image attachments.

`--repo` defaults to the Git worktree containing the current directory; an explicit
path is recommended. A subdirectory resolves to its containing worktree root.
The runner works on that repository in place, preserving existing changes.

Inspect the plan without credentials, model calls or edits:

```sh
npm run task -- --repo /path/to/repository --prompt-file /path/to/task.md --dry-run
```

## Planned continuation

Supply `--continuation-file /path/to/follow-up.md` to deliberately fork a
successfully completed subscription turn to Bedrock with a separate follow-up.
An optional `--initial-check COMMAND` runs before the fork, and the final
`--check` runs after Bedrock. If the initial turn fails, the planned
handoff stops; it does not treat the failure as a successful stage. The handoff
journal records `planned-continuation` rather than allowance exhaustion.

## Completion, checks and state

A final answer can be ordinary text. A successful model turn produces a report
with `status: completed`; this is not proof that the requested change is correct.
The optional `--check` command runs once in the repository after the final turn,
using `/bin/sh -c`. Its result is recorded separately as `passed` or `failed`.
A failed check stops the run with a nonzero exit code and is never retried
automatically. The command is supplied explicitly by you; model output does not
select it.

State defaults to `~/.local/state/rock-in-the-bed/tasks/`, or `ROCK_RUN_ROOT` when
set. Override it with `--run-root /path/outside/the/repository`. State must live
outside the selected repository so its logs cannot interfere with checkpoints.
Each run stores:

- The original `prompt.txt` and final `result.txt`, when available.
- Subscription/Bedrock JSON event logs and stderr logs.
- `handoff/handoff.json`, `report.json`, and any Bedrock reservation ledger.
- Check-command output, when a check was requested.
- A private `codex/` home containing the subscription login and both providers'
  saved histories. App Server loads no host user config, and any refreshed tokens
  stay in this run's home.

Run directories are private to the user and files containing prompts/logs are
created with mode 0600. Treat these as task data and review before sharing.

The runner takes an exclusive `rock-in-the-bed.lock` in the worktree's Git
metadata directory. Normal completion releases it. An interrupted run can leave
it behind: inspect the saved run and make sure its processes have stopped before
removing the lock or launching a new attempt. There is no automatic resume or
retry command. Submitting the same prompt again is a new task that may repeat
side effects.

## Handoff policy and limits

The existing [allowance classifier and spending guard](HANDOFF.md) apply without
an `--auto-handoff` flag. The source ID is discovered from the first turn, so an
allowance failure during that turn can trigger the handoff if the thread and its
provider metadata have been persisted. No source thread means no automatic fork.
The subscription leg uses App Server, waits through retry notifications, and
switches only after a matching failed turn with structured `usageLimitExceeded`
and a stopped server process. A successful active turn is allowed to finish even
if usage updates report a full allowance. English error text is not a signal.
Authentication errors, generic throttling, timeouts, unfinished/failed tools and
unknown events stop without paid fallback.

Git-tracked files and non-ignored untracked files form the repository checkpoint.
Dependencies and other ignored files are excluded. Symlink targets are recorded
without following them. Submodules, special files and tracked paths with symlink
parents stop for review. Concurrent changes detected before starting Bedrock also
stop the run. External effects and ignored files are outside this checkpoint;
the continuation instructions cannot guarantee that a model never repeats a
command.

The per-process timeout defaults to 900 seconds, configurable with
`--timeout-seconds`. On POSIX systems a timeout or interrupt terminates the
process group, including child commands. Completed actions are not undone.

Bedrock currently uses GPT-OSS-20B in `us-east-1`. The default guard allows at most
8 requests, caps output at 4096 tokens per request, and reserves full-context costs
against a USD 1 planning budget. With the default planning rates, seven requests
fit. Use the existing `--bedrock-max-requests`, `--bedrock-max-output-tokens`,
`--bedrock-max-usd`, `--bedrock-input-usd-per-million` and
`--bedrock-output-usd-per-million` flags to configure it. These planning rates
are assumptions, not current AWS prices or an account billing cap.

Locally, AWS credentials are resolved only if a handoff is needed, using
`--aws-profile dev` by default. API billing overrides and AWS credential routes
are stripped from agent/check environments. Temporary AWS credentials stay with
the adapter; the Bedrock Codex child receives its loopback bearer token.

## Docker use

Build the updated image, then select a regular checkout:

```sh
docker build --network=host -t rock-in-the-bed:app-server .
ROCK_DOCKER_IMAGE=rock-in-the-bed:app-server ROCK_DOCKER_NETWORK=host \
  node container/run.mjs task --repo /path/to/repository \
  --prompt-file /path/to/task.md --container-isolation --check 'npm test'
```

The host reads the prompt file before starting Docker and passes the prompt and
runtime credentials through stdin. Prompt files do not need to be mounted.
The selected Git checkout is mounted read/write at `/workspace`: edits affect the
host repository and survive removal of the container. The checkout must be
writable by the image's UID 1000. Linked worktrees with external Git metadata
are supported by the native runner, but not this Docker mount path.

The launcher seeds the login under `/data/codex`. Each task then uses a private
`RUN_DIRECTORY/codex/` home with its own auth and histories, shared by both legs.
It loads no host user config. Refreshed tokens stay with that run and do not
overwrite the host login. Task state remains under `/data/runs` in the named
volume. An explicit Docker `--run-root` must stay under `/data/runs`.
The existing `verify` command is for the fixed continuity experiment, not generic
tasks; review their report and run your own checks against the host checkout.

The host launcher prepares AWS credentials up front, while the task runner makes
no Bedrock requests unless the handoff classifier accepts a failure. Host
networking and the explicit `--container-isolation` flag were required on the
development host; see [the Docker boundary notes](../container/README.md). With
that flag, Codex's inner sandbox is disabled, so use trusted repositories/tasks:
agent commands can access the selected checkout and writable container state,
including its persisted login. The launcher does not mount the Docker socket or
host home directory. It does not create AWS infrastructure.

## Validation

The task path is tested with deterministic mock Codex/AWS executables and a local
fake response server, including arbitrary prompt transport, first-turn handoff,
credential separation, completed-edit preservation, budget refusal, acceptance
checks, repository locking and process-group termination. No live inference was
used to validate this extension. The earlier live-provider proof remains the
fixed experiment's evidence, and naturally occurring quota detection is still
unvalidated.

On 2026-11-29, all 42 tests passed on the host and in the task-capable Docker
image. A separate Docker entrypoint smoke check ran with networking disabled,
fake credentials and mock Codex. It preserved the prompt verbatim, wrote the
result into the mounted host checkout, and passed its acceptance command. The
ignored evidence is `artifacts/docker-task-smoke/result.json`; its saved report
is `/data/runs/1795940342657-748bd181-0d10-4787-8a7c-67eaa1b8bb8c/report.json`
in the dedicated `rock-in-the-bed-task-smoke` volume. It made zero model requests.

After migrating the subscription leg to App Server, all 53 tests passed locally
and in Docker. The updated client was also checked against the real pinned
binary's initialization/thread-start protocol with networking disabled and no
model turn. See [App Server validation](HANDOFF.md#app-server-validation).
