/**
 * Lite audit route — identical to audit.ts but omits AI feedback entirely.
 * No ACE Data Cloud dependency, no ACEDATA_API_KEY required.
 */
import { Router }            from 'express';
import rateLimit             from 'express-rate-limit';
import { verifyPayment }     from '../verify.js';
import { fetchRepo, parseRepoUrl } from '../github.js';
import { analyzeStatic }     from '../static/index.js';
import { runDynamicProbes }  from '../dynamic/index.js';
import { buildReport }       from '../report.js';
import { AUDIT_PRICE_USDC, config } from '../config.js';
import { NETWORKS, USDC as USDC_ASSET, usdc, encode, HEADER , EIP712_DOMAIN} from '@hfsp/x402-common';

import { usesLegacyPayment } from '../x402.js';

export const auditRouter = Router();

const limiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests — try again in 10 minutes' },
});

auditRouter.get('/', (req, res) => {
  const repo = typeof req.query.repo === 'string' ? req.query.repo.trim() : null;
  if (!repo) {
    res.status(400).json({ error: 'Missing ?repo= parameter', example: 'GET /audit?repo=https://github.com/owner/repo' });
    return;
  }
  try { parseRepoUrl(repo); } catch {
    res.status(400).json({ error: 'Invalid GitHub repo URL' });
    return;
  }

  const resource = `${req.protocol}://${req.get('host')}/audit`;

  const challenge = {
    x402Version: 2 as const,
    resource: {
      url:         resource,
      description: `x402 security audit for ${repo}`,
      mimeType:    'application/json',
    },
    accepts: [
      {
        scheme:            'exact',
        network:           NETWORKS.base,
        amount:            usdc(AUDIT_PRICE_USDC),
        asset:             USDC_ASSET.base,
        payTo:             config.PAYMENT_RECIPIENT_BASE,
        maxTimeoutSeconds: 300,
        extra:             EIP712_DOMAIN.base,
      },
      {
        scheme:            'exact',
        network:           NETWORKS.solana,
        amount:            usdc(AUDIT_PRICE_USDC),
        asset:             USDC_ASSET.solana,
        payTo:             config.PAYMENT_RECIPIENT_SOL,
        maxTimeoutSeconds: 300,
        extra:             {},
      },
    ],
  };

  res.set(HEADER.required, encode(challenge)).status(402).json({
    ...challenge,
    error:       'Payment required to run security audit',
    description: `x402 security audit for ${repo}`,
    audit: {
      repo,
      includes: [
        'Secret scanning — 25+ provider rules + entropy detection',
        'SAST — OWASP Top 10 / CWE heuristics (SQLi, cmd injection, SSRF, weak crypto, eval, path traversal, JWT, TLS bypass)',
        'x402 deep checks — webhook parse-before-verify, replay/idempotency, amount & network validation',
        'Static analysis — CORS misconfiguration, payment bypass patterns',
        'Dynamic probing — live auth bypass, CORS probe, info-leak probe, schema-leak probe, exposed-files probe, TLS posture, rate-limit observation',
      ],
      turnaround: '~30 seconds',
      aiInsights: false,
    },
    costBreakdown: {
      priceUsdc:  AUDIT_PRICE_USDC,
      serviceFee: '100% — no third-party fees',
    },
    howToPay: [
      `Option A (Base):    Send ${AUDIT_PRICE_USDC} USDC on Base to ${config.PAYMENT_RECIPIENT_BASE}`,
      `Option B (Solana):  Send ${AUDIT_PRICE_USDC} USDC on Solana to ${config.PAYMENT_RECIPIENT_SOL}`,
      `Then POST /audit with X-Payment: <txHash or signature> and body { "repo": "${repo}" }`,
    ],
    extensions: { bazaar: { discoverable: true, category: 'security' } },
  });
});

auditRouter.post('/', limiter, async (req, res) => {
  const txHash   = (req.headers['x-payment'] as string | undefined)?.trim();
  const repo     = typeof req.body?.repo     === 'string' ? req.body.repo.trim()     : null;
  const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : null;
  const verify   = req.body?.verify === true;

  if (usesLegacyPayment(req) && !txHash) { res.status(400).json({ error: 'Missing X-Payment header' }); return; }
  if (!repo)   { res.status(400).json({ error: 'Missing body.repo' }); return; }

  try { parseRepoUrl(repo); } catch {
    res.status(400).json({ error: 'Invalid GitHub repo URL' });
    return;
  }

  if (endpoint) {
    try {
      const u = new URL(endpoint);
      if (u.protocol !== 'https:') throw new Error();
    } catch {
      res.status(400).json({ error: 'endpoint must be a valid HTTPS URL' });
      return;
    }
  }

  if (usesLegacyPayment(req)) {
    const { ok, error } = await verifyPayment(txHash!);
    if (!ok) { res.status(402).json({ error }); return; }
  }

  try {
    const repoMeta = await fetchRepo(repo);
    const liveUrl  = endpoint ?? repoMeta.liveEndpoint;

    const [staticResult, dynamicFindings] = await Promise.all([
      analyzeStatic(repoMeta.files),
      liveUrl ? runDynamicProbes(liveUrl, { verify }) : Promise.resolve([]),
    ]);

    const report = buildReport(
      repo, repoMeta.commitSha, liveUrl,
      repoMeta.files.length, !!liveUrl,
      [...staticResult.findings, ...dynamicFindings],
      staticResult.coverage,
      staticResult.attackSurface,
    );

    console.log(`[audit-lite] ${repo} → ${report.summary.verdict} (${report.summary.total} findings)`);
    res.status(200).json(report);
  } catch (err) {
    console.error('[audit-lite] error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Audit failed — repo may be private or unreachable' });
  }
});
