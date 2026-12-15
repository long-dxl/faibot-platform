// SPDX-License-Identifier: Apache-2.0
// T0.5 (luật lint của contracts) và T0.6 (luật chặn import ngược).
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import { faiboticConfigs } from '../eslint/configs.js';
import { globToRegExp, importAllowed } from '../eslint/plugin.js';

const root = join(import.meta.dirname, '..', '..');

/** ESLint chỉ với các luật riêng của repo, không cần thông tin kiểu. */
const eslint = new ESLint({
  cwd: root,
  overrideConfigFile: true,
  overrideConfig: [{ languageOptions: { parser: tseslint.parser } }, ...faiboticConfigs(root)],
});

async function ruleIds(code: string, file: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: join(root, file) });
  return (result?.messages ?? []).map((m) => m.ruleId ?? `fatal: ${m.message}`);
}

describe('lint.boundaries', () => {
  it('studio import feetech bị từ chối', async () => {
    expect(await ruleIds("import '@faibotic/feetech';\n", 'apps/studio/src/x.ts')).toEqual([
      'faibotic/boundaries',
    ]);
  });

  it('import ngược chiều (transport → feetech, contracts → hal) bị từ chối', async () => {
    expect(
      await ruleIds("export * from '@faibotic/feetech';\n", 'packages/transport/src/x.ts'),
    ).toEqual(['faibotic/boundaries']);
    expect(
      await ruleIds("import type { X } from '@faibotic/hal';\n", 'packages/contracts/src/x.ts'),
    ).toContain('faibotic/boundaries');
  });

  it('chiều đúng được phép (feetech → transport, mọi gói → contracts)', async () => {
    expect(await ruleIds("import '@faibotic/transport';\n", 'packages/feetech/src/x.ts')).toEqual(
      [],
    );
    expect(await ruleIds("import '@faibotic/contracts';\n", 'packages/sim/src/x.ts')).toEqual([]);
  });

  it('import tương đối sang gói khác và import đường dẫn con bị từ chối', async () => {
    expect(
      await ruleIds("import '../../transport/src/index.ts';\n", 'packages/feetech/src/x.ts'),
    ).toEqual(['faibotic/boundaries']);
    expect(
      await ruleIds("import '@faibotic/contracts/src/infra/rpc.ts';\n", 'packages/hal/src/x.ts'),
    ).toEqual(['faibotic/boundaries']);
  });

  it('<gói>/testing chỉ trong file test, thư mục testing/ hoặc e2e/', async () => {
    const imp = "import { FakeHub } from '@faibotic/hub/testing';\n";
    expect(await ruleIds(imp, 'packages/train/src/service.test.ts')).toEqual([]);
    expect(await ruleIds(imp, 'packages/train/src/testing/fake-jobs.ts')).toEqual([]);
    expect(await ruleIds(imp, 'packages/train/src/service.ts')).toEqual(['faibotic/boundaries']);
    expect(
      await ruleIds(
        "import '@faibotic/hub/testing/fake-hub.ts';\n",
        'packages/train/src/a.test.ts',
      ),
    ).toEqual(['faibotic/boundaries']);
  });

  it('lerobot-compat chỉ mở hai điểm vào phụ dataset-v3 và recorder', async () => {
    const at = 'apps/studio/src/recorder/recorder.worker.ts';
    for (const sub of ['dataset-v3', 'recorder']) {
      expect(await ruleIds(`import '@faibotic/lerobot-compat/${sub}';\n`, at)).toEqual([]);
    }
    expect(
      await ruleIds("import '@faibotic/lerobot-compat/src/recorder/recorder.ts';\n", at),
    ).toEqual(['faibotic/boundaries']);
    expect(await ruleIds("import '@faibotic/contracts/recorder';\n", at)).toEqual([
      'faibotic/boundaries',
    ]);
  });

  it('runtime → transport được phép', async () => {
    expect(
      await ruleIds("import '@faibotic/transport';\n", 'packages/runtime/src/loop.ts'),
    ).toEqual([]);
  });

  it('runtime → sim chỉ trong src/worker/** và *.test.ts', async () => {
    const imp = "import '@faibotic/sim';\n";
    expect(await ruleIds(imp, 'packages/runtime/src/worker/entry.ts')).toEqual([]);
    expect(await ruleIds(imp, 'packages/runtime/src/worker/deep/wire.ts')).toEqual([]);
    expect(await ruleIds(imp, 'packages/runtime/src/loop.test.ts')).toEqual([]);
    expect(await ruleIds(imp, 'packages/runtime/test/loop.test.ts')).toEqual([]);
    expect(await ruleIds(imp, 'packages/runtime/src/loop.ts')).toEqual(['faibotic/boundaries']);
    expect(await ruleIds(imp, 'packages/runtime/src/safety/clamp.ts')).toEqual([
      'faibotic/boundaries',
    ]);
    expect(await ruleIds(imp, 'packages/runtime/src/workerish.ts')).toEqual([
      'faibotic/boundaries',
    ]);
  });

  it('runtime → lerobot-compat chỉ trong src/worker/**', async () => {
    const imp = "import { v0_6_1 } from '@faibotic/lerobot-compat';\n";
    expect(await ruleIds(imp, 'packages/runtime/src/worker/entry.ts')).toEqual([]);
    expect(await ruleIds(imp, 'packages/runtime/src/worker/calib/io.ts')).toEqual([]);
    expect(await ruleIds(imp, 'packages/runtime/src/worker/entry.test.ts')).toEqual([]);
    for (const file of [
      'packages/runtime/src/loop.ts',
      'packages/runtime/src/session/calibrate.ts',
      'packages/runtime/src/workerish.ts',
      'packages/runtime/src/loop.test.ts',
      'packages/runtime/test/worker.test.ts',
    ]) {
      expect(await ruleIds(imp, file)).toEqual(['faibotic/boundaries']);
    }
  });

  it('feetech → sim chỉ trong *.test.ts', async () => {
    const imp = "import { VirtualStsBus } from '@faibotic/sim';\n";
    expect(await ruleIds(imp, 'packages/feetech/src/bus.test.ts')).toEqual([]);
    expect(await ruleIds(imp, 'packages/feetech/src/bus.ts')).toEqual(['faibotic/boundaries']);
  });

  it('hal → sim và hal → transport chỉ trong *.test.ts', async () => {
    for (const imp of [
      "import { VirtualStsBus } from '@faibotic/sim';\n",
      "import { createTransport } from '@faibotic/transport';\n",
    ]) {
      expect(await ruleIds(imp, 'packages/hal/test/so101.test.ts')).toEqual([]);
      expect(await ruleIds(imp, 'packages/hal/src/plugins/so101/arm.test.ts')).toEqual([]);
      expect(await ruleIds(imp, 'packages/hal/src/plugins/so101/arm.ts')).toEqual([
        'faibotic/boundaries',
      ]);
      expect(await ruleIds(imp, 'packages/hal/test/helpers.ts')).toEqual(['faibotic/boundaries']);
    }
  });

  it('sim không import feetech; studio vẫn không import transport', async () => {
    expect(await ruleIds("import '@faibotic/feetech';\n", 'packages/sim/src/x.test.ts')).toEqual([
      'faibotic/boundaries',
    ]);
    expect(await ruleIds("import '@faibotic/transport';\n", 'apps/studio/src/x.ts')).toEqual([
      'faibotic/boundaries',
    ]);
  });

  it('runtime/worker: chỉ control.worker.ts của Studio được nhập; file khác và điểm vào chính bị chặn', async () => {
    const imp = "import { createControlRuntime } from '@faibotic/runtime/worker';\n";
    expect(await ruleIds(imp, 'apps/studio/src/runtime/control.worker.ts')).toEqual([]);
    expect(await ruleIds(imp, 'apps/studio/src/runtime/session.ts')).toEqual([
      'faibotic/boundaries',
    ]);
    expect(await ruleIds(imp, 'apps/studio/src/runtime/fake/control.worker.ts')).toEqual([
      'faibotic/boundaries',
    ]);
    expect(await ruleIds("import '@faibotic/runtime';\n", 'apps/studio/src/x.ts')).toEqual([
      'faibotic/boundaries',
    ]);
  });

  it('cổng policy: main chỉ nhập hub-model và policy.worker?worker, không nhập điểm vào chính (ORT)', async () => {
    const at = 'apps/studio/src/screens/RunScreen.tsx';
    expect(
      await ruleIds("import { downloadModelToCache } from '@faibotic/policy/hub-model';\n", at),
    ).toEqual([]);
    expect(
      await ruleIds("import PolicyWorker from '@faibotic/policy/policy.worker?worker';\n", at),
    ).toEqual([]);
    // Nhập tĩnh file worker (không qua ?worker) kéo ORT vào main.
    expect(await ruleIds("import '@faibotic/policy/policy.worker';\n", at)).toEqual([
      'faibotic/boundaries',
    ]);
    expect(await ruleIds("import { OnnxPolicyRuntime } from '@faibotic/policy';\n", at)).toEqual([
      'faibotic/boundaries',
    ]);
    expect(await ruleIds("import '@faibotic/policy/link';\n", at)).toEqual(['faibotic/boundaries']);
    expect(await ruleIds("void import('@faibotic/policy');\n", at)).toEqual([
      'faibotic/boundaries',
    ]);
  });

  it('cổng policy: control.worker chỉ nhập link, không hub-model hay ORT', async () => {
    for (const at of [
      'apps/studio/src/runtime/control.worker.ts',
      'apps/studio/src/runtime/fake/control.worker.ts',
      'apps/studio/src/runtime/control-host.ts',
    ]) {
      expect(
        await ruleIds("import { PolicyLinkRuntime } from '@faibotic/policy/link';\n", at),
      ).toEqual([]);
      expect(await ruleIds("import '@faibotic/policy/hub-model';\n", at)).toEqual([
        'faibotic/boundaries',
      ]);
      expect(await ruleIds("import '@faibotic/policy';\n", at)).toEqual(['faibotic/boundaries']);
    }
  });

  it('cổng policy: runtime chỉ nhập link trong src/worker/**; test dùng được policy giả', async () => {
    const link = "import '@faibotic/policy/link';\n";
    expect(await ruleIds(link, 'packages/runtime/src/worker/policy.ts')).toEqual([]);
    expect(await ruleIds(link, 'packages/runtime/src/loop.ts')).toEqual(['faibotic/boundaries']);
    expect(
      await ruleIds("import '@faibotic/policy';\n", 'packages/runtime/src/worker/x.ts'),
    ).toEqual(['faibotic/boundaries']);
    const fake = "import { FakePolicyRuntime } from '@faibotic/policy';\n";
    expect(await ruleIds(fake, 'packages/runtime/src/rollout.test.ts')).toEqual([]);
    expect(await ruleIds(fake, 'apps/studio/src/runtime/rollout.test.ts')).toEqual([]);
    expect(await ruleIds(fake, 'apps/studio/e2e/run.spec.ts')).toEqual([]);
  });

  it('điểm vào lạ của policy vẫn bị chặn như đường dẫn con', async () => {
    expect(
      await ruleIds(
        "import '@faibotic/policy/onnx/ort-web';\n",
        'packages/runtime/src/worker/x.ts',
      ),
    ).toContain('faibotic/boundaries');
  });

  it('dynamic import cũng bị kiểm', async () => {
    expect(await ruleIds("void import('@faibotic/transport');\n", 'apps/studio/src/x.ts')).toEqual([
      'faibotic/boundaries',
    ]);
  });
});

