// SPDX-License-Identifier: Apache-2.0
// Phần tải ban đầu của Studio không kéo three, flechette, parquet-wasm, mediabunny (CTO 3.4);
// index.html của bản build không nạp sẵn file của nhóm tải lười (twin, worker, wasm).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluate as evaluateBudget, lazyRefsInHtml } from '../bundle-budget.mjs';
import { workspacePackages } from '../eslint/configs.js';
import { checkRule, staticImports, walkStatic } from '../import-graph.mjs';

const repoRoot = join(import.meta.dirname, '..', '..');
type Budget = Parameters<typeof lazyRefsInHtml>[1] & {
  workers: { name: string; match: string; maxFiles?: number }[];
  forbidStatic: { name: string; entry: string; packages: string[] }[];
};
const budget = JSON.parse(
  readFileSync(join(repoRoot, 'tooling/bundle-budget.json'), 'utf8'),
) as Budget;
const LAZY = [
  'three',
  '@uwdata/flechette',
  'parquet-wasm',
  'mediabunny',
  '@huggingface/hub',
  'onnxruntime-web',
  'onnxruntime-common',
];
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'import-graph-'));
  dirs.push(dir);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
}

/** Studio giả: main → app → gói workspace `@faibotic/lc` (index chỉ v0_6_1; dataset-v3 kéo flechette). */
function fakeStudio(mainExtra: string): string {
  return tree({
    'apps/studio/index.html': '<script type="module" src="/src/main.tsx"></script>\n',
    'apps/studio/src/main.tsx': `import { App } from './app.tsx';\n${mainExtra}\nApp();\n`,
    'apps/studio/src/app.tsx': [
      "import type { Table } from '@uwdata/flechette';",
      "import wasmUrl from 'parquet-wasm/esm/parquet_wasm_bg.wasm?url';",
      "import { v } from '@faibotic/lc';",
      "export const App = () => import('three').then(() => [v, wasmUrl] as unknown as Table);",
    ].join('\n'),
    'packages/lc/package.json': JSON.stringify({
      name: '@faibotic/lc',
      exports: { '.': './src/index.ts', './dataset-v3': './src/dataset-v3.ts' },
    }),
    'packages/lc/src/index.ts': "export { v } from './v0_6_1.js';\n",
    'packages/lc/src/v0_6_1.ts': 'export const v = 1;\n',
    'packages/lc/src/dataset-v3.ts': "export * from '@uwdata/flechette';\n",
  });
}

const rule = { name: 'studio initial', entry: 'apps/studio/index.html', packages: LAZY };
const ws = { '@faibotic/lc': 'packages/lc' };

describe('bundle.initial', () => {
  it('import type, import() và ?url không tính là tải ban đầu', () => {
    const root = fakeStudio('');
    expect(checkRule(root, rule, ws)).toEqual({ skipped: false, hits: [] });
  });

  it('import tĩnh đường xuất riêng kéo flechette thì bị bắt, chỉ ra file gây ra', () => {
    const root = fakeStudio("import '@faibotic/lc/dataset-v3';");
    expect(checkRule(root, rule, ws).hits).toEqual([
      { pkg: '@uwdata/flechette', from: 'packages/lc/src/dataset-v3.ts' },
    ]);
  });

  it('parquet-wasm và mediabunny nhập tĩnh (cả export … from) bị bắt', () => {
    const root = fakeStudio("import 'parquet-wasm';\nexport { Output } from 'mediabunny';");
    expect(checkRule(root, rule, ws).hits.map((h) => h.pkg)).toEqual([
      'parquet-wasm',
      'mediabunny',
    ]);
  });

  it('staticImports bỏ import type và export type', () => {
    const root = tree({
      'a.ts':
        "import type { A } from 'x';\nexport type { B } from 'y';\nimport { c } from 'z';\nexport * from 'w';\nvoid c;\n",
    });
    expect(staticImports(join(root, 'a.ts'))).toEqual(['z', 'w']);
    expect([...walkStatic(root, [join(root, 'a.ts')], {}).externals.keys()]).toEqual(['z', 'w']);
  });

  it('Studio thật: phần tải ban đầu và control.worker không kéo thư viện nặng', () => {
    expect(budget.forbidStatic.map((r) => r.name)).toEqual([
      'studio initial',
      'control.worker',
      'recorder.worker',
      'policy/hub-model',
      'policy/link',
    ]);
    for (const r of budget.forbidStatic.filter(
      (x) => x.name === 'studio initial' || x.name === 'control.worker',
    )) {
      expect(r.packages).toEqual(expect.arrayContaining(LAZY));
      const res = checkRule(repoRoot, r, workspacePackages(repoRoot));
      expect(res.skipped).toBe(false);
      expect(res.hits).toEqual([]);
    }
  });

  it('recorder.worker (WP-308a): không kéo runtime, driver, sim, policy, three, hub, ORT; được dùng parquet và Mediabunny', () => {
    const r = budget.forbidStatic.find((x) => x.name === 'recorder.worker');
    expect(r?.entry).toBe('apps/studio/src/recorder/recorder.worker.ts');
    expect(r?.packages).toEqual(
      expect.arrayContaining([
        'three',
        '@huggingface/hub',
        'onnxruntime-web',
        '@faibotic/runtime',
        '@faibotic/feetech',
      ]),
    );
    expect(r?.packages).not.toContain('parquet-wasm');
    expect(r?.packages).not.toContain('mediabunny');
    if (r === undefined) return;
    // File chưa có thì luật bỏ qua; có rồi thì không được kéo gói cấm.
    expect(checkRule(repoRoot, r, workspacePackages(repoRoot)).hits).toEqual([]);
  });
});

