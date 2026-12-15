// SPDX-License-Identifier: Apache-2.0
// Các lệnh và bước CI mà lane khác dựa vào: typecheck gồm tsconfig của bin, alias vbus:serve, job compat có bus.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tsconfigs } from '../typecheck.mjs';

const repoRoot = join(import.meta.dirname, '..', '..');
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempTree(files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'typecheck-'));
  dirs.push(dir);
  for (const f of files) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), '{}\n');
  }
  return dir;
}

describe('ci.typecheck', () => {
  it('kiểm tsconfig của gói, của bin/ trong gói và của tools/compat/<bộ>', () => {
    const root = tempTree([
      'packages/sim/tsconfig.json',
      'packages/sim/bin/tsconfig.json',
      'packages/feetech/tsconfig.json',
      'packages/hal/bin/vbus.ts',
      'apps/studio/tsconfig.json',
      'tools/compat/synth/tsconfig.json',
      'tools/compat/bus/run.sh',
    ]);
    expect(tsconfigs(root)).toEqual([
      'tsconfig.json',
      'tooling/tsconfig.json',
      'tools/train-job/tsconfig.json',
      'packages/feetech/tsconfig.json',
      'packages/sim/tsconfig.json',
      'packages/sim/bin/tsconfig.json',
      'apps/studio/tsconfig.json',
      'tools/compat/synth/tsconfig.json',
    ]);
  });
});

describe('ci.wiring', () => {
  it('gốc repo có alias vbus:serve gọi script của @faibotic/sim', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['vbus:serve']).toBe('pnpm --filter @faibotic/sim vbus:serve');
  });

  it('workflow compat chạy tools/compat/bus/run.sh bằng Python có LeRobot', () => {
    const wf = readFileSync(join(repoRoot, '.github/workflows/compat.yml'), 'utf8');
    expect(wf).toContain('sh tools/compat/bus/run.sh');
    expect(wf).toMatch(/- 'packages\/hal\/\*\*'/);
  });
});
