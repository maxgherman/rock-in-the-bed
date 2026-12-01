import { createServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

const hash = (value) => createHash('sha256').update(value).digest('hex');

function formatToolOutput(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output) && output.every((part) => typeof part?.text === 'string')) {
    return output.map((part) => part.text).join('\n');
  }
  return JSON.stringify(output);
}

function summarizeHistoricalToolNames(tools) {
  return (tools ?? []).flatMap((tool) => (
    Array.isArray(tool?.tools)
      ? tool.tools.map((sub) => (tool.name ? `${tool.name}.${sub.name}` : sub.name))
      : [tool?.name]
  )).filter(Boolean);
}

export function normalizeToolName(name, activeToolNames = new Set()) {
  if (typeof name !== 'string' || !name || !activeToolNames.size || activeToolNames.has(name)) return name;
  let candidate = name.replace(/^functions\./, '');
  const tokenIndex = candidate.indexOf('<|');
  if (tokenIndex !== -1) candidate = candidate.slice(0, tokenIndex);
  candidate = candidate.trim();
  if (activeToolNames.has(candidate)) return candidate;
  for (const suffix of ['commentary', 'analysis', 'final']) {
    if (candidate.endsWith(suffix)) {
      const stripped = candidate.slice(0, -suffix.length).trim();
      if (activeToolNames.has(stripped)) return stripped;
    }
  }
  return name;
}

export function normalizeRequest(original) {
  const changes = {
    historicalToolDefinitions: 0,
    historicalFreeformCalls: 0,
    historicalFreeformResults: 0,
    retiredToolCalls: 0,
    retiredToolResults: 0,
    disabledToolNamespaces: [],
    wrappedPatchTools: 0,
  };
  const tools = (original.tools ?? []).flatMap((tool) => {
    // This experiment has no delegated-agent work. Do not expose that namespace
    // to the fallback model, even if the CLI includes it in the tool registry.
    if (tool.type === 'namespace' && tool.name === 'collaboration') {
      changes.disabledToolNamespaces.push(tool.name); return [];
    }
    if (tool.type === 'custom' && tool.name === 'apply_patch') {
      changes.wrappedPatchTools++;
      return [{ type: 'function', name: 'apply_patch',
        description: 'Edit project files using a patch. Put the complete patch text in the input string. Use *** Begin Patch, *** Update File: path (or Add/Delete File), @@ hunks and *** End Patch. Do not wrap the patch in a shell command.',
        parameters: { type: 'object', properties: { input: { type: 'string', description: 'Complete apply_patch patch text' } }, required: ['input'], additionalProperties: false },
      }];
    }
    if (tool.type !== 'function') throw new Error('The bridge accepts only standard function tools; disable app/plugin/namespaced tools.');
    return [tool];
  });
  const activeToolNames = new Set(tools.map((tool) => tool.name).filter(Boolean));
  const retiredCallIds = new Map();
  const input = original.input.map((item) => {
    if (item.type === 'additional_tools') {
      changes.historicalToolDefinitions++;
      const retired = summarizeHistoricalToolNames(item.tools);
      const current = [...activeToolNames];
      return {
        type: 'message',
        role: 'developer',
        content: `Historical tool definitions from the earlier provider are no longer callable (${retired.join(', ') || 'none'}). Do not call them. Use only the currently available tools${current.length ? ` (${current.join(', ')})` : ''} for new work.`,
      };
    }
    if (item.type === 'custom_tool_call') {
      changes.historicalFreeformCalls++;
      if (activeToolNames.has(item.name)) {
        return { type: 'function_call', call_id: item.call_id, name: item.name, arguments: JSON.stringify({ input: item.input }) };
      }
      changes.retiredToolCalls++;
      retiredCallIds.set(item.call_id, item.name);
      return {
        type: 'message',
        role: 'assistant',
        content: `[Historical ${item.name} tool call ${item.call_id} from earlier provider; ${item.name} is unavailable now — do not call ${item.name}]\n${item.input}`,
      };
    }
    if (item.type === 'custom_tool_call_output') {
      changes.historicalFreeformResults++;
      if (retiredCallIds.has(item.call_id)) {
        changes.retiredToolResults++;
        return {
          type: 'message',
          role: 'developer',
          content: `[Historical ${retiredCallIds.get(item.call_id)} tool output for ${item.call_id}]\n${formatToolOutput(item.output)}`,
        };
      }
      return { type: 'function_call_output', call_id: item.call_id, output: typeof item.output === 'string' ? item.output : JSON.stringify(item.output) };
    }
    if (item.type === 'function_call' && activeToolNames.size > 0 && !activeToolNames.has(item.name)) {
      changes.retiredToolCalls++;
      retiredCallIds.set(item.call_id, item.name);
      return {
        type: 'message',
        role: 'assistant',
        content: `[Historical ${item.name} tool call ${item.call_id} from earlier provider; ${item.name} is unavailable now — do not call ${item.name}]\n${item.arguments ?? ''}`,
      };
    }
    if (item.type === 'function_call_output' && retiredCallIds.has(item.call_id)) {
      changes.retiredToolResults++;
      return {
        type: 'message',
        role: 'developer',
        content: `[Historical ${retiredCallIds.get(item.call_id)} tool output for ${item.call_id}]\n${formatToolOutput(item.output)}`,
      };
    }
    if (item.type === 'message') {
      if (!Array.isArray(item.content) || item.content.some((part) => !['input_text', 'output_text'].includes(part.type))) {
        throw new Error('This GPT-OSS experiment supports text-only history messages');
      }
      // Use the standard EasyInputMessage form. Reusing output_text blocks as
      // input requires provider-owned output IDs/status/annotations on Mantle.
      return { type: 'message', role: item.role, content: item.content.map((part) => part.text).join('\n\n') };
    }
    if (!['function_call', 'function_call_output', 'reasoning', 'item_reference'].includes(item.type)) {
      throw new Error(`Unsupported history item: ${item.type}. No request was forwarded.`);
    }
    return item;
  });
  const body = { ...original, input, tools };
  // These are Codex transport hints, not conversation content. GPT-OSS does
  // not produce the OpenAI-hosted encrypted reasoning requested by this include.
  delete body.client_metadata;
  delete body.prompt_cache_key;
  body.include = (body.include ?? []).filter((value) => value !== 'reasoning.encrypted_content');
  return { body, changes, activeToolNames };
}

