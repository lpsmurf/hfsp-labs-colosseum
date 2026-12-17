import type { RepoFile } from '../github.js';
import type { Finding } from '../report.js';

// Curated pins for dev tools with in-the-wild-exploited CVEs.
//
// The OSV advisory engine (supply/index.ts) already catches anything published
// to OSV — this table exists for the class OSV handles worst: dev servers and
// build tools pinned in devDependencies, where "it only runs locally" is exactly
// the wrong threat model. CVE-2026-140097 (vite /_sw_rpc) spread by compromising
// developer machines through their devDependencies.
//
// Range semantics mirror ax/tools/devserver-scan.ts specStatus(): a spec is
// "vulnerable" only when every version it can resolve is below the floor;
// straddling ranges are "maybe" because the lockfile decides.

interface DevToolAdvisory {
  pkg:   string;
  floor: string;
  id:    string;
  note:  string;
}

const DEV_TOOL_ADVISORIES: DevToolAdvisory[] = [
  {
    pkg:   'vite',
    floor: '8.3.7',
    id:    'CVE-2026-140097 / GHSA-p4f5-76q4-ffq7',
    note:  'dev-server RCE (/_sw_rpc implant), exploited in the wild, CISA KEV',
  },
  {
    pkg:   'esbuild',
    floor: '0.25.0',
    id:    'GHSA-67mh-4wv8-2f99',
    note:  'dev server accepts cross-origin requests (credential/file theft via browser)',
  },
];

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(x => parseInt(x, 10) || 0);
  const pb = b.split('.').map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function bump(v: string, kind: 'tilde' | 'caret'): string {
  const [a = 0, b = 0, c = 0] = v.split('.').map(x => parseInt(x, 10) || 0);
  if (kind === 'tilde') return `${a}.${b + 1}.0`;
  if (a > 0) return `${a + 1}.0.0`;
  if (b > 0) return `0.${b + 1}.0`;
  return `0.0.${c + 1}`;
}

type PinStatus = 'vulnerable' | 'maybe' | 'ok' | 'unknown';

export function specStatus(spec: string, floor: string): PinStatus {
  const s = spec.trim();
  if (!s || s === '*' || s === 'latest' || /^https?:|^git|^file:|^link:|^workspace:|^npm:/.test(s)) return 'unknown';
  const m = s.match(/(\d+\.\d+(?:\.\d+)?)/);
  if (!m) return 'unknown';
  const v = m[1];

  if (/^</.test(s)) {
    const cmp = compareVersions(v, floor);
    if (s.startsWith('<=') ? cmp < 0 : cmp <= 0) return 'vulnerable';
    return 'maybe';
  }
  if (/^>/.test(s)) {
    return compareVersions(v, floor) >= 0 ? 'ok' : 'maybe';
  }
  if (compareVersions(v, floor) >= 0) return 'ok';
  if (s.startsWith('^')) {
    return compareVersions(bump(v, 'caret'), floor) <= 0 ? 'vulnerable' : 'maybe';
  }
  if (s.startsWith('~')) {
    return compareVersions(bump(v, 'tilde'), floor) <= 0 ? 'vulnerable' : 'maybe';
  }
  if (/^[\d.]+$/.test(s) || /^=/.test(s)) return 'vulnerable';
  return 'maybe';
}

export function checkDevToolPins(file: RepoFile): Finding[] {
  if (!/(?:^|\/)package\.json$/.test(file.path)) return [];

  let pkg: Record<string, unknown>;
  try { pkg = JSON.parse(file.content) as Record<string, unknown>; } catch { return []; }

  const findings: Finding[] = [];
  for (const field of ['dependencies', 'devDependencies']) {
    const deps = (pkg[field] ?? {}) as Record<string, string>;
    for (const adv of DEV_TOOL_ADVISORIES) {
      const spec = deps[adv.pkg];
      if (typeof spec !== 'string') continue;
      const status = specStatus(spec, adv.floor);
      if (status !== 'vulnerable' && status !== 'maybe') continue;

      findings.push({
        id:         'SUPPLY-007',
        severity:   status === 'vulnerable' ? 'HIGH' : 'MEDIUM',
        confidence: 'MEDIUM',
        title:      status === 'vulnerable'
          ? `${adv.pkg} pinned below the fixed floor for ${adv.id}`
          : `${adv.pkg} range may resolve below the fixed floor for ${adv.id}`,
        detail:
          `\`${field}.${adv.pkg}\` is declared as \`${spec}\`; the advisory floor is ${adv.floor}. ` +
          `${adv.note}. ` +
          (status === 'maybe'
            ? 'The declared range straddles the fix — the lockfile decides which side it lands on; verify the installed version.'
            : 'Every version this spec can resolve is below the fix.'),
        location:   `${file.path} → ${field}.${adv.pkg}`,
        fix:        `Upgrade ${adv.pkg} to >= ${adv.floor} and re-install so the lockfile picks it up. Dev servers and build tools run with developer/CI privileges — treat their CVEs as production surface, not dev-only noise.`,
        refs:       [adv.id, 'CWE-1104'],
      });
    }
  }
  return findings;
}
