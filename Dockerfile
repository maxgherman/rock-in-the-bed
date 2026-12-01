FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

ARG TARGETARCH
ARG AWS_CLI_VERSION=2.31.16
ARG CODEX_VERSION=0.171.0

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash bubblewrap ca-certificates curl git python3 unzip \
    && case "${TARGETARCH}" in amd64) aws_arch=x86_64 ;; arm64) aws_arch=aarch64 ;; *) exit 1 ;; esac \
    && curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-${aws_arch}-${AWS_CLI_VERSION}.zip" -o /tmp/awscli.zip \
    && unzip -q /tmp/awscli.zip -d /tmp/aws-install \
    && /tmp/aws-install/aws/install \
    && npm install --prefix /opt/codex --no-audit --no-fund "@openai/codex@${CODEX_VERSION}" \
    && npm cache clean --force \
    && rm -rf /var/lib/apt/lists/* /tmp/awscli.zip /tmp/aws-install \
    && mkdir -p /data/codex /data/runs /scratch \
    && chown -R node:node /data /scratch

WORKDIR /app
COPY local/continuity.mjs local/oss-bridge.mjs local/gpt-oss-catalog.json local/handoff.mjs local/handoff-demo.mjs local/task.mjs local/app-server.mjs ./local/
COPY test/continuity.test.mjs test/oss-bridge.test.mjs test/handoff.test.mjs test/handoff-cli.test.mjs test/task.test.mjs test/app-server.test.mjs test/codex-fixture.mjs test/cloud.test.mjs ./test/
COPY container/entrypoint.mjs container/task-input.mjs container/isolation.mjs ./container/
COPY cloud/worker.mjs cloud/job.mjs cloud/render-run.mjs cloud/prepare.mjs cloud/bootstrap.template.json cloud/worker.template.json ./cloud/

ENV CODEX_HOME=/data/codex \
    ROCK_RUN_ROOT=/data/runs \
    ROCK_CODEX_BIN=/opt/codex/node_modules/.bin/codex \
    ROCK_CONTAINERIZED=1 \
    AWS_PAGER="" \
    AWS_EC2_METADATA_DISABLED=true
VOLUME ["/scratch", "/tmp"]
USER node
ENTRYPOINT ["node", "/app/container/entrypoint.mjs"]
CMD ["check"]
