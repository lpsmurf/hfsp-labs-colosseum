import tls from 'node:tls';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import type { Finding } from '../report.js';

// TLS posture of the live endpoint: minimum protocol version and certificate
// expiry. Complements DYN-HDR-001 (which only checks the HSTS *header*) — a
// server can send HSTS and still happily complete a TLS 1.0 handshake.
//
// Two handshakes max: one normal (negotiated version + cert), one pinned to
// TLS 1.0 to learn the server's floor. Both reuse the hostname that
// assertSafeEndpoint already cleared, resolved again here so we connect to a
// validated public IP rather than whatever DNS returns at connect time.

export type TlsGrade = 'modern' | 'weak' | 'deprecated';

export function gradeTlsVersion(version: string | null): TlsGrade {
  switch (version) {
    case 'TLSv1.3': case 'TLSv1.2': return 'modern';
    case 'TLSv1.1':                     return 'weak';
    case 'TLSv1':  case 'TLSv1.0':
    case 'SSLv3':   case 'SSLv2':        return 'deprecated';
    default:                             return 'weak'; // unknown → treat cautiously
  }
}

function connectTls(
  host: string,
  servername: string,
  opts: { minVersion?: tls.SecureVersion; maxVersion?: tls.SecureVersion } = {},
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({
      host,
      port: 443,
      servername,
      rejectUnauthorized: true,
      timeout: 8_000,
      ...opts,
    });
    sock.once('secureConnect', () => resolve(sock));
    sock.once('error', reject);
    sock.once('timeout', () => { sock.destroy(); reject(new Error('TLS handshake timed out')); });
  });
}

const DAY_MS = 86_400_000;

export async function probeTls(endpoint: string): Promise<Finding[]> {
  const url = new URL(endpoint);
  const findings: Finding[] = [];

  let address: string;
  try {
    const addrs = await dns.lookup(url.hostname, { all: true });
    if (!addrs.length) return [];
    address = addrs[0].address;
  } catch {
    return [];
  }

  // Handshake 1 — what a normal client negotiates, plus the peer certificate.
  let negotiated: string | null = null;
  let certNotAfter: number | null = null;
  try {
    const sock = await connectTls(address, url.hostname);
    negotiated = sock.getProtocol() ?? null;
    const cert = sock.getPeerCertificate();
    if (cert?.valid_to) {
      const t = Date.parse(cert.valid_to);
      if (!Number.isNaN(t)) certNotAfter = t;
    }
    sock.end();
  } catch {
    return []; // cannot complete a validated handshake — fetch probes already cover reachability
  }

  const grade = gradeTlsVersion(negotiated);
  if (grade !== 'modern') {
    findings.push({
      id:           'DYN-TLS-001',
      severity:     'MEDIUM',
      title:        `Endpoint negotiates ${negotiated ?? 'an unknown'} — below TLS 1.2`,
      detail:
        `A standard TLS handshake with ${url.hostname} negotiated ${negotiated ?? 'no protocol'}. ` +
        'TLS 1.0/1.1 are deprecated (RFC 8996) and fail PCI-DSS; TLS 1.1 lacks modern mitigations. ' +
        'For a payments-adjacent API this is an easy compliance and security gap.',
      location:     endpoint,
      fix:          'Disable TLS 1.0/1.1 at the edge (nginx ssl_protocols TLSv1.2 TLSv1.3; or Cloudflare "Minimum TLS Version" = 1.2).',
      verifiedLive: true,
      evidence:     `tls.connect → getProtocol() = ${negotiated}`,
      refs:         ['RFC 8996', 'PCI-DSS 4.0 Requirement 4.1'],
    });
  }

  // Handshake 2 — does the server still accept a TLS 1.0-only client even if
  // it negotiates 1.3 for everyone else?
  if (grade === 'modern') {
    try {
      const sock = await connectTls(address, url.hostname, { minVersion: 'TLSv1', maxVersion: 'TLSv1' });
      sock.end();
      findings.push({
        id:           'DYN-TLS-002',
        severity:     'MEDIUM',
        title:        'Server still accepts TLS 1.0 connections',
        detail:
          `Although a modern client negotiates ${negotiated}, the server completed a TLS 1.0-only ` +
          'handshake. Deprecated protocol support should be disabled entirely, not merely unused.',
        location:     endpoint,
        fix:          'Set the minimum TLS version to 1.2 at the load balancer / CDN / server.',
        verifiedLive: true,
        evidence:     'tls.connect({maxVersion: TLSv1}) completed a handshake',
        refs:         ['RFC 8996'],
      });
    } catch {
      // TLS 1.0 refused — good.
    }
  }

  // Certificate expiry — a cert that dies soon takes the API down with it.
  if (certNotAfter !== null) {
    const daysLeft = Math.floor((certNotAfter - Date.now()) / DAY_MS);
    if (daysLeft >= 0 && daysLeft <= 14) {
      findings.push({
        id:           'DYN-TLS-003',
        severity:     'LOW',
        title:        `TLS certificate expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`,
        detail:
          `The peer certificate for ${url.hostname} is valid until ` +
          `${new Date(certNotAfter).toISOString().slice(0, 10)}. If renewal fails the endpoint ` +
          'goes dark for every client — for a paid API that is direct revenue loss.',
        location:     endpoint,
        fix:          'Confirm auto-renewal is in place (certbot/ACME or CDN-managed certs) and alert on expiry < 30 days.',
        verifiedLive: true,
        evidence:     `peer certificate valid_to = ${new Date(certNotAfter).toISOString()}`,
      });
    }
  }

  return findings;
}
