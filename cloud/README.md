# Cloud Fargate worker runbook

This folder packages a **private, single-user, one-job ECS Fargate worker** in
`us-east-1`. It was deployed and verified live on 2026-11-30 (covering
subscription smoke, planned continuation, adapter debugging, and live naturally
occurring `usageLimitExceeded` handoff to Bedrock GPT-OSS-20B), then **completely
torn down** afterward. No AWS stack, bucket, repository, secret, IAM role, EFS
file system, log group or ECS task is currently provisioned.

Publishing an image, uploading inputs, provisioning stacks and running a job are
all explicit manual actions; nothing in these scripts deploys automatically.

## What is included

| File | Purpose |
| --- | --- |
| `bootstrap.template.json` | Private versioned input bucket, immutable-tag ECR repository and empty login-secret resource |
| `worker.template.json` | ECS cluster, pinned task definition, separate execution/task roles, encrypted EFS access point, security groups and CloudWatch log group |
| `prepare.mjs` | Create a committed Git bundle and draft job manifest locally |
| `validate.mjs` | Validate the completed job manifest without AWS calls |
| `render-run.mjs` | Render a reviewable `RunTask` request without calling AWS |
| `worker.mjs` | Download pinned inputs, restore login, check out the commit and execute the existing task runner |
| `*.example.json` | Placeholder-only deployment parameters, job and launch configuration |

There is no ECS service, inbound App Server endpoint, load balancer, schedule,
automatic retry, GitHub token or automatic push/merge. Each job leaves its edited
checkout and evidence on EFS for inspection. The existing repository instructions
remain in place.

## Authentication scope

