import type { Finding } from '../report.js';

// Live counterpart of the static exposure checks: are sensitive files served
// straight off the web root? A public /.git or /.env is one of the most common
// real-world breach vectors — it hands out source code, history, and secrets.
//
// Every hit is marker-verified before it is reported: a 200 alone means
// nothing because SPAs and catch-all servers return index.html for any path.
// File contents are NEVER copied into the report — only the path and which
// marker matched.

interface Probe {
  path:      string;
  kind:      'git' | 'env' | 'backup' | 'status';
  markers:   RegExp[];
  severity:  Finding['severity'];
  title:     string;
  what:      string;
}

const PROBES: Probe[] = [
  {
    path: '/.git/HEAD', kind: 'git', severity: 'CRITICAL',
    markers: [/^ref:\s+refs\//m],
    title:   'Git repository metadata publicly exposed',
    what:    'the contents of .git/HEAD',
  },
  {
    path: '/.git/config', kind: 'git', severity: 'CRITICAL',
    markers: [/\[core\]/, /repositoryformatversion/],
    title:   'Git repository metadata publicly exposed',
    what:    'the contents of .git/config',
  },
  {
    path: '/.env', kind: 'env', severity: 'CRITICAL',
    markers: [/^[ \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*=/m],
    title:   'Environment file publicly exposed',
    what:    'an environment file with KEY=value assignments',
  },
  {
    path: '/.env.local', kind: 'env', severity: 'CRITICAL',
    markers: [/^[ \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*=/m],
    title:   'Environment file publicly exposed',
    what:    'an environment file with KEY=value assignments',
  },
  {
    path: '/.env.production', kind: 'env', severity: 'CRITICAL',
    markers: [/^[ \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*=/m],
    title:   'Environment file publicly exposed',
    what:    'an environment file with KEY=value assignments',
  },
  {
    path: '/wp-config.php.bak', kind: 'backup', severity: 'HIGH',
    markers: [/DB_PASSWORD|DB_NAME|AUTH_KEY/i],
    title:   'Backup/config file publicly exposed',
    what:    'a wp-config backup containing database credentials',
  },
  {
    path: '/backup.sql', kind: 'backup', severity: 'HIGH',
    markers: [/CREATE TABLE|INSERT INTO|DROP TABLE/i],
    title:   'Database dump publicly exposed',
    what:    'a SQL dump',
  },
  {
    path: '/dump.sql', kind: 'backup', severity: 'HIGH',
    markers: [/CREATE TABLE|INSERT INTO|DROP TABLE/i],
    title:   'Database dump publicly exposed',
    what:    'a SQL dump',
  },
  {
    path: '/server-status', kind: 'status', severity: 'MEDIUM',
    markers: [/Apache Server Status|Server uptime/i],
    title:   'Server-status page publicly exposed',
    what:    'an Apache server-status page',
  },
  {
    path: '/actuator/env', kind: 'status', severity: 'HIGH',
    markers: [/propertySources|systemEnvironment|activeProfiles/],
    title:   'Spring Actuator env endpoint publicly exposed',
    what:    'a Spring Actuator /env response (config + often secrets)',
  },
  {
    path: '/phpinfo.php', kind: 'status', severity: 'MEDIUM',
    markers: [/phpinfo\(\)|PHP Version/i],
    title:   'phpinfo() page publicly exposed',
    what:    'a phpinfo page (full environment disclosure)',
  },
];

const HTML_FALLBACK = /<!doctype html|<html[\s>]/i;

async function fetchText(url: string): Promise<{ status: number; type: string; body: string } | null> {
  try {
    const res = await fetch(url, {
      redirect: 'manual',
      signal:   AbortSignal.timeout(8_000),
    });
    if (res.status !== 200) return null;
    const body = (await res.text()).slice(0, 16_384);
    // An HTML document is almost always a SPA/catch-all fallback, not the file.
    if (HTML_FALLBACK.test(body)) return null;
    return { status: res.status, type: res.headers.get('content-type') ?? '', body };
  } catch {
    return null;
  }
}

export async function probeExposedFiles(endpoint: string): Promise<Finding[]> {
  const origin = new URL(endpoint).origin;
  const findings: Finding[] = [];

  for (const p of PROBES) {
    if (findings.length >= 5) break; // cap noise; the report already proves the class
    const hit = await fetchText(`${origin}${p.path}`);
    if (!hit) continue;
    const matched = p.markers.filter(m => m.test(hit.body));
    // Require ALL markers when a probe lists several (e.g. .git/config needs both).
    if (matched.length !== p.markers.length) continue;

    findings.push({
      id:           p.kind === 'git' ? 'DYN-FILE-001'
                 : p.kind === 'env'  ? 'DYN-FILE-002'
                 : p.kind === 'backup' ? 'DYN-FILE-003' : 'DYN-FILE-004',
      severity:     p.severity,
      title:        p.title,
      detail:
        `GET ${origin}${p.path} returned HTTP 200 serving ${p.what}. ` +
        'This file is reachable by anyone on the internet without authentication. ' +
        (p.kind === 'env' || p.kind === 'git'
          ? 'Contents typically include credentials, private keys or source history — rotate every secret it may contain. '
          : '') +
        '(File contents are intentionally not reproduced in this report.)',
      location:     `${origin}${p.path}`,
      fix:          'Remove the file from the web root, deny dotfiles and backup extensions at the edge/server config, and rotate any credentials it contained.',
      verifiedLive: true,
      evidence:     `GET ${p.path} → 200; body matched marker(s): ${p.markers.map(m => m.source).join(' + ')}`,
      refs:         ['CWE-538', 'OWASP A05:2021 Security Misconfiguration'],
    });
  }

  return findings;
}
