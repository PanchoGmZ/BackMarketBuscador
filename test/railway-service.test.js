import test from 'node:test';
import assert from 'node:assert/strict';
import { createScraperServer } from '../src/railway-service.js';

const env = {
  BACKMARKET_SERVICE_TOKEN: 'service-token-'.padEnd(40, 'x'),
  OXYLABS_USERNAME: 'offline-user',
  OXYLABS_PASSWORD: 'offline=pw',
  OXYLABS_HOST: 'unblock.oxylabs.io',
  OXYLABS_PORT: '60000',
};

async function withServer(options, callback) {
  const server = createScraperServer(options);
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const address = server.address();
  try { await callback('http://127.0.0.1:' + address.port); }
  finally { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

test('servicio Railway requiere Oxylabs y token interno fuerte', () => {
  assert.throws(() => createScraperServer({ env: { BACKMARKET_SERVICE_TOKEN: env.BACKMARKET_SERVICE_TOKEN } }), { code: 'OXYLABS_CREDENTIALS_MISSING' });
  assert.throws(() => createScraperServer({ env: { ...env, BACKMARKET_SERVICE_TOKEN: 'short' } }), { code: 'SERVICE_TOKEN_INVALID' });
});

test('health es simple y no inicia una busqueda', async () => {
  let calls = 0;
  await withServer({ env, runSearch: async () => { calls++; } }, async (base) => {
    const response = await fetch(base + '/health');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
  });
  assert.equal(calls, 0);
});

test('servicio exige Bearer y rechaza campos distintos de query sin iniciar scraping', async () => {
  let calls = 0;
  await withServer({ env, runSearch: async () => { calls++; } }, async (base) => {
    const unauthorized = await fetch(base + '/searches', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'iphone 13' }) });
    assert.equal(unauthorized.status, 401);
    const extraField = await fetch(base + '/searches', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.BACKMARKET_SERVICE_TOKEN }, body: JSON.stringify({ query: 'iphone 13', proxyConfiguration: { useApifyProxy: true } }) });
    assert.equal(extraField.status, 422);
    assert.deepEqual(await extraField.json(), { error: { code: 'INVALID_INPUT', executionStarted: false } });
  });
  assert.equal(calls, 0);
});

test('servicio envia solo query al runtime y devuelve el JSON comercial sin secretos', async () => {
  const logs = [];
  let captured;
  await withServer({
    env,
    log: { info: line => logs.push(line), warning: line => logs.push(line) },
    runSearch: async (input, options) => {
      captured = { input, isAtHome: options.actor.isAtHome(), hasDataset: typeof options.actor.openDataset === 'function', env: options.env };
      await options.actor.pushData({ query: input.query, total: 1, results: [{ title: 'iPhone 13', url: 'https://www.backmarket.com/en-us/p/iphone-13', price: 100, currency: 'USD' }] });
    },
  }, async (base) => {
    const response = await fetch(base + '/searches', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.BACKMARKET_SERVICE_TOKEN, 'x-request-id': 'attempt_12345678' },
      body: JSON.stringify({ query: 'iphone 13' }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { query: 'iphone 13', total: 1, results: [{ title: 'iPhone 13', url: 'https://www.backmarket.com/en-us/p/iphone-13', price: 100, currency: 'USD' }] });
  });
  assert.equal(captured.isAtHome, false);
  assert.equal(captured.hasDataset, false);
  assert.deepEqual(captured.input, { query: 'iphone 13' });
  assert.equal(captured.env.OXYLABS_PASSWORD, env.OXYLABS_PASSWORD);
  assert.ok(logs.some(line => line.includes('attempt_12345678') && line.includes('event=completed')));
  assert.doesNotMatch(logs.join('|'), /offline-user|offline=pw|service-token/);
});
