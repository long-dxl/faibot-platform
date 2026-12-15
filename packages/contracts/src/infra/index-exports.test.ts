// SPDX-License-Identifier: Apache-2.0
// index.ts xuất lại đủ mọi file hợp đồng: file mới trong src/<lane>/ mà quên xuất thì test đỏ.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const src = join(import.meta.dirname, '..');

function contractFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...contractFiles(p));
    else if (/\.ts$/.test(e.name) && !/\.test(-d)?\.ts$/.test(e.name)) {
      out.push(`./${relative(src, p).split(sep).join('/')}`);
    }
  }
  return out;
}

describe('contracts.index', () => {
  it('xuất lại mọi file hợp đồng, không xuất file không tồn tại', () => {
    const index = readFileSync(join(src, 'index.ts'), 'utf8');
    const exported = [...index.matchAll(/^export \* from '([^']+)';$/gm)].map((m) => m[1]).sort();
    const files = contractFiles(src)
      .filter((f) => f !== './index.ts')
      .sort();
    expect(exported).toEqual(files);
  });
});