export function responseTranslator(activeToolNames = new Set()) {
  const patchIds = new Set();
  let translated = 0;
  let sanitized = 0;
  const convertItem = (item, countSanitized = false) => {
    if (item?.type !== 'function_call') return item;
    const cleanName = normalizeToolName(item.name, activeToolNames);
    if (cleanName !== item.name && countSanitized) sanitized++;
    const normalized = cleanName === item.name ? item : { ...item, name: cleanName };
    if (normalized.name !== 'apply_patch') return normalized;
    patchIds.add(normalized.id);
    let input = '';
    if (normalized.arguments) {
      let args;
      try { args = JSON.parse(normalized.arguments); } catch { throw new Error('Invalid apply_patch arguments from fallback model'); }
      if (typeof args.input !== 'string') throw new Error('Fallback apply_patch input must be a string');
      input = args.input;
    }
    const { arguments: ignored, ...rest } = normalized;
    return { ...rest, type: 'custom_tool_call', input };
  };
  return {
    translate(event) {
      if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
        const item = convertItem(event.item, event.type === 'response.output_item.done');
        if (event.type === 'response.output_item.done' && item?.type === 'custom_tool_call') translated++;
        return { ...event, item };
      }
      if (['response.function_call_arguments.delta', 'response.function_call_arguments.done'].includes(event.type) && patchIds.has(event.item_id)) return null;
      if (event.type === 'response.completed' && event.response?.output) {
        return { ...event, response: { ...event.response, output: event.response.output.map((item) => convertItem(item, false)) } };
      }
      return event;
    },
    get patchCalls() { return translated; },
    get sanitizedToolNames() { return sanitized; },
  };
}