describe('lint.contracts', () => {
  const file = 'packages/contracts/src/infra/x.ts';

  it('file chỉ có kiểu và hằng có chú thích thì sạch', async () => {
    const code = [
      '/** Hằng. */',
      'export const A = 1;',
      '/** Kiểu. */',
      "export type B = 'x' | 'y';",
      '/** Interface. */',
      'export interface C { f(): void }',
      '/** Bảng hằng. */',
      "export const D = { a: 1, b: 'c' } as const;",
      '',
    ].join('\n');
    expect(await ruleIds(code, file)).toEqual([]);
  });

  it.each([
    ['hàm có thân', '/** f */\nexport function f() { return 1; }\n'],
    ['arrow function', '/** f */\nexport const f = () => 1;\n'],
    ['lớp', '/** C */\nexport class C {}\n'],
    ['let', '/** a */\nexport let a = 1;\n'],
    ['enum', '/** E */\nexport enum E { A }\n'],
    ['gọi hàm', '/** a */\nexport const a = Object.freeze({});\n'],
    ['câu lệnh', "console.log('x');\n"],
  ])('%s bị từ chối', async (_name, code) => {
    expect(await ruleIds(code, file)).toContain('no-restricted-syntax');
  });

  it('export thiếu chú thích bị từ chối', async () => {
    expect(await ruleIds('export type T = number;\n', file)).toEqual([
      'faibotic/require-doc-comment',
    ]);
  });

  it('file test trong contracts không bị luật "chỉ kiểu và hằng"', async () => {
    expect(
      await ruleIds('class Fake {}\nvoid Fake;\n', 'packages/contracts/src/x.test.ts'),
    ).toEqual([]);
  });
});

