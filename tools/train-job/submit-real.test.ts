// SPDX-License-Identifier: Apache-2.0
// submit-real.ts: dry-run không gọi mạng, token không lộ; chạy thật đi đúng thứ tự trên Hub giả.
import { describe, expect, it } from 'vitest';
import { TRAIN_JOB_FILES } from '../../packages/train/src/manifest.gen.ts';
import { estimateFromHardware, main, maxCostUsd, parseArgs, type Deps } from './submit-real.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Ghép lúc chạy để chuỗi trong mã nguồn không giống token thật.
const TOKEN = ['hf', 'FAKEfakeFAKEfakeFAKEfakeFAKEfake12'].join('_');
const ROOT = join(import.meta.dirname, '..', '..');

interface Call {
  readonly kind: 'fetch' | 'run';
  readonly what: string;
  readonly auth: boolean;
}

function fakeDeps(over: { private?: boolean } = {}): {
  deps: Deps;
  lines: string[];
  calls: Call[];
  argvs: string[][];
} {
  const lines: string[] = [];
  const calls: Call[] = [];
  const argvs: string[][] = [];
  const sha = 'a'.repeat(40);
  const files = new Map(Object.keys(TRAIN_JOB_FILES).map((p) => [p, readFileSync(join(ROOT, p))]));
  const deps: Deps = {
    log: (l) => lines.push(l),
    run: (cmd, args) => {
      argvs.push([cmd, ...args]);
      calls.push({ kind: 'run', what: `${cmd} ${args.slice(0, 2).join(' ')}`, auth: false });
      if (cmd.endsWith('python3') || args[0] === '-c') return { code: 0, out: '0.6.1\n' };
      return { code: 0, out: 'ok\n' };
    },
    fetch: (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const h = new Headers(init?.headers);
      calls.push({
        kind: 'fetch',
        what: `${init?.method ?? 'GET'} ${url.replace('https://huggingface.co', '')}`,
        auth: h.has('authorization'),
      });
      const json = (v: unknown): Promise<Response> => Promise.resolve(Response.json(v));
      if (url.endsWith('/api/whoami-v2'))
        return json({ name: 'alice', orgs: [{ name: 'lab' }], canPay: true });
      if (url.includes('/revision/main')) return json({ sha });
      if (url.includes('/resolve/')) {
        const p = url.split(`/resolve/${sha}/`)[1]!;
        return Promise.resolve(new Response(files.get(p) ?? 'x'));
      }
      if (url.endsWith('/api/jobs/hardware'))
        return json([
          { name: 'cpu-basic', unitCostUSD: 0.000167, unitLabel: 'minute' },
          { name: 't4-small', unitCostUSD: 0.006667, unitLabel: 'minute' },
        ]);
      if (url.includes('/api/jobs/')) {
        const body = JSON.parse(init?.body as string) as { secrets: { HF_TOKEN: string } };
        expect(body.secrets.HF_TOKEN).toBe(TOKEN);
        return json({ id: 'job123' });
      }
      if (/\/api\/(datasets|models)\/[^/]+\/[^/]+$/.test(url))
        return json({ private: over.private ?? true });
      return Promise.resolve(new Response('not found', { status: 404 }));
    },
  };
  return { deps, lines, calls, argvs };
}

describe('submit-real', () => {
  it('mặc định dry-run: không gọi mạng, không chạy lệnh, token che, đúng cấu hình đã duyệt', async () => {
    const f = fakeDeps();
    const code = await main(['alice'], { HF_TOKEN: TOKEN }, f.deps);
    expect(code).toBe(0);
    expect(f.calls).toEqual([]);
    const out = f.lines.join('\n');
    expect(out).not.toContain(TOKEN);
    expect(out).toContain('"HF_TOKEN": "***"');
    expect(out).toContain('"flavor": "cpu-basic"');
    expect(out).toContain('"timeoutSeconds": 2400');
    expect(out).toContain('"FAIBOTIC_EXPORT_ONNX": "0"');
    expect(out).toContain('"FAIBOTIC_STEPS": "200"');
    expect(out).toContain('DRY-RUN');
  });

  it('thiếu HF_TOKEN hoặc namespace: từ chối', async () => {
    expect(await main(['alice'], {}, fakeDeps().deps)).toBe(2);
    expect(await main([], { HF_TOKEN: TOKEN }, fakeDeps().deps)).toBe(2);
    expect(() => parseArgs(['alice', '--timeout', '0'])).toThrow();
  });

  it('trần chi phí cpu-basic 2400 s dưới 0,01 USD', () => {
    expect(maxCostUsd(parseArgs(['alice']))).toBeCloseTo(0.00667, 4);
  });

  it('--yes: đúng thứ tự a–f, token không vào argv hay log, resolve không gửi token', async () => {
    const f = fakeDeps();
    const code = await main(
      ['alice', '--yes', '--workdir', '/tmp/x'],
      { HF_TOKEN: TOKEN, COMPAT_PYTHON: 'python3' },
      f.deps,
    );
    expect(f.lines.join('\n')).not.toContain(TOKEN);
    expect(code).toBe(0);
    for (const a of f.argvs) expect(a.join(' ')).not.toContain(TOKEN);
    const order = f.calls.map((c) => c.what);
    const idx = (s: string): number => order.findIndex((w) => w.includes(s));
    expect(idx('whoami')).toBeLessThan(idx('build.sh'));
    expect(idx('build.sh')).toBeLessThan(idx('repos create'));
    expect(idx('repos create')).toBeLessThan(idx('upload alice/faibotic-synth'));
    expect(idx('POST /api/jobs/alice')).toBe(order.length - 1);
    expect(f.calls.filter((c) => c.what.includes('/resolve/')).every((c) => !c.auth)).toBe(true);
    expect(f.lines.join('\n')).toContain('Job id: job123');
    expect(f.lines.join('\n')).toContain(
      'hf repos delete alice/faibotic-synth-so101-test --repo-type dataset',
    );
  });

  it('repo dataset không riêng tư: dừng trước khi upload, không tạo job', async () => {
    const f = fakeDeps({ private: false });
    const code = await main(['alice', '--yes', '--workdir', '/tmp/x'], { HF_TOKEN: TOKEN }, f.deps);
    expect(code).toBe(1);
    expect(f.calls.some((c) => c.what.startsWith('hf upload'))).toBe(false);
    expect(f.calls.some((c) => c.what.startsWith('POST /api/jobs/'))).toBe(false);
  });

  it('namespace không thuộc token: dừng ở bước 0', async () => {
    const f = fakeDeps();
    expect(await main(['bob', '--yes'], { HF_TOKEN: TOKEN }, f.deps)).toBe(1);
    expect(f.calls.map((c) => c.what)).toEqual(['GET /api/whoami-v2']);
  });
});

