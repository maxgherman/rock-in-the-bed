// Diagnostic only: captures a request on loopback and rejects it. No inference.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandArgs, optionsFrom } from './continuity.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runDir = resolve(process.argv[2]);
const { threadId } = JSON.parse(await readFile(`${runDir}/state.json`, 'utf8'));
let captured = false;
const server = createServer(async (request, response) => {
  try {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = JSON.parse(data);
    await writeFile(`${runDir}/request-capture.json`, data, { mode: 0o600 });
    console.log(JSON.stringify({
      bodyKeys: Object.keys(body),
      input: body.input?.map((item) => ({ type: item.type, role: item.role, name: item.name, keys: Object.keys(item), contentTypes: item.content?.map?.((c) => c.type) })),
      tools: body.tools?.map((tool) => ({ type: tool.type, name: tool.name })),
      reasoning: body.reasoning,
    }, null, 2));
    captured = true;
    response.writeHead(400, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'Local diagnostic capture complete', type: 'invalid_request_error' } }));
  } catch {
    response.writeHead(500); response.end('Capture failed');
  }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const options = { ...optionsFrom([]), provider: 'request-capture', baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
const args = commandArgs({ workspace: `${runDir}/project`, options, threadId });
args.splice(1, 0, '-c', 'model_providers.request-capture.name="Local diagnostic"', '-c', 'model_providers.request-capture.request_max_retries=0', '-c', 'model_providers.request-capture.stream_max_retries=0');
const child = spawn(`${root}/node_modules/.bin/codex`, args, { stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', (data) => { stderr += data; });
child.stdout.resume();
child.stdin.end('Diagnostic only: reply OK.');
const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
await new Promise((done) => child.on('close', done));
clearTimeout(timeout);
server.close();
console.log(JSON.stringify({ captured, stderr }));
if (!captured) process.exitCode = 1;
