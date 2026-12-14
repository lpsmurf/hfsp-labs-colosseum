import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { probeRateLimit } from '../src/dynamic/rate-limit.js';
import { probeExposedFiles } from '../src/dynamic/exposed-files.js';
import { probePaymentVerify } from '../src/dynamic/payment-verify.js';
import { gradeTlsVersion } from '../src/dynamic/tls.js';

function listen(handler: Parameters<typeof createServer>[0]): Promise<{ server: Server; base: string }> {
  return new Promise(resolve => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    });
  });
}

describe('probeRateLimit', () => {
  it('reports when a burst is served with no throttling', async () => {
    const { server, base } = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    try {
      const findings = await probeRateLimit(`${base}/api`);
      expect(findings.map(f => f.id)).toEqual(['DYN-RATE-001']);
      expect(findings[0].verifiedLive).toBe(true);
      expect(findings[0].severity).toBe('LOW');
    } finally { server.close(); }
  });

  it('is silent when the endpoint pushes back with 429', async () => {
    const { server, base } = await listen((_req, res) => {
      res.writeHead(429, { 'retry-after': '60' });
      res.end('{}');
    });
    try {
      expect(await probeRateLimit(`${base}/api`)).toEqual([]);
    } finally { server.close(); }
  });
});

describe('probeExposedFiles', () => {
  it('flags marker-verified .git and .env exposure', async () => {
    const { server, base } = await listen((req, res) => {
      if (req.url === '/.git/HEAD') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        return res.end('ref: refs/heads/main\n');
      }
      if (req.url === '/.env') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        return res.end('API_KEY=supersecret\nDATABASE_URL=postgres://x\n');
      }
      res.writeHead(404); res.end('not found');
    });
    try {
      const findings = await probeExposedFiles(`${base}/api`);
      const ids = findings.map(f => f.id).sort();
      expect(ids).toEqual(['DYN-FILE-001', 'DYN-FILE-002']);
      // Contents must never leak into the report.
      expect(JSON.stringify(findings)).not.toContain('supersecret');
      expect(JSON.stringify(findings)).not.toContain('postgres://');
      expect(findings.every(f => f.verifiedLive)).toBe(true);
    } finally { server.close(); }
  });

  it('ignores SPA catch-all HTML responses', async () => {
    const { server, base } = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!DOCTYPE html><html><body>app</body></html>');
    });
    try {
      expect(await probeExposedFiles(`${base}/api`)).toEqual([]);
    } finally { server.close(); }
  });
});

describe('probePaymentVerify', () => {
  it('confirms a bypass when a fabricated credential is served', async () => {
    const { server, base } = await listen((req, res) => {
      // Vulnerable gate: any PAYMENT-SIGNATURE/X-PAYMENT presence → 200.
      if (req.headers['payment-signature'] || req.headers['x-payment']) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('{"data":"paid content"}');
      }
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end('{"error":"payment required"}');
    });
    try {
      const findings = await probePaymentVerify(`${base}/paid`);
      expect(findings.map(f => f.id)).toContain('DYN-PAY-001');
      expect(findings[0].severity).toBe('CRITICAL');
      expect(findings[0].verifiedLive).toBe(true);
    } finally { server.close(); }
  });

  it('is silent when every fabricated credential is rejected', async () => {
    const { server, base } = await listen((_req, res) => {
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end('{"error":"payment required"}');
    });
    try {
      expect(await probePaymentVerify(`${base}/paid`)).toEqual([]);
    } finally { server.close(); }
  });

  it('does nothing when the endpoint is not payment-gated', async () => {
    const { server, base } = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"open":true}');
    });
    try {
      expect(await probePaymentVerify(`${base}/open`)).toEqual([]);
    } finally { server.close(); }
  });
});

describe('gradeTlsVersion', () => {
  it('classifies protocol versions', () => {
    expect(gradeTlsVersion('TLSv1.3')).toBe('modern');
    expect(gradeTlsVersion('TLSv1.2')).toBe('modern');
    expect(gradeTlsVersion('TLSv1.1')).toBe('weak');
    expect(gradeTlsVersion('TLSv1')).toBe('deprecated');
    expect(gradeTlsVersion('SSLv3')).toBe('deprecated');
    expect(gradeTlsVersion(null)).toBe('weak');
  });
});