describe('submit-real: trần chi phí', () => {
  const env = { HF_TOKEN: TOKEN, COMPAT_PYTHON: 'python3' };
  const wrote = (f: ReturnType<typeof fakeDeps>): boolean =>
    f.calls.some((c) => c.what.startsWith('hf ') || c.what.startsWith('POST'));

  it('flavor khác cpu-basic không có --max-cost-usd: từ chối --yes, không gọi mạng', async () => {
    const f = fakeDeps();
    expect(await main(['alice', '--yes', '--flavor', 't4-small'], env, f.deps)).toBe(2);
    expect(f.calls).toEqual([]);
    expect(f.lines.join('\n')).toContain('cần --max-cost-usd');
  });

  it('ước từ jobs/hardware vượt trần: dừng trước mọi bước ghi lên Hub', async () => {
    const f = fakeDeps();
    const argv = ['alice', '--yes', '--flavor', 't4-small', '--max-cost-usd', '0.1'];
    expect(await main([...argv, '--workdir', '/tmp/x'], env, f.deps)).toBe(1);
    expect(f.calls.map((c) => c.what)).toEqual(['GET /api/whoami-v2', 'GET /api/jobs/hardware']);
    expect(wrote(f)).toBe(false);
    expect(f.lines.join('\n')).toContain('ước chi phí 0.2667 USD vượt trần 0.1 USD');
  });

  it('ước trong trần: tạo job', async () => {
    const f = fakeDeps();
    const argv = ['alice', '--yes', '--flavor', 't4-small', '--max-cost-usd', '0.5'];
    expect(await main([...argv, '--workdir', '/tmp/x'], env, f.deps)).toBe(0);
    expect(f.calls.at(-1)?.what).toBe('POST /api/jobs/alice');
    expect(f.lines.join('\n')).toContain('Ước chi phí trần 0.2667 USD');
  });

  it('flavor không có trong jobs/hardware: không tạo job', async () => {
    const f = fakeDeps();
    const argv = ['alice', '--yes', '--flavor', 'a100-large', '--max-cost-usd', '0.5'];
    expect(await main([...argv, '--workdir', '/tmp/x'], env, f.deps)).toBe(1);
    expect(wrote(f)).toBe(false);
  });

  it('--max-cost-usd sai hoặc quá 1 USD: lỗi tham số', () => {
    expect(() => parseArgs(['alice', '--max-cost-usd', '2'])).toThrow();
    expect(() => parseArgs(['alice', '--max-cost-usd', 'abc'])).toThrow();
    expect(() => parseArgs(['alice', '--max-cost-usd', '0'])).toThrow();
    expect(parseArgs(['alice', '--max-cost-usd', '0.27']).maxCostUsd).toBe(0.27);
  });

  it('giá Hub thiếu unitLabel hoặc khác phút: không ước, từ chối (không đoán đơn vị)', () => {
    const o = parseArgs(['alice']);
    expect(
      estimateFromHardware([{ name: 'cpu-basic', unitCostUSD: 0.000167, unitLabel: 'minute' }], o),
    ).toBeCloseTo((0.000167 * o.timeoutSeconds) / 60, 8);
    expect(estimateFromHardware([{ name: 'cpu-basic', unitCostUSD: 0.000167 }], o)).toMatch(
      /không ghi đơn vị/,
    );
    expect(
      estimateFromHardware([{ name: 'cpu-basic', unitCostUSD: 0.01, unitLabel: 'hour' }], o),
    ).toMatch(/không phải phút/);
  });
});
