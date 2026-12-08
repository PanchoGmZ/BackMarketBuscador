// Retries a timed-out HTML GET once inside the same run; never restarts a paid Actor.
export async function acquireWithRecovery(createAcquirer, params, {
  timeoutMs = 45000, diagnostic = false, proxy = false,
  now = () => performance.now(), onRetry = () => {},
} = {}) {
  const started = now();
  const firstTimeout = diagnostic || !proxy ? timeoutMs : Math.min(timeoutMs, 30000);
  try { return await createAcquirer(firstTimeout)(params); }
  catch (error) {
    const elapsed = now() - started;
    const remaining = Math.floor(Math.min(timeoutMs, 75000 - elapsed));
    if (diagnostic || !proxy || error?.code !== 'TIMEOUT'
      || error?.diagnostic?.stage !== 'request_before_headers' || remaining < 1000) throw error;
    onRetry({ attempt: 2, elapsedMs: elapsed, timeoutMs: remaining });
    return createAcquirer(remaining)(params);
  }
}