describe('lint.full-config', () => {
  it('cấu hình thật (có luật dùng kiểu) từ chối import sai chiều cài thử', async () => {
    const probe = join(root, 'apps/studio/src/__boundary_probe__.ts');
    writeFileSync(
      probe,
      "// SPDX-License-Identifier: Apache-2.0\nexport * from '@faibotic/feetech';\n",
    );
    try {
      const full = new ESLint({ cwd: root });
      const [result] = await full.lintFiles([probe]);
      const ids = (result?.messages ?? []).map((m) => m.ruleId);
      expect(ids).toContain('faibotic/boundaries');
    } finally {
      rmSync(probe, { force: true });
    }
  }, 60_000);
});

describe('lint.allow-entry', () => {
  it('only, except và subpaths kết hợp; nhiều mục cùng đích chỉ cần một mục khớp', () => {
    const entries = [
      { to: 'p', only: ['src/**'], except: ['src/w.ts'], subpaths: ['a', 'b?worker'] },
      { to: 'p', only: ['src/w.ts'], subpaths: ['c'] },
    ];
    expect(importAllowed(entries, 'x', 'p', 'src/m.ts', 'a')).toBe(true);
    expect(importAllowed(entries, 'x', 'p', 'src/m.ts', 'a?url')).toBe(true);
    expect(importAllowed(entries, 'x', 'p', 'src/m.ts', 'b')).toBe(false);
    expect(importAllowed(entries, 'x', 'p', 'src/m.ts', 'b?worker')).toBe(true);
    expect(importAllowed(entries, 'x', 'p', 'src/m.ts', '.')).toBe(false);
    expect(importAllowed(entries, 'x', 'p', 'src/w.ts', 'a')).toBe(false);
    expect(importAllowed(entries, 'x', 'p', 'src/w.ts', 'c')).toBe(true);
    // Import tương đối không biết điểm vào: mục có subpaths không khớp.
    expect(importAllowed(entries, 'x', 'p', 'src/m.ts', null)).toBe(false);
    expect(importAllowed([{ to: 'p', only: ['src/**'] }], 'x', 'p', 'src/m.ts', null)).toBe(true);
  });
});

describe('lint.glob', () => {
  it('glob đổi đúng sang RegExp', () => {
    expect(globToRegExp('src/worker/**').test('src/worker/a/b.ts')).toBe(true);
    expect(globToRegExp('src/worker/**').test('src/workerx.ts')).toBe(false);
    expect(globToRegExp('**/*.test.ts').test('a.test.ts')).toBe(true);
    expect(globToRegExp('**/*.test.ts').test('src/a/b.test.ts')).toBe(true);
    expect(globToRegExp('**/*.test.ts').test('src/a.test.tsx')).toBe(false);
    expect(globToRegExp('src/?.ts').test('src/a.ts')).toBe(true);
  });
});
