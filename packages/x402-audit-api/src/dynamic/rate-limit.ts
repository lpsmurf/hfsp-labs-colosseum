import type { Finding } from '../report.js';

// Live counterpart of the static DoS checks: does the endpoint push back when
// asked too many times? A paid API with no throttling can be drained by bots —
// every request costs the operator compute or upstream quota.
//
// The burst is deliberately small (20 requests, once). Absence of a 429 does
// NOT prove there is no rate limit — the target's threshold may sit above 20 —
// so this reports a LOW-confidence observation, not a confirmed defect.

const BURST = 20;

export async function probeRateLimit(endpoint: string): Promise<Finding[]> {
  const results = await Promise.allSettled(
    Array.from({ length: BURST }, () =>
      fetch(endpoint, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    '{}',
        redirect: 'manual',
        signal:  AbortSignal.timeout(10_000),
      }),
    ),
  );

  const statuses = results
    .filter((r): r is PromiseFulfilledResult<Response> => r.status === 'fulfilled')
    .map(r => r.value.status);

  // Endpoint unreachable or erroring for most of the burst — nothing to conclude.
  if (statuses.length < Math.ceil(BURST / 2)) return [];

  const throttled = statuses.filter(s => s === 429 || s === 503).length;
  if (throttled > 0) return []; // pushed back — rate limiting or backpressure present

  const distinct = [...new Set(statuses)].sort((a, b) => a - b).join(', ');
  return [{
    id:           'DYN-RATE-001',
    severity:     'LOW',
    confidence:   'MEDIUM',
    title:        'No rate limiting observed under a 20-request burst',
    detail:
      `A burst of ${statuses.length} concurrent POSTs to ${endpoint} was served without a single ` +
      `429/503 (statuses seen: ${distinct}). The endpoint may still throttle above this threshold, ` +
      'but nothing stopped a scripted client at this volume. For a paid API this enables cost ' +
      'amplification and brute-force probing of the payment gate.',
    location:     endpoint,
    fix:          'Add per-IP rate limiting (e.g. express-rate-limit) and/or per-key quotas. Return 429 with Retry-After once the threshold is crossed.',
    verifiedLive: true,
    evidence:     `${statuses.length}/${BURST} requests accepted; statuses: ${distinct}; no 429/503 observed`,
    refs:         ['OWASP API4:2023 Unrestricted Resource Consumption', 'CWE-770'],
  }];
}
