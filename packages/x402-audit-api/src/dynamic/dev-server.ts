import type { Finding } from '../report.js';

// Live counterpart of the dev-server listener check: is the audited endpoint
// itself a development server? A vite dev server bound to a public address is
// an unauthenticated RCE surface — CVE-2026-140097 (/_sw_rpc implant) spread
// exactly this way and is CISA KEV-listed.
//
// Dev servers are identifiable without touching the vulnerable endpoint:
//   - the dev HTML injects <script type="module" src="/@vite/client">
//   - GET /@vite/client returns the HMR client JS (production builds never
//     serve it — the path 404s behind any static host or CDN)
//
// Read-only GETs only; the actual /_sw_rpc RPC endpoint is never called.

const VITE_CLIENT_RE = /\/@vite\/client|\/node_modules\/\.vite\//;
// The HMR client source always carries its own hot-context machinery.
const VITE_CLIENT_BODY = /createHotContext|__vite__|@vite\/client/;

async function fetchText(url: string, cap = 65_536): Promise<{ status: number; type: string; body: string } | null> {
  try {
    const res = await fetch(url, {
      redirect: 'manual',
      signal:   AbortSignal.timeout(8_000),
    });
    const type = res.headers.get('content-type') ?? '';
    const body = (await res.text()).slice(0, cap);
    return { status: res.status, type, body };
  } catch {
    return null;
  }
}

export async function probeDevServer(endpoint: string): Promise<Finding[]> {
  const origin = new URL(endpoint).origin;
  const findings: Finding[] = [];

  // Signal 1 — the served HTML references the vite dev client.
  const page = await fetchText(`${origin}/`);
  const htmlReferencesVite = !!page && page.status === 200 && VITE_CLIENT_RE.test(page.body);

  // Signal 2 — /@vite/client itself serves the HMR module.
  const client = await fetchText(`${origin}/@vite/client`);
  const servesViteClient =
    !!client &&
    client.status === 200 &&
    /javascript|ecmascript|text\//i.test(client.type) &&
    VITE_CLIENT_BODY.test(client.body);

  if (!htmlReferencesVite && !servesViteClient) return findings;

  findings.push({
    id:           'DYN-DEV-001',
    severity:     'HIGH',
    title:        'Endpoint appears to be a Vite dev server exposed to the internet',
    detail:
      `The audited endpoint ${origin} shows development-server signatures: ` +
      `${servesViteClient ? 'GET /@vite/client returned the Vite HMR client module' : ''}` +
      `${servesViteClient && htmlReferencesVite ? ' and ' : ''}` +
      `${htmlReferencesVite ? 'the served HTML references /@vite/client' : ''}. ` +
      'A dev server transpiles and serves source on the fly with no authentication — ' +
      'that is the exact surface CVE-2026-140097 (/_sw_rpc remote code execution, ' +
      'exploited in the wild, CISA KEV) uses to implant malware on developer machines. ' +
      'Even unpatched, it leaks source maps, env files and filesystem layout.',
    location:     origin,
    fix:          'Never expose a dev server publicly. Serve the production build (`vite build` + static host/nginx), or bind the dev server to localhost and tunnel for development. If this is intentional staging, put it behind auth/IP allowlist.',
    refs:         ['CVE-2026-140097', 'GHSA-p4f5-76q4-ffq7', 'CWE-489'],
  });

  return findings;
}
