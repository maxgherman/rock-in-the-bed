# Bedrock access investigation — 28 November 2026

The observed blocker is specific to the tested closed OpenAI GPT models, rather
than a general inability to authenticate or invoke Bedrock. Requests made
independently of Codex reproduce the rejection on both endpoint families.
The role-policy audit found no missing inference allow. These checks do not
claim to exhaustively evaluate every organization- or service-side access rule.

## Identity and role-policy checks

- AWS profile: `dev`; Region: `us-east-1`.
- Caller role: `CdkDeployerRole` (assumed role, authenticated using MFA).
- Attached managed policy: `AdministratorAccess`.
- Permissions boundary: none. Inline policies: none.
- `SimulatePrincipalPolicy` allowed `bedrock:InvokeModel` and
  `bedrock:InvokeModelWithResponseStream`, without missing context, for the
  `global.openai.gpt-6-sol` inference profile, the account's default project,
  and the checked global/us-east-1/us-east-2/us-west-2 model ARNs.
- The inference profile exists and is `ACTIVE`.

Policy simulation is evidence about the simulated policies, not a universal
guarantee about all live authorization layers. No IAM policy was changed.

## Live controls with the same dev identity and source Region

| Check | Result |
| --- | --- |
| Nova Micro through Runtime Converse | Successful inference; 3 input / 8 output tokens |
| OpenAI GPT-OSS-20B through Runtime Converse | Successful inference; 70 input / 16 output tokens (truncated reasoning output) |
| Mantle `GET /v1/models` | HTTP 200; lists GPT-6 Sol and GPT-5.6 Luna |
| Runtime Responses, `global.openai.gpt-6-sol` | HTTP 403: model not available for this account |
| Runtime Responses, `global.openai.gpt-5.6-luna` | HTTP 403: model not available for this account |
| Mantle Responses, `openai.gpt-6-sol` | HTTP 401: model not available for this account |
| Mantle Responses, `openai.gpt-5.6-luna` | HTTP 401: model not available for this account |

The successful controls use Converse on the same Runtime hostname; they do not
prove that every Responses-specific permission or model entitlement works.
The direct Responses checks use AWS SigV4 and bypass Codex entirely. Mantle model
discovery and inference use the same in-memory credentials, signing Region and
service, and host. Discovery success does not itself establish model access.

## Support-ready request details

| UTC timestamp | Endpoint / model | Request ID |
| --- | --- | --- |
| 2026-11-28 06:07:19 | Runtime / GPT-6 Sol | `5b24b3ff-2d4f-4e1e-b5cd-c61db4af951f` |
| 2026-11-28 06:07:20 | Runtime / GPT-5.6 Luna | `48eedb07-74a5-4600-bbe2-e406c46df53e` |
| 2026-11-28 06:07:54 | Mantle / GPT-6 Sol | `req_jtk66esef3s5v57xrurrnq2wegls7xvth3liqxrpl7i6xn5g5bja` |
| 2026-11-28 06:07:55 | Mantle / GPT-5.6 Luna | `req_osss75hv4oipl7gkho7puu5zv2hytwscxirx66343zvc5vh44boq` |

Runtime base: `https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1`.
Mantle base: `https://bedrock-mantle.us-east-1.api.aws/openai/v1`.
Mantle discovery: `https://bedrock-mantle.us-east-1.api.aws/v1/models`.

Both inference endpoints report `access_denied` / `permission_denied_error` and
state that the requested model is not available for this account. They suggest
contacting AWS Sales for additional access options. Previous availability checks
also returned `agreementAvailability.status=NOT_AVAILABLE`, with authorization,
entitlement and Region checks reporting available/authorized.

Following AWS's troubleshooting guide, the next external step is to ask AWS
Support or the AWS account team to investigate model-specific account access,
using these request IDs. The exact account-side restriction is not established
by our tests. No agreement was accepted, quota increased, or access policy changed.

## Reproduce and evidence

`local/check-endpoints.py` performs signed model discovery and tiny direct
Responses checks. AWS CLI temporary credentials remain in memory; they are not
printed or saved. Example:

```sh
python3 local/check-endpoints.py --profile dev --region us-east-1 \
  --output artifacts/access-check.json
```

The recorded direct request evidence is in the ignored files
`artifacts/access-check-2026-11-28.json` and
`artifacts/mantle-access-check-2026-11-28.json`.

Sources: [AWS troubleshooting guide](https://repost.aws/articles/ARHA2ExePfRemVJWpEIGJbFw/troubleshooting-openai-model-access-on-amazon-bedrock-model-not-visible-or-http-401-not-available-for-this-account),
[GPT-6 Sol model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-sol.html).
