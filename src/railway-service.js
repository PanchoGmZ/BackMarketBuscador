import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOxylabsProxyConfig } from './oxylabs.js';
import { executeSearch } from './runtime.js';
import { validateInput } from './search.js';
import { loadLocalEnvironment } from './local-env.js';

const MAX_REQUEST_BYTES = 8 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const logger = {
  info: (message) => console.info(message),
  warning: (message) => console.warn(message),
};

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

function authorized(request, expectedToken) {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function requestId(request) {
  const value = request.headers['x-request-id'];
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{8,120}$/.test(value) ? value : 'untracked';
}

async function readJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_REQUEST_BYTES) {
      const error = new Error('Request body too large');
      error.code = 'BODY_TOO_LARGE';
      throw error;
    }
    chunks.push(chunk);
  }
  if (!length) {
    const error = new Error('Empty request body');
    error.code = 'INVALID_JSON';
    throw error;
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('Invalid JSON');
    error.code = 'INVALID_JSON';
    throw error;
  }
}

export function createScraperServer({ env = process.env, runSearch = executeSearch, log = logger } = {}) {
  if (!getOxylabsProxyConfig(env)) throw Object.assign(new Error('Oxylabs is not configured'), { code: 'OXYLABS_CREDENTIALS_MISSING' });
  const serviceToken = env.BACKMARKET_SERVICE_TOKEN;
  if (typeof serviceToken !== 'string' || Buffer.byteLength(serviceToken, 'utf8') < 32 || /[\r\n]/.test(serviceToken)) {
    throw Object.assign(new Error('Service token is not configured'), { code: 'SERVICE_TOKEN_INVALID' });
  }

  return createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      return sendJson(response, 200, { status: 'ok' });
    }
    if (request.method !== 'POST' || request.url !== '/searches') {
      return sendJson(response, 404, { error: { code: 'NOT_FOUND', executionStarted: false } });
    }
    if (!authorized(request, serviceToken)) {
      return sendJson(response, 401, { error: { code: 'SERVICE_UNAUTHORIZED', executionStarted: false } });
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
      return sendJson(response, 415, { error: { code: 'CONTENT_TYPE_REQUIRED', executionStarted: false } });
    }
    const contentLength = Number(request.headers['content-length'] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
      request.resume();
      return sendJson(response, 413, { error: { code: 'BODY_TOO_LARGE', executionStarted: false } });
    }

    let payload;
    try {
      payload = await readJson(request);
    } catch (error) {
      const tooLarge = error?.code === 'BODY_TOO_LARGE';
      return sendJson(response, tooLarge ? 413 : 400, { error: { code: tooLarge ? 'BODY_TOO_LARGE' : 'INVALID_JSON', executionStarted: false } });
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length !== 1 || !Object.hasOwn(payload, 'query')) {
      return sendJson(response, 422, { error: { code: 'INVALID_INPUT', executionStarted: false } });
    }

    let input;
    try {
      input = validateInput({ query: payload.query });
    } catch {
      return sendJson(response, 422, { error: { code: 'INVALID_INPUT', executionStarted: false } });
    }

    const id = requestId(request);
    const started = performance.now();
    let output;
    const actor = {
      isAtHome: () => false,
      pushData: async (data) => { output = data; },
    };
    log.info('[SCRAPER_SERVICE] requestId=' + id + ' event=started');
    try {
      await runSearch({ query: input.query }, { actor, log, env });
      if (!output || output.query !== input.query || !Array.isArray(output.results) || !Number.isInteger(output.total)) {
        const error = new Error('Search returned an invalid result');
        error.code = 'RESULT_UNVERIFIED';
        throw error;
      }
      const body = JSON.stringify(output);
      if (Buffer.byteLength(body, 'utf8') > MAX_RESPONSE_BYTES) {
        const error = new Error('Search result too large');
        error.code = 'RESULT_TOO_LARGE';
        throw error;
      }
      log.info('[SCRAPER_SERVICE] requestId=' + id + ' event=completed count=' + output.total + ' elapsedMs=' + Math.round(performance.now() - started));
      return sendJson(response, 200, output);
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : 'SCRAPE_FAILED';
      log.warning('[SCRAPER_SERVICE] requestId=' + id + ' event=failed code=' + code + ' elapsedMs=' + Math.round(performance.now() - started));
      return sendJson(response, 502, { error: { code, executionStarted: true } });
    }
  });
}

async function start() {
  await loadLocalEnvironment();
  const port = Number(process.env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error('Invalid port'), { code: 'PORT_INVALID' });
  const server = createScraperServer();
  server.requestTimeout = 90_000;
  server.headersTimeout = 15_000;
  server.listen(port, () => console.info('[SCRAPER_SERVICE] ready port=' + port));
  process.once('SIGTERM', () => server.close());
  process.once('SIGINT', () => server.close());
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  start().catch((error) => {
    const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : 'STARTUP_FAILED';
    console.error('[SCRAPER_SERVICE] startup failed code=' + code);
    process.exitCode = 1;
  });
}
