# Docker milestone

Package the same two-stage subscription-to-Bedrock experiment in a Linux
container. Nothing is deployed to AWS. The original explicit handoff proof is
described here; the new opt-in [automatic handoff experiment](../local/HANDOFF.md)
has separate instructions and validation limits.
For arbitrary prompts and an existing checkout, use [Docker task mode](../local/TASKS.md#docker-use).
The [cloud preparation guide](../cloud/README.md) covers the separate one-job
Fargate entrypoint, task-role credentials, EFS state and local SQLite storage.

The image contains Node.js 22, Codex CLI 0.171.0, AWS CLI 2.31.16, git, the
continuity harness, and the GPT-OSS adapter. The base image is pinned by digest.
The build context is allowlisted: credentials, local artifacts and host
dependencies are excluded.

## Build and check

From `rock-in-the-bed/`:

```sh
docker build -t rock-in-the-bed:local .
node container/run.mjs check
node container/run.mjs test
node container/run.mjs sandbox
```

`check` runs the installed tools as UID 1000. `test` runs the continuity, adapter
and orchestration tests without credentials or model calls. `sandbox` performs a small
file task through Codex's inner Linux sandbox, also without model calls.

If Docker's bridge networking cannot resolve or reach package servers, build
with `docker build --network=host -t rock-in-the-bed:local .`. This workaround
was required on the development machine; it is not an application requirement.
No host or Docker daemon network settings are changed.

## Runtime boundary

The launcher always uses a non-root image user, a read-only root filesystem,
`--cap-drop=ALL`, `no-new-privileges`, a PID limit, temporary `/tmp`, and one named
state volume. Continuity runs do not mount the host repository; task mode explicitly
mounts the selected checkout read/write at `/workspace`. Neither mode mounts the
host home directory or Docker socket, or publishes a port. The adapter listens
only on loopback and requires a random bearer token.

On this host, the `sandbox` check failed because Docker blocked the user
namespaces required by bubblewrap. The experiment therefore supports an explicit
`--container-isolation` mode: Docker supplies the execution boundary, and Codex
uses `--sandbox danger-full-access` **inside that container**. Approvals remain
disabled for the fixed test task. This mode requires the dedicated image's
container marker and a non-root UID; it is not enabled by the local harness's
default configuration. Do not treat this as the same boundary as workspace-write:
agent commands can access the container's writable state, including its Codex
login. Use this mode only for controlled experiments or trusted tasks/checkouts.

This follows the documented [Codex container execution options](https://learn.chatgpt.com/docs/agent-approvals-security).
It does not require privileged mode or adding host capabilities.

## Live run

First sign in with the Codex subscription on the host and refresh the AWS profile
in your terminal if MFA is needed:

```sh
aws sts get-caller-identity --profile dev
```

If the inner sandbox check passed on your machine:

```sh
node container/run.mjs run --aws-profile dev --aws-region us-east-1
```

If using Docker as the execution boundary for the controlled test:

```sh
node container/run.mjs run --container-isolation \
  --aws-profile dev --aws-region us-east-1
```

The dev machine also required host networking for outbound requests. The explicit
override is:

```sh
ROCK_DOCKER_NETWORK=host node container/run.mjs run --container-isolation \
  --aws-profile dev --aws-region us-east-1
```

Host networking shares the host's network namespace, including access to its
local services. The root filesystem, process namespace and named-volume setup
remain containerized. This override is recorded separately from the execution
mode; the launcher defaults to bridge networking. Diagnose the host's bridge
connectivity before using this setup as a cloud deployment template.

GPT-OSS-20B through Mantle is the default model. This run consumes subscription
allowance and paid Bedrock inference. It creates a fresh disposable project in
`/data/runs/` and checks the same history marker, code change, independent tests,
and completed Bedrock responses as the native experiment.

## Credentials and state

The host launcher reads the existing ChatGPT `auth.json` and resolves the selected
AWS profile using `aws configure export-credentials`. It sends the runtime bundle
through Docker stdin. Credential values are not included in the image, build
arguments, command arguments, Docker environment configuration, or logs.

The entrypoint seeds `/data/codex/auth.json` only if absent, with mode 0600. This
is a persistent subscription login: protect the state volume accordingly. It
leaves the host login untouched and retains any tokens refreshed inside the
volume. Temporary AWS credentials are passed in memory to the harness; the
subscription child does not receive them. The GPT-OSS adapter keeps AWS
credentials while Codex receives only its local bearer token.

Default volume: `rock-in-the-bed-state`. It holds the Codex home and the run
projects/evidence. Override `ROCK_DOCKER_VOLUME` for an isolated repeat, and
`ROCK_DOCKER_IMAGE` to select another built image. No existing native experiment
files are imported into this volume.

If authentication blocks the Bedrock leg after the subscription leg has passed,
continue the container's own run directory after refreshing the host AWS profile:

```sh
node container/run.mjs run --container-isolation \
  --continue /data/runs/RUN_ID --aws-profile dev --aws-region us-east-1
```

Apply the same network override if required. Do not use the native host run path:
the container's Codex sessions and absolute workspace paths live in its volume.

## Check persistence

After a successful run, the original container is removed by `--rm`. Start a new
container on the same volume and verify the saved project and report:

```sh
node container/run.mjs verify /data/runs/RUN_ID
```

This reruns the independent stage-2 test and checks both saved Codex histories
and the saved pass/challenge state
without invoking a model. It proves persisted files and evidence are available
in another container; it does not prove recovery of an interrupted agent process.

## Current validation

- Image build: passed using build-time host networking.
- Non-root tool smoke check: passed (Node v22.23.5, Codex 0.171.0, AWS CLI 2.31.16).
- Tests inside the cloud-ready image: 64 passed, including versioned cloud inputs,
  login refresh retention, ECS role discovery and the existing handoff tests.
- Real pinned App Server initialization/thread-start probe: passed with networking
  disabled and no model turn. The migrated subscription client has not yet been
  validated against naturally occurring quota exhaustion.
- Codex inner sandbox: blocked by this host's namespace restrictions.
- Clean live container run: passed, subscription followed by GPT-OSS-20B through
  Mantle, including history recall, a patch, and the independent test.
- Cross-container persistence: passed in a replacement container without model calls.
- Automatic path with a synthetic limit and real Bedrock inference: passed, with
  six completed requests, history recall and independent coding/persistence checks.
  Actual subscription exhaustion detection remains unvalidated.

See [recorded results and limitations](RESULTS.md), including the failed attempts
that led to the active patch-tool compatibility fix.