describe('bundle.hub-ort', () => {
  it('hub và ORT nhập tĩnh từ gói workspace bị bắt; import() thì không', () => {
    const root = fakeStudio("import '@faibotic/lc/hub';");
    writeFileSync(
      join(root, 'packages/lc/package.json'),
      JSON.stringify({
        name: '@faibotic/lc',
        exports: { '.': './src/index.ts', './hub': './src/hub.ts' },
      }),
    );
    writeFileSync(
      join(root, 'packages/lc/src/hub.ts'),
      "import { commit } from '@huggingface/hub';\nexport * from 'onnxruntime-web/webgpu';\nexport const c = commit;\nexport const o = () => import('onnxruntime-common');\n",
    );
    expect(checkRule(root, rule, ws).hits.map((h) => h.pkg)).toEqual([
      '@huggingface/hub',
      'onnxruntime-web',
    ]);
  });

  it('phần tải ban đầu cấm gói driver của workspace', () => {
    const initial = budget.forbidStatic.find((r) => r.name === 'studio initial');
    expect(initial?.packages).toEqual(
      expect.arrayContaining([
        '@faibotic/runtime',
        '@faibotic/hal',
        '@faibotic/feetech',
        '@faibotic/transport',
      ]),
    );
    const root = fakeStudio('');
    const r = { ...rule, packages: ['@faibotic/lc'] };
    expect(checkRule(root, r, ws).hits).toEqual([
      { pkg: '@faibotic/lc', from: 'apps/studio/src/app.tsx' },
    ]);
  });

  it('nhóm hub-lib 64 KB gzip; ort-wasm 5 MB brotli và đúng một file', () => {
    expect(budget.workers.find((w) => w.name === 'hub-lib')).toEqual({
      name: 'hub-lib',
      match: 'hub-lib-[^/]*\\.js$',
      maxGzipBytes: 65536,
    });
    const ort = budget.workers.find((w) => w.name === 'ort-wasm');
    expect(ort).toMatchObject({ maxBrotliBytes: 5242880, maxFiles: 1 });
    const asset = (file: string) => ({ file, raw: 10, gzip: 10, brotli: 10 });
    const one = evaluateBudget([asset('assets/ort-wasm-simd-threaded.jsep-a.wasm')], budget);
    expect(one.find((g) => g.name === 'ort-wasm')?.over).toBe(false);
    const two = evaluateBudget(
      [
        asset('assets/ort-wasm-simd-threaded.jsep-a.wasm'),
        asset('assets/ort-wasm-simd-threaded-b.wasm'),
      ],
      budget,
    );
    expect(two.find((g) => g.name === 'ort-wasm')?.over).toBe(true);
    expect(
      evaluateBudget([asset('assets/hub-lib-x1.js')], budget).find((g) => g.name === 'hub-lib')
        ?.files,
    ).toHaveLength(1);
  });
});