export function signRequest({ credentials, region, host, path, payload, now = new Date() }) {
  const timestamp = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = timestamp.slice(0, 8);
  const headers = { 'content-type': 'application/json', host, 'x-amz-date': timestamp };
  if (credentials.SessionToken) headers['x-amz-security-token'] = credentials.SessionToken;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((key) => `${key}:${headers[key]}\n`).join('');
  const canonical = ['POST', path, '', canonicalHeaders, names.join(';'), hash(payload)].join('\n');
  const scope = `${date}/${region}/bedrock-mantle/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', timestamp, scope, hash(canonical)].join('\n');
  let key = Buffer.from(`AWS4${credentials.SecretAccessKey}`);
  for (const part of [date, region, 'bedrock-mantle', 'aws4_request']) key = createHmac('sha256', key).update(part).digest();
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${credentials.AccessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

export async function startBridge({ credentials, region, model, budget }) {
  const token = randomBytes(32).toString('hex');
  const host = `bedrock-mantle.${region}.api.aws`;
  const audit = [];
  const sockets = new Set();
  const server = createServer(async (incoming, outgoing) => {
    if (incoming.method !== 'POST' || incoming.url !== '/v1/responses' || incoming.headers.authorization !== `Bearer ${token}`) {
      outgoing.writeHead(403); outgoing.end(); return;
    }
    try {
      let raw = '';
      for await (const chunk of incoming) {
        raw += chunk;
        if (raw.length > 8_000_000) throw new Error('Request exceeds diagnostic size limit');
      }
      const { body, changes, activeToolNames } = normalizeRequest(JSON.parse(raw));
      if (body.model !== model) throw new Error('Unexpected model; request was not forwarded');
      const bounded = budget ? await budget.reserve(body) : body;
      const payload = JSON.stringify(bounded);
      const path = '/v1/responses';
      const entry = { at: new Date().toISOString(), host, path, model, changes };
      audit.push(entry);
      const upstream = httpsRequest({ hostname: host, path, method: 'POST',
        headers: { ...signRequest({ credentials, region, host, path, payload }), 'content-length': Buffer.byteLength(payload) },
      }, (response) => {
        entry.status = response.statusCode;
        entry.requestId = response.headers['x-amzn-requestid'] ?? response.headers['x-request-id'];
        entry.contentType = response.headers['content-type'];
        entry.eventTypes = [];
        outgoing.writeHead(response.statusCode, { 'content-type': response.headers['content-type'] ?? 'application/json' });
        if (!response.headers['content-type']?.includes('text/event-stream')) { response.pipe(outgoing); return; }
        let pending = '';
        const decoder = new StringDecoder('utf8');
        const translator = responseTranslator(activeToolNames);
        const forwardFrame = (frame) => {
          const lines = frame.split(/\r?\n/);
          const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
          if (!data || data === '[DONE]') return;
          const event = JSON.parse(data);
          if (event.type && !entry.eventTypes.includes(event.type)) entry.eventTypes.push(event.type);
          if (event.type === 'error') entry.upstreamError = String(event.message ?? event.error?.message ?? 'Unknown upstream error').slice(0, 2000);
          const translated = translator.translate(event);
          entry.translatedPatchCalls = translator.patchCalls;
          entry.sanitizedToolNames = translator.sanitizedToolNames;
          if (translated) outgoing.write(`event: ${translated.type}\ndata: ${JSON.stringify(translated)}\n\n`);
        };
        const drain = () => {
          let boundary;
          while ((boundary = /\r?\n\r?\n/.exec(pending))) {
            const frame = pending.slice(0, boundary.index);
            pending = pending.slice(boundary.index + boundary[0].length);
            forwardFrame(frame);
          }
        };
        const failStream = (error) => {
          entry.error = error.message;
          outgoing.end(`event: error\ndata: ${JSON.stringify({ type: 'error', message: error.message })}\n\n`);
          response.destroy();
        };
        response.on('data', (chunk) => {
          try { pending += decoder.write(chunk); drain(); } catch (error) { failStream(error); }
        });
        response.on('end', () => {
          try { pending += decoder.end(); drain(); if (pending.trim()) forwardFrame(pending); outgoing.end(); }
          catch (error) { failStream(error); }
        });
      });
      upstream.setTimeout(90_000, () => upstream.destroy(new Error('Bedrock response timed out')));
      upstream.on('error', (error) => {
        entry.error = error.message;
        if (!outgoing.headersSent) outgoing.writeHead(502, { 'content-type': 'application/json' });
        outgoing.end(JSON.stringify({ error: { message: error.message, type: 'bridge_error' } }));
      });
      outgoing.on('close', () => upstream.destroy());
      upstream.end(payload);
    } catch (error) {
      audit.push({ at: new Date().toISOString(), error: error.message });
      if (!outgoing.headersSent) outgoing.writeHead(400, { 'content-type': 'application/json' });
      outgoing.end(JSON.stringify({ error: { message: error.message, type: 'bridge_error' } }));
    }
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, token, audit,
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise((done) => server.close(done)); },
  };
}
