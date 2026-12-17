import { describe, it, expect } from 'vitest';
import { specStatus, checkDevToolPins } from '../src/static/devtools.js';

const pkg = (deps: Record<string, string>) =>
  checkDevToolPins({ path: 'package.json', content: JSON.stringify({ devDependencies: deps }) });

describe('devtool pins — specStatus (vite floor 8.3.7)', () => {
  it('exact pins below the floor are vulnerable', () => {
    expect(specStatus('8.3.4', '8.3.7')).toBe('vulnerable');
    expect(specStatus('5.4.21', '8.3.7')).toBe('vulnerable');
    expect(specStatus('<8.3.7', '8.3.7')).toBe('vulnerable');
  });
  it('ranges straddling the floor are maybe — the lockfile decides', () => {
    expect(specStatus('^8.3.4', '8.3.7')).toBe('maybe');
    expect(specStatus('~8.3.4', '8.3.7')).toBe('maybe');
    expect(specStatus('>=8.3.4', '8.3.7')).toBe('maybe');
  });
  it('specs that cannot resolve below the floor are ok', () => {
    expect(specStatus('8.3.7', '8.3.7')).toBe('ok');
    expect(specStatus('^8.3.7', '8.3.7')).toBe('ok');
    expect(specStatus('>=8.3.7', '8.3.7')).toBe('ok');
  });
  it('caret ceilings below the floor are vulnerable (esbuild floor 0.25.0)', () => {
    expect(specStatus('^0.24.0', '0.25.0')).toBe('vulnerable');
    expect(specStatus('^0.25.0', '0.25.0')).toBe('ok');
  });
  it('non-registry specs are unknown', () => {
    for (const s of ['*', 'latest', 'github:foo/bar', 'file:../x', 'workspace:*']) {
      expect(specStatus(s, '8.3.7'), s).toBe('unknown');
    }
  });
});

describe('checkDevToolPins', () => {
  it('flags a vulnerable vite pin in devDependencies as HIGH', () => {
    const out = pkg({ vite: '8.3.4' });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      id: 'SUPPLY-007', severity: 'HIGH',
      location: 'package.json → devDependencies.vite',
    });
    expect(out[0].refs?.join(' ')).toContain('CVE-2026-140097');
  });
  it('flags a straddling range as MEDIUM', () => {
    const out = pkg({ vite: '^8.3.4' });
    expect(out.map(f => [f.severity, f.confidence])).toEqual([['MEDIUM', 'MEDIUM']]);
  });
  it('flags esbuild below 0.25.0', () => {
    const out = pkg({ esbuild: '0.24.2' });
    expect(out).toHaveLength(1);
    expect(out[0].refs?.join(' ')).toContain('GHSA-67mh-4wv8-2f99');
  });
  it('stays quiet on fixed versions and unrelated deps', () => {
    expect(pkg({ vite: '8.3.7', esbuild: '0.25.0', react: '19.0.0' })).toEqual([]);
  });
  it('ignores non-package.json files and broken JSON', () => {
    expect(checkDevToolPins({ path: 'src/app.ts', content: '{"vite":"8.3.4"}' })).toEqual([]);
    expect(checkDevToolPins({ path: 'package.json', content: 'not json' })).toEqual([]);
  });
});
