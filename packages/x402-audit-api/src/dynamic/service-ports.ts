import dns from 'node:dns/promises';
import net from 'node:net';
import type { Finding } from '../report.js';

// Live counterpart of the exposed-service listener check: which non-HTTP
// services does the audited host expose to the internet?
//
// A bare TCP connect is enough — no banner grab, no payload. The port being
// open means the service is reachable by anyone; whether it is *vulnerable*
// is the operator's patch level, which a connect cannot see (so confidence
// stays MEDIUM). Oracle TMS 1521 is the exception worth HIGH: CVE-2026-127507
// (Oracle24Shell) is a pre-auth RCE on unpatched 19.3–23.26.3 and public PoCs
// exist, so an exposed listener is a live critical surface.
//
// assertSafeEndpoint has already proven the hostname resolves to public IPs;
// we re-resolve here and connect to the first address, same as probeTls.

interface ServicePort {
  port:     number;
  name:     string;
  severity: Finding['severity'];
  id?:      string;
  note:     string;
}

const SERVICE_PORTS: ServicePort[] = [
  {
    port: 1521, name: 'Oracle Database TNS listener', severity: 'HIGH',
    id:   'CVE-2026-127507 / CVE-2026-127506 (Oracle24Shell, Oracle CSPU Dec 2026)',
    note: 'pre-auth RCE as the oracle OS user via XML DB (service <db>XDB, PRESENTATION=HTTP) on unpatched 19.3-19.32 / 21.3-21.24 / 23.4.0-23.26.3; fixed 19.33+, 23.26.4+, 21.x CSPU. Verify patch level, or bind loopback/firewall.',
  },
  { port: 5432,  name: 'PostgreSQL',     severity: 'MEDIUM', note: 'verify auth (scram) and pg_hba.conf; exposed DB = brute-force/dump target' },
  { port: 3306,  name: 'MySQL/MariaDB',  severity: 'MEDIUM', note: 'verify auth and bind-address; exposed DB = brute-force/dump target' },
  { port: 27017, name: 'MongoDB',        severity: 'MEDIUM', note: 'historically ships with no auth on LAN binds; verify --auth and firewall' },
  { port: 6379,  name: 'Redis',          severity: 'MEDIUM', note: 'unauthenticated by default; exposed = RCE via module load / data theft' },
  { port: 11211, name: 'Memcached',      severity: 'MEDIUM', note: 'UDP+TCP amplification and cache-read abuse when exposed; bind loopback' },
  { port: 9200,  name: 'Elasticsearch',  severity: 'MEDIUM', note: 'xpack security off by default on older versions; exposed = full index read/write' },
  { port: 1433,  name: 'Microsoft SQL Server', severity: 'MEDIUM', note: 'verify auth/encryption; exposed DB = brute-force target' },
  { port: 5984,  name: 'CouchDB',        severity: 'MEDIUM', note: 'admin party if no admin configured; verify require_valid_user' },
  { port: 8086,  name: 'InfluxDB',       severity: 'MEDIUM', note: 'verify auth; exposed = metrics read/write' },
];

function tcpOpen(host: string, port: number, timeoutMs = 2_500): Promise<boolean> {
  return new Promise(resolve => {
    const sock = net.connect({ host, port });
    const done = (open: boolean) => { sock.destroy(); resolve(open); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error',   () => done(false));
  });
}

export async function probeServicePorts(endpoint: string): Promise<Finding[]> {
  const url = new URL(endpoint);

  let address: string;
  try {
    const addrs = await dns.lookup(url.hostname, { all: true });
    if (!addrs.length) return [];
    address = addrs[0].address;
  } catch {
    return [];
  }

  const open = await Promise.all(
    SERVICE_PORTS.map(async s => ({ ...s, open: await tcpOpen(address, s.port) })),
  );

  const findings: Finding[] = [];
  for (const s of open) {
    if (!s.open) continue;
    findings.push({
      id:           `DYN-SVC-${s.port}`,
      severity:     s.severity,
      confidence:   'MEDIUM',
      title:        `${s.name} port ${s.port} is reachable from the internet`,
      detail:
        `A bare TCP connect to ${url.hostname}:${s.port} succeeded — the service is exposed ` +
        'beyond loopback. ' + s.note + ' ' +
        'This probe does not authenticate or fingerprint the service; an open port is an ' +
        'exposure signal, not proof of a specific vulnerability.',
      location:     `${endpoint} (tcp/${s.port})`,
      fix:          s.port === 1521
        ? 'Patch Oracle to the Dec 2026 CSPU (19.33+/23.26.4+/21.x) or restrict 1521 to application subnets via firewall/security list.'
        : 'Bind the service to localhost or a private interface, require auth, and restrict the port at the firewall/security list.',
      refs:         s.id ? [s.id] : ['CWE-668', 'OWASP A05:2021 Security Misconfiguration'],
    });
  }

  return findings;
}
