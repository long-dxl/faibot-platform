// SPDX-License-Identifier: Apache-2.0
// WP-503: đóng gói `policy.worker` bằng Vite (cấu hình worker như Studio) rồi kiểm theo ngân sách thật
// (tooling/bundle-budget.json): đúng một file `ort-wasm*.wasm` và nằm trong trần; JS của worker trong trần
// `policy.worker`; trang không nạp ORT, chỉ worker nạp lười. Studio chưa nhập worker này, nên
// đây là phép kiểm đo rời; khi Studio nhập thì `tooling/bundle-budget.mjs` kiểm trên `apps/studio/dist`.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';

// Bộ đo ngân sách của tooling (JS có JSDoc), dùng chung thay vì chép lại; nạp động với kiểu khai ở đây.
interface Asset {
  file: string;
  gzip: number;
  brotli: number;
}
interface Group {
  name: string;
  files: Asset[];
  gzip: number;
  brotli: number;
  limit: number;
  over: boolean;
}
interface BudgetModule {
  measure(this: void, dir: string): Asset[];
  evaluate(this: void, assets: Asset[], budget: unknown): Group[];
}
const budgetModuleUrl = new URL('../../../tooling/bundle-budget.mjs', import.meta.url).href;

const fixture = fileURLToPath(new URL('./dist-fixture/', import.meta.url));
const budgetPath = fileURLToPath(new URL('../../../tooling/bundle-budget.json', import.meta.url));
const out = mkdtempSync(join(tmpdir(), 'policy-dist-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

describe('dist của policy.worker', () => {
  it('một file ort-wasm, worker và wasm trong ngân sách, ORT không vào phần tải ban đầu', async () => {
    await build({
      root: fixture,
      logLevel: 'silent',
      configFile: false,
      build: {
        outDir: out,
        emptyOutDir: true,
        target: 'es2023',
        assetsInlineLimit: 0,
        lib: false,
        rolldownOptions: { input: join(fixture, 'main.ts') },
      },
      worker: { format: 'es' },
    });
    const { measure, evaluate } = (await import(budgetModuleUrl)) as BudgetModule;
    const assets = measure(out);
    const files = assets.map((a) => a.file);
    const wasm = files.filter((f) => f.endsWith('.wasm'));
    expect(wasm).toHaveLength(1);
    expect(wasm[0]).toMatch(/ort-wasm[^/]*\.wasm$/);

    const budget: unknown = JSON.parse(readFileSync(budgetPath, 'utf8'));
    const groups = evaluate(assets, budget);
    const g = (name: string): Group | undefined => groups.find((x) => x.name === name);
    const report = groups
      .filter((x) => x.files.length > 0)
      .map((x) => ({ ...x, files: x.files.map((f) => f.file) }));
    console.log('policy.worker dist', JSON.stringify(report));
    expect(g('ort-wasm')?.files).toHaveLength(1);
    expect(g('ort-wasm')?.over).toBe(false);
    expect(g('policy.worker')?.files.length).toBeGreaterThan(0);
    expect(g('policy.worker')?.over).toBe(false);
    // JS của ORT là chunk riêng do worker nạp lười (`import()`), ~39 KB gzip. Ngân sách hiện chưa có nhóm
    // khớp tên chunk này nên `evaluate` xếp nó vào `initial` dù trang không tải (chờ nhóm `ort-js`). Ở đây kiểm
    // thực chất: trang (main) không chứa ORT và không trỏ tới chunk ORT; chỉ worker trỏ tới.
    const ortJs = files.filter((f) => /ort[^/]*\.js$/.test(f));
    expect(ortJs).toHaveLength(1);
    const ortName = (ortJs[0] as string).split('/').pop() as string;
    const mainJs = files.filter((f) => /\/main-[^/]*\.js$/.test(f));
    expect(mainJs).toHaveLength(1);
    const main = readFileSync(join(out, mainJs[0] as string), 'utf8');
    expect(main).not.toMatch(/InferenceSession/);
    expect(main).not.toContain(ortName);
    const workerJs = g('policy.worker')?.files ?? [];
    expect(workerJs.some((f) => readFileSync(join(out, f.file), 'utf8').includes(ortName))).toBe(
      true,
    );
    // Dựng bằng Vite mất vài giây khi máy rảnh, có thể quá 2 phút khi chạy cùng cả bộ test trên máy 4 nhân.
  }, 300_000);
});