describe('bundle.ort-js', () => {
  const asset = (file: string, gzip = 10) => ({ file, raw: gzip, gzip, brotli: gzip });

  it('nhóm ort-js 64 KB gzip, đúng một file; không nuốt chunk khác có chữ "ort." ở giữa tên', () => {
    expect(budget.workers.find((w) => w.name === 'ort-js')).toEqual({
      name: 'ort-js',
      match: '(?:^|/)ort\\.[^/]*\\.js$',
      maxGzipBytes: 65536,
      maxFiles: 1,
    });
    const one = evaluateBudget([asset('assets/ort.webgpu.bundle.min-Ab12.js', 39_833)], budget);
    expect(one.find((g) => g.name === 'ort-js')).toMatchObject({ over: false, gzip: 39_833 });
    const two = evaluateBudget(
      [asset('assets/ort.webgpu.min-a.js'), asset('assets/ort.wasm.min-b.js')],
      budget,
    );
    expect(two.find((g) => g.name === 'ort-js')?.over).toBe(true);
    expect(
      evaluateBudget([asset('assets/ort.min-a.js', 70_000)], budget).find(
        (g) => g.name === 'ort-js',
      )?.over,
    ).toBe(true);
    // `export.js`, `report.js` không phải ORT; wasm của ORT vẫn vào nhóm ort-wasm.
    const others = evaluateBudget(
      [asset('assets/export-x.js'), asset('assets/report.abc.js'), asset('assets/ort-wasm-a.wasm')],
      budget,
    );
    expect(others.find((g) => g.name === 'ort-js')?.files).toEqual([]);
    expect(others.find((g) => g.name === 'ort-wasm')?.files).toHaveLength(1);
  });

  it('index.html nạp sẵn chunk ORT thì bị bắt', () => {
    const html = '<link rel="modulepreload" href="/assets/ort.webgpu.min-a.js">';
    expect(lazyRefsInHtml(html, budget)).toEqual([
      { group: 'ort-js', ref: '/assets/ort.webgpu.min-a.js' },
    ]);
  });

  it('điểm vào hub-model và link của policy không kéo ORT (luật forbidStatic)', () => {
    const names = budget.forbidStatic.map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(['policy/hub-model', 'policy/link']));
    for (const r of budget.forbidStatic.filter((x) => x.name.startsWith('policy/'))) {
      expect(r.packages).toEqual(expect.arrayContaining(['onnxruntime-web', 'onnxruntime-common']));
    }
    const root = tree({
      'packages/policy/package.json': JSON.stringify({ name: '@faibotic/policy' }),
      'packages/policy/src/hub-model.ts': "export { m } from './onnx/model-cache.ts';\n",
      'packages/policy/src/onnx/model-cache.ts': 'export const m = 1;\n',
      'packages/policy/src/link/index.ts': "export { s } from '../onnx/session.ts';\n",
      'packages/policy/src/onnx/session.ts':
        "import * as ort from 'onnxruntime-web/webgpu';\nexport const s = ort;\n",
    });
    const pws = { '@faibotic/policy': 'packages/policy' };
    const rule = (n: string) => budget.forbidStatic.find((r) => r.name === n);
    expect(checkRule(root, rule('policy/hub-model') ?? fail(), pws).hits).toEqual([]);
    expect(checkRule(root, rule('policy/link') ?? fail(), pws).hits).toEqual([
      { pkg: 'onnxruntime-web', from: 'packages/policy/src/onnx/session.ts' },
    ]);
  });
});

function fail(): never {
  throw new Error('thiếu luật');
}

describe('bundle.lazy-preload', () => {
  it('nhóm twin có trần 256 KB gzip', () => {
    expect(budget.workers.find((w) => w.name === 'twin')).toEqual({
      name: 'twin',
      match: 'twin-scene-[^/]*\\.js$',
      maxGzipBytes: 262144,
    });
  });

  it('index.html nạp sẵn chunk twin hoặc worker thì bị bắt; chunk chính thì không', () => {
    const html = [
      '<script type="module" crossorigin src="/assets/index-a1.js"></script>',
      '<link rel="modulepreload" crossorigin href="/assets/twin-scene-b2.js">',
      '<link rel="modulepreload" href="/assets/control.worker-c3.js">',
    ].join('\n');
    expect(lazyRefsInHtml(html, budget)).toEqual([
      { group: 'twin', ref: '/assets/twin-scene-b2.js' },
      { group: 'control.worker', ref: '/assets/control.worker-c3.js' },
    ]);
  });
});
