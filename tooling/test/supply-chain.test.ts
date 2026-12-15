// SPDX-License-Identifier: Apache-2.0
// WP-003: check-dco, check-licenses, gitleaks (T0.3), bundle-budget.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluate as evaluateBudget, measure } from '../bundle-budget.mjs';
import { checkWasmEncoding } from '../check-host-encoding.mjs';
import { evaluate, spdxSatisfies } from '../check-licenses.mjs';

const tooling = join(import.meta.dirname, '..');
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'supply-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sh(cwd: string, cmd: string, ...args: string[]): number | null {
  return spawnSync(cmd, args, { cwd, encoding: 'utf8' }).status;
}

describe('check-dco', () => {
  function repo(): string {
    const d = tmp();
    sh(d, 'git', 'init', '-q');
    sh(d, 'git', 'config', 'user.name', 'Test User');
    sh(d, 'git', 'config', 'user.email', 'test@example.invalid');
    return d;
  }

  it('commit có Signed-off-by khớp tác giả thì đạt', () => {
    const d = repo();
    sh(d, 'git', 'commit', '-q', '-s', '--allow-empty', '-m', 'a');
    expect(sh(d, 'sh', join(tooling, 'check-dco.sh'))).toBe(0);
  });

  it('commit thiếu Signed-off-by thì từ chối', () => {
    const d = repo();
    sh(d, 'git', 'commit', '-q', '-s', '--allow-empty', '-m', 'a');
    sh(d, 'git', 'commit', '-q', '--allow-empty', '-m', 'b');
    expect(sh(d, 'sh', join(tooling, 'check-dco.sh'))).toBe(1);
  });

  it('Signed-off-by của người khác thì từ chối', () => {
    const d = repo();
    const msg = 'a\n\nSigned-off-by: Other <other@example.invalid>';
    sh(d, 'git', 'commit', '-q', '--allow-empty', '-m', msg);
    expect(sh(d, 'sh', join(tooling, 'check-dco.sh'))).toBe(1);
  });
});

describe('check-licenses', () => {
  const ok = (id: string): boolean => ['MIT', 'Apache-2.0'].includes(id);

  it('biểu thức SPDX: OR đạt khi một vế đạt, AND cần mọi vế', () => {
    expect(spdxSatisfies('MIT OR GPL-3.0-only', ok)).toBe(true);
    expect(spdxSatisfies('(MIT AND GPL-3.0-only)', ok)).toBe(false);
    expect(spdxSatisfies('(GPL-2.0 OR (MIT AND Apache-2.0))', ok)).toBe(true);
    expect(spdxSatisfies('Apache-2.0 WITH LLVM-exception', ok)).toBe(true);
  });

  const dep = (license: string, dependencies = {}) => ({ version: '1.0.0', license, dependencies });

  it('dependency trực tiếp GPL giả lập bị chặn', () => {
    const { findings } = evaluate(
      [{ name: '@faibotic/x', dependencies: { 'fake-gpl': dep('GPL-3.0-only') } }],
      [],
    );
    expect(findings).toMatchObject([{ level: 'error', name: 'fake-gpl' }]);
  });

  it('bắc cầu: license lạ chỉ cảnh báo, GPL/LGPL thì chặn', () => {
    const tree = dep('MIT', { odd: dep('BlueOak-1.0.0'), lg: dep('LGPL-2.1-or-later') });
    const { findings } = evaluate([{ name: '@faibotic/x', dependencies: { a: tree } }], []);
    expect(findings.find((f) => f.name === 'odd')?.level).toBe('warn');
    expect(findings.find((f) => f.name === 'lg')?.level).toBe('error');
  });

  it('devDependencies chỉ cảnh báo, kể cả GPL', () => {
    const { findings } = evaluate(
      [{ name: 'root', devDependencies: { tool: dep('GPL-3.0-only') } }],
      [],
    );
    expect(findings).toMatchObject([{ level: 'warn' }]);
  });

  it('ngoại lệ có trong danh sách thì không báo', () => {
    const { findings } = evaluate(
      [{ name: '@faibotic/x', dependencies: { special: dep('CC-BY-4.0') } }],
      [{ package: 'special', license: 'CC-BY-4.0' }],
    );
    expect(findings).toEqual([]);
  });

  it('phông @fontsource OFL-1.1 được nhận qua danh sách ngoại lệ của repo', () => {
    const file = JSON.parse(readFileSync(join(tooling, 'license-exceptions.json'), 'utf8')) as {
      exceptions: { package: string; license: string }[];
    };
    const deps = Object.fromEntries(
      ['@fontsource/inter', '@fontsource/be-vietnam-pro', '@fontsource/jetbrains-mono'].map((n) => [
        n,
        dep('OFL-1.1'),
      ]),
    );
    expect(
      evaluate([{ name: '@faibotic/studio', dependencies: deps }], file.exceptions).findings,
    ).toEqual([]);
    const other = { 'some-font': dep('OFL-1.1') };
    expect(
      evaluate([{ name: '@faibotic/studio', dependencies: other }], file.exceptions).findings,
    ).toMatchObject([{ level: 'error' }]);
  });

  it('gói workspace (link:) bỏ qua', () => {
    const { findings, prod } = evaluate(
      [{ name: '@faibotic/x', dependencies: { '@faibotic/contracts': { version: 'link:../c' } } }],
      [],
    );
    expect(findings).toEqual([]);
    expect(prod.size).toBe(0);
  });
});

