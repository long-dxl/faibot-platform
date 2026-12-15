// SPDX-License-Identifier: Apache-2.0
// Chạy `tsc --noEmit` cho tsconfig gốc, tsconfig của tooling, và tsconfig riêng của từng gói nếu có
// (gồm `bin/tsconfig.json` cho script Node của gói, ví dụ `packages/sim/bin`), và script TS trong
// `tools/compat/<bộ>/` (ví dụ `tools/compat/synth`).
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Danh sách tsconfig cần kiểm, đường dẫn tính từ gốc repo, dấu `/`.
 * @param {string} root thư mục gốc repo
 * @returns {string[]}
 */
export function tsconfigs(root) {
  const configs = ['tsconfig.json', 'tooling/tsconfig.json', 'tools/train-job/tsconfig.json'];
  for (const group of ['packages', 'apps', 'tools/spikes', 'tools/compat']) {
    const dir = join(root, group);
    if (!existsSync(dir)) continue;
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    for (const name of entries) {
      for (const sub of ['tsconfig.json', 'bin/tsconfig.json']) {
        const rel = `${group}/${name}/${sub}`;
        if (existsSync(join(root, rel))) configs.push(rel);
      }
    }
  }
  return configs;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const tsc = join(root, 'node_modules', '.bin', 'tsc');
  let failed = 0;
  for (const config of tsconfigs(root)) {
    const started = performance.now();
    const result = spawnSync(tsc, ['--noEmit', '-p', config], { cwd: root, stdio: 'inherit' });
    const ms = Math.round(performance.now() - started);
    if (result.status === 0) {
      console.log(`typecheck ok  ${config} (${ms} ms)`);
    } else {
      console.error(`typecheck FAIL ${config}`);
      failed += 1;
    }
  }
  process.exit(failed === 0 ? 0 : 1);
}
