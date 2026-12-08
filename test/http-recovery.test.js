import test from 'node:test';
import assert from 'node:assert/strict';
import { acquireWithRecovery } from '../src/http-recovery.js';

const timeoutBeforeHeaders = () => Object.assign(new Error('timed out before headers'), {
  code: 'TIMEOUT',
  diagnostic: { stage: 'request_before_headers' },
});

test('retries one proxy timeout before headers within the same run budget', async () => {
  let now = 10;
  const timeouts = [];
  const retries = [];
  let calls = 0;
  const result = await acquireWithRecovery((timeoutMs) => {
    timeouts.push(timeoutMs);
    return async (params) => {
      assert.deepEqual(params, { query: 'iphone 13' });
      calls++;
      if (calls === 1) {
        now += timeoutMs;
        throw timeoutBeforeHeaders();
      }
      return '<html>results</html>';
    };
  }, { query: 'iphone 13' }, {
    timeoutMs: 45_000,
    proxy: true,
    now: () => now,
    onRetry: (event) => retries.push(event),
  });

  assert.equal(result, '<html>results</html>');
  assert.deepEqual(timeouts, [30_000, 45_000]);
  assert.deepEqual(retries, [{ attempt: 2, elapsedMs: 30_000, timeoutMs: 45_000 }]);
  assert.equal(calls, 2);
});

test('does not retry direct, diagnostic, body, blocked, or exhausted requests', async (t) => {
  const cases = [
    { name: 'direct connection', options: { proxy: false }, error: timeoutBeforeHeaders() },
    { name: 'diagnostic request', options: { proxy: true, diagnostic: true }, error: timeoutBeforeHeaders() },
    { name: 'response body', options: { proxy: true }, error: Object.assign(timeoutBeforeHeaders(), { diagnostic: { stage: 'response_body' } }) },
    { name: 'HTTP block', options: { proxy: true }, error: Object.assign(new Error('blocked'), { code: 'ACCESS_DENIED', diagnostic: { stage: 'request_before_headers' } }) },
    { name: 'budget exhausted', options: { proxy: true, advanceMs: 74_500 }, error: timeoutBeforeHeaders() },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      let now = 0;
      let calls = 0;
      await assert.rejects(acquireWithRecovery((timeoutMs) => async () => {
        calls++;
        now += item.options.advanceMs ?? timeoutMs;
        throw item.error;
      }, { query: 'iphone' }, {
        timeoutMs: 45_000,
        proxy: true,
        now: () => now,
        ...item.options,
      }), item.error);
      assert.equal(calls, 1);
    });
  }
});

test('a failed recovery attempt is not retried a third time', async () => {
  let calls = 0;
  await assert.rejects(acquireWithRecovery((timeoutMs) => async () => {
    calls++;
    assert.equal(timeoutMs, calls === 1 ? 30_000 : 45_000);
    throw timeoutBeforeHeaders();
  }, { query: 'iphone' }, { timeoutMs: 45_000, proxy: true, now: (() => { let value = 0; return () => value += 30_000; })() }), {
    code: 'TIMEOUT',
  });
  assert.equal(calls, 2);
});