const hasGitleaks = spawnSync('gitleaks', ['version']).status === 0;

describe('gitleaks', () => {
  it.skipIf(!hasGitleaks)('T0.3: bắt được token mẫu sinh lúc chạy', () => {
    expect(sh(tooling, 'sh', join(tooling, 'test-gitleaks.sh'))).toBe(0);
  });
});

describe('bundle-budget', () => {
  const budget = {
    initial: { maxGzipBytes: 1000 },
    workers: [
      { name: 'control.worker', match: 'control\\.worker-[^/]*\\.js$', maxGzipBytes: 500 },
      { name: 'ort-wasm', match: 'ort-wasm[^/]*\\.wasm$', maxBrotliBytes: 200 },
    ],
  };

  function dist(files: Record<string, string | Buffer>): string {
    const d = tmp();
    mkdirSync(join(d, 'assets'));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(d, name), content);
    return d;
  }

  it('đo gzip và brotli từng tài sản, bỏ file không phải tài sản', () => {
    const files = measure(
      dist({ 'assets/a.js': 'x'.repeat(10_000), 'index.html': '<!doctype html>', 'note.txt': 'x' }),
    );
    expect(files.map((f) => f.file).sort()).toEqual(['assets/a.js', 'index.html']);
    expect(files[0]?.raw).toBe(10_000);
    expect(files[0]?.gzip).toBeLessThan(200);
    expect(files[0]?.brotli).toBeLessThan(200);
  });

  it('worker tải lười không tính vào ngân sách ban đầu; .wasm đo brotli', () => {
    const groups = evaluateBudget(
      measure(
        dist({
          'index.html': '<!doctype html>',
          'assets/index-abc.js': 'console.log(1)',
          'assets/control.worker-abc.js': 'y'.repeat(50_000),
          'assets/ort-wasm-simd.wasm': Buffer.alloc(4096, 7),
        }),
      ),
      budget,
    );
    const g = Object.fromEntries(groups.map((x) => [x.name, x]));
    expect(g.initial?.files.map((f) => f.file).sort()).toEqual([
      'assets/index-abc.js',
      'index.html',
    ]);
    expect(g['control.worker']?.files).toHaveLength(1);
    expect(g['ort-wasm']?.metric).toBe('brotli');
    expect(groups.some((x) => x.over)).toBe(false);
  });

  it('một worker vượt trần riêng thì báo vượt, ban đầu vẫn đạt', () => {
    const random = randomBytes(4000); // không nén được
    const groups = evaluateBudget(
      measure(dist({ 'index.html': 'x', 'assets/control.worker-z.js': random })),
      budget,
    );
    expect(groups.find((x) => x.name === 'control.worker')?.over).toBe(true);
    expect(groups.find((x) => x.name === 'initial')?.over).toBe(false);
  });
});

describe('check-host-encoding', () => {
  async function serve(
    headers: Record<string, string>,
  ): Promise<{ url: string; close: () => void }> {
    const server = createServer((_req, res) => {
      res.writeHead(200, headers);
      res.end(
        headers['content-encoding'] === 'br'
          ? brotliCompressSync(Buffer.alloc(64))
          : Buffer.alloc(64),
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/a.wasm`, close: () => server.close() };
  }

  it('host nén brotli và đúng content-type thì đạt', async () => {
    const s = await serve({ 'content-type': 'application/wasm', 'content-encoding': 'br' });
    expect((await checkWasmEncoding(s.url)).ok).toBe(true);
    s.close();
  });

  it('host không nén thì báo lỗi', async () => {
    const s = await serve({ 'content-type': 'application/wasm' });
    const r = await checkWasmEncoding(s.url);
    expect(r).toMatchObject({ ok: false, encoding: null });
    s.close();
  });
});