This setup is for personal headless use, not a shared subscription-backed
service. OpenAI documents device-code login and copying an existing login cache
for [headless machines](https://learn.chatgpt.com/docs/auth#login-on-headless-devices).
Its [App Server documentation](https://learn.chatgpt.com/docs/app-server#auth-endpoints)
separately says App Server authentication is not permitted for commercial or hosted
services. Confirm the intended remote use and account/workspace permissions before
deploying; a service for other users needs an appropriate supported authentication
integration. This template does not grant that approval.

The bootstrap template creates an **empty** Secrets Manager resource. After
review, populate it from a valid personal ChatGPT `auth.json` using a file argument.
No token is placed in CloudFormation parameters, image layers, task overrides,
Docker environment configuration or CloudWatch logs. The worker fetches the secret
with its task role and keeps login files at mode 0600 on encrypted EFS.

A stack has one active job at a time, enforced by an exclusive EFS account lock.
The initial login is seeded from Secrets Manager, and the last cleanly reported
refreshed login is retained locally for the next job. A changed secret version
explicitly replaces that retained login. The worker has no permission to write
Secrets Manager. Abrupt termination can still require a fresh login/secret update.
Do not share a login across worker stacks or concurrent deployments.

## Storage and runtime

- `/data` is encrypted EFS with TLS, IAM authorization and a UID/GID 1000 access
  point. It holds jobs, checkout edits, raw transcripts, reports and private logins.
- `/scratch` is task-local ephemeral storage. `CODEX_SQLITE_HOME` points there for
  each job, while rollouts remain durable on EFS. This follows OpenAI's
  [NFS guidance](https://learn.chatgpt.com/docs/environments/network-file-systems#run-independent-batch-jobs).
  An offline SQLite file snapshot is retained after the child exits. Interruption
  can lose database-only state; durable rollouts are not a complete DB backup.
- `/tmp` is another writable ephemeral volume. The image declares both local
  volume paths so Fargate can initialize their permissions from the image.
- The worker runs as UID/GID 1000 with a read-only root filesystem and dropped
  Linux capabilities. It uses the explicit outer-container execution boundary.
  Fargate runtime markers are accepted without Docker's `/.dockerenv` marker.
- The initial task size is 2 vCPU / 4 GiB with 40 GiB ephemeral storage. This is a
  test configuration, not a measured production capacity recommendation.

A job ID is consumed as soon as preparation begins. Reusing it is refused even
after failure. The global account lock is removed on normal exit. If a task is
killed abruptly, inspect its retained state and ensure the old ECS task has
stopped before clearing a stale lock or submitting a deliberate replacement job.
Never use job-ID changes as an automatic retry loop.

## IAM and networking review

Deploy in `us-east-1`, using an existing VPC and **two subnets in different AZs**
for EFS mount targets. Both must belong to the selected VPC. The templates do not
create a VPC, NAT gateway, route table or VPC endpoints.

Tasks need outbound HTTPS to OpenAI, Bedrock Mantle and AWS bootstrap services,
plus NFS/TLS to EFS. There is no task-security-group ingress. Use either private
subnets with existing NAT/outbound access, or explicitly enable a public IP for
public subnets. The renderer defaults to `assignPublicIp: DISABLED`; that alone
does not provide outbound access. DNS resolution and the subnet's routes/NACLs
must also work. The Docker host-network workaround is not used on Fargate.

The execution role can pull the configured ECR repository and write operational
log streams. The task role can read versioned objects only under `inputs/`, read
one login secret, mount/write the EFS access point, check model availability and
invoke GPT-OSS-20B through Mantle. It cannot push images, publish S3 results,
change IAM or subscribe to Marketplace models.

Mantle authorizes `bedrock-mantle:CreateInference`, rather than Runtime's
`bedrock:InvokeModel`. The policy restricts it to account projects in `us-east-1`
with `bedrock-mantle:Model = openai.gpt-oss-20b`, following the
[AWS authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_bedrock-mantle.html).
These least-permission policies were verified live on ECS Fargate on 2026-11-30.
Model access must already be enabled in the account.

ECS role discovery is forwarded to the AWS CLI only when resolving Bedrock
credentials. The agent environment strips AWS credential routes. Task-role
permissions still belong to the workload: this is a trusted-code worker, not
isolation for hostile or multi-tenant code. The application request/cost guard
is not an AWS account billing cap.

## Planned two-stage continuation

A job manifest can include `continuationPrompt` alongside `prompt`. The worker
runs `prompt` on the subscription first, waits for its successful settled turn,
then forks that conversation to Bedrock with the distinct continuation prompt.
The same checkout, checkpoint, Bedrock request budget and no-automatic-retry
policy apply. An initial failure stops the job rather than triggering this planned
handoff. An optional `initialCheck` runs after the subscription turn and blocks the
handoff if it fails; the optional `check` runs after the Bedrock turn. Reports record
`plannedContinuation`, the fork providers and a `planned-continuation` journal
transition; this mode does not test real allowance exhaustion.

Both prompts and saved histories are private job data. To test conversation recall,
put a synthetic marker only in the first prompt and ask for it in the second;
verify it was not written to files before the switch.

## Review and validate locally

```sh
npm test
cfn-lint cloud/bootstrap.template.json cloud/worker.template.json -r us-east-1
docker build --platform linux/amd64 --network=host -t rock-in-the-bed:cloud .
ROCK_DOCKER_IMAGE=rock-in-the-bed:cloud node container/run.mjs test
```

The templates were checked with `cfn-lint 1.61.0` and deployed cleanly in
`us-east-1`. Linting and unit tests do not contact AWS APIs. There is no automatic
deployment command in these scripts.

Package a clean, committed SHA-1 Git repository into a **new directory outside
that repository**. Its parent directory must already exist:

```sh
node cloud/prepare.mjs --repo /path/to/repository \
  --prompt-file /path/to/task.md --job-id example-001 \
  --out /path/outside/repository/example-001
```

This creates `source.bundle` and `job.draft.json`. Dirty repositories are refused
because a Git bundle contains committed history, not uncommitted working files.
Review the bundle/history as private source data. The worker accepts bundles up
to 256 MiB. Add or edit `check`, time limits and the budget in the draft as needed.

EFS, backup storage, Secrets Manager, image storage, logs, public IPs/NAT and
task runtime incur AWS charges whenever the stacks are provisioned.

## Provision and publish

Use the existing `dev` profile; complete MFA in your terminal when needed. Review
the resource and IAM changes first. Bootstrap has no IAM roles; the worker stack
requires `CAPABILITY_IAM`:

```sh
aws cloudformation deploy --profile dev --region us-east-1 \
  --stack-name rock-in-the-bed-bootstrap --template-file cloud/bootstrap.template.json
```

Read bootstrap outputs for the input bucket, ECR repository URI/ARN and secret
ARN. Populate the login secret using a file, without displaying its contents:

```sh
aws secretsmanager put-secret-value --profile dev --region us-east-1 \
  --secret-id YOUR_LOGIN_SECRET_ARN --secret-string file:///path/to/auth.json
```

Build the Linux/amd64 image, authenticate Docker to the output ECR registry, tag
with a unique immutable tag and push it. Use `aws ecr get-login-password` piped
directly to `docker login --password-stdin`; do not print or save that password.
Read the pushed image digest and place the **digest URI** in a local copy of
`parameters.example.json`, together with the matching repository ARN, bootstrap
bucket/secret outputs, VPC and subnet IDs. Tags are not accepted for deployment.

The AWS CLI deploy command accepts key/value parameter overrides; use the
parameters file with `create-stack` for the first worker stack:

```sh
aws cloudformation create-stack --profile dev --region us-east-1 \
  --stack-name rock-in-the-bed-worker --template-body file://cloud/worker.template.json \
  --parameters file:///path/to/parameters.json --capabilities CAPABILITY_IAM
```

Wait for stack completion and inspect failures before doing anything else. Do not
start jobs while EFS mount targets or role policies are still being created.

## Publish one pinned job

1. Upload `source.bundle` with `aws s3api put-object` to the draft's `source.key`
   under the bootstrap bucket. Record the returned **VersionId**.
2. Set `source.versionId` in the draft, keeping the generated SHA-256 and commit.
   Finalize its prompt/check and save it as `job.json`.
3. Validate it locally with `node cloud/validate.mjs /path/to/job.json`.
4. Upload it with `s3api put-object` under `inputs/jobs/example-001.json`. Record
   that manifest's **VersionId** separately.
5. Copy `run.example.json` locally. Fill in the worker cluster ARN, task-definition
   ARN including its revision, prepared subnet/security-group IDs, manifest key
   and manifest version. Choose public-IP behavior for the existing network.
6. Render a new request file without calling AWS:

```sh
node cloud/render-run.mjs /path/to/run-config.json /path/to/run-task.json
```

Review that file, then launch the job:

```sh
aws ecs run-task --profile dev --region us-east-1 --cli-input-json file:///path/to/run-task.json
```

The renderer sets `count: 1`, Fargate Linux platform 1.4.0, no ECS Exec and a
stable idempotency token. Overrides contain only the manifest key/version; there
is no prompt, login or AWS key in them. Inspect the response's `failures` array
and task ARN before assuming a task started. No component schedules a retry.

## Observe, inspect and recover

CloudWatch receives JSON events with job ID and `preparing`, `running`,
`completed` or `stopped`. Model answers, commands, prompts and raw provider output
are retained as private EFS files rather than forwarded to the log driver.

`/data/jobs/JOB_ID/cloud-status.json` points to the task report when available.
The job directory also retains its manifest, source bundle, detached checkout,
private task logs, model histories and completed SQLite snapshot. Review the
checkout and run its checks before manually transferring or publishing changes.
There is no automatic push or upload of results.

For a stuck job, use `aws ecs stop-task` with its task ARN, wait until ECS reports
`STOPPED`, then inspect EFS from an authorized recovery host/task. Preserve the
job directory. A consumed job ID is not reopened automatically. Clear a stale
`.account.lock` only after confirming the prior task is stopped, refresh the
login secret if necessary, and choose a new job ID only for a consciously
reviewed new attempt. A new attempt may repeat already completed external effects.

Deleting the stacks removes compute definitions, IAM and mount targets, but the
input bucket, image repository, login secret, EFS/access point and log group have
retention policies (`DeletionPolicy: Retain`). Delete retained resources
explicitly (including all S3 object versions/delete markers, any AWS Backup
recovery points, and deregistered ECS task definition revisions) when tearing
down an experiment; stack deletion alone is not a complete cost cleanup.

## Recorded results

See [cloud results](RESULTS.md) for the live ECS Fargate trials, adapter fix,
natural subscription-exhaustion verification, full AWS cleanup, and offline
preparation validation.
