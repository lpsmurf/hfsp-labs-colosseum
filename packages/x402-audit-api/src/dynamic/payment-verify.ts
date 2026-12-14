import type { Finding } from '../report.js';

// Deep payment-gate verification. probeAuthBypass only tries obviously-fake
// header values; this probe asks the sharper question: does the gate accept a
// *well-formed* credential that was never actually paid?
//
// Every case is a fabricated, structurally plausible credential — a V2-shaped
// PAYMENT-SIGNATURE with a zeroed signature, a well-formed but nonexistent
// transaction hash, malformed encodings. A correct server rejects all of them
// before any state changes, so the probe is non-destructive: the worst case is
// that a vulnerable endpoint performs its paid action once, which is exactly
// the bypass being demonstrated.
//
// Runs ONLY when the caller passes verify:true — it is a stronger claim than
// the standard probe set and is documented as such.

interface VerifyCase {
  label:    string;
  headers:  Record<string, string>;
}

const ZERO_SIG = '0x' + '00'.repeat(65);
const V2_PAYLOAD = Buffer.from(JSON.stringify({
  x402Version: 2,
  scheme:      'exact',
  network:     'eip155:8453',
  payload:     { signature: ZERO_SIG, authorization: { from: '0x' + '11'.repeat(20), to: '0x' + '22'.repeat(20), value: '0', validAfter: '0', validBefore: '9999999999', nonce: '0x' + '00'.repeat(32) } },
})).toString('base64');

const CASES: VerifyCase[] = [
  {
    label:   'V2-shaped PAYMENT-SIGNATURE with zeroed signature',
    headers: { 'PAYMENT-SIGNATURE': V2_PAYLOAD },
  },
  {
    label:   'V2 payload on the legacy X-PAYMENT header',
    headers: { 'X-PAYMENT': V2_PAYLOAD },
  },
  {
    label:   'legacy X-PAYMENT with well-formed but nonexistent tx hash',
    headers: { 'X-PAYMENT': '0x' + 'ab'.repeat(32) },
  },
  {
    label:   'PAYMENT-SIGNATURE that is not base64',
    headers: { 'PAYMENT-SIGNATURE': '!!!not-valid-base64!!!' },
  },
  {
    label:   'PAYMENT-SIGNATURE decoding to non-JSON',
    headers: { 'PAYMENT-SIGNATURE': Buffer.from('definitely not json').toString('base64') },
  },
  {
    label:   'PAYMENT-SIGNATURE decoding to JSON missing payload',
    headers: { 'PAYMENT-SIGNATURE': Buffer.from('{"x402Version":2}').toString('base64') },
  },
];

async function post(url: string, headers: Record<string, string>): Promise<number | null> {
  try {
    const res = await fetch(url, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body:    '{}',
      redirect: 'manual',
      signal:  AbortSignal.timeout(8_000),
    });
    return res.status;
  } catch {
    return null;
  }
}

export async function probePaymentVerify(endpoint: string): Promise<Finding[]> {
  // Baseline: an unpaid request must be challenged. If it is not, the endpoint
  // either is not payment-gated (the auth-bypass probe's problem) or is open —
  // either way there is no gate here for this probe to verify.
  const baseline = await post(endpoint, {});
  if (baseline === null) return [];
  if (baseline !== 402) return [];

  const findings: Finding[] = [];
  let sawServerError = false;

  for (const c of CASES) {
    const status = await post(endpoint, c.headers);
    if (status === null) continue;

    if (status === 200) {
      findings.push({
        id:           'DYN-PAY-001',
        severity:     'CRITICAL',
        title:        'Payment gate accepted a fabricated credential',
        detail:
          `With no payment made, a request carrying "${c.label}" was served HTTP 200. ` +
          'The gate is not verifying the credential against the facilitator or chain — ' +
          'it is trusting shape, encoding, or presence. Anyone can call this paid endpoint for free.',
        location:     endpoint,
        fix:          'Verify PAYMENT-SIGNATURE / X-PAYMENT through the x402 facilitator (or on-chain settlement check) before serving; reject anything that does not settle.',
        verifiedLive: true,
        evidence:     `POST ${endpoint} with "${c.label}" → HTTP 200 (baseline unpaid request → 402)`,
        refs:         ['CWE-345', 'OWASP API2:2023 Broken Authentication'],
      });
      break; // one confirmed bypass is enough
    }
    if (status >= 500) sawServerError = true;
  }

  if (!findings.length && sawServerError) {
    findings.push({
      id:           'DYN-PAY-002',
      severity:     'LOW',
      title:        'Payment endpoint returns 500 on malformed credentials',
      detail:
        'A fabricated payment credential triggered an HTTP 500 instead of a clean 4xx rejection. ' +
        'Unhandled errors on the payment path are a reliability problem and can mask verification bugs.',
      location:     endpoint,
      fix:          'Wrap credential parsing/verification in an error boundary that maps failures to 400/402.',
      verifiedLive: true,
      evidence:     'fabricated PAYMENT-SIGNATURE/X-PAYMENT → HTTP 5xx',
    });
  }

  return findings;
}
