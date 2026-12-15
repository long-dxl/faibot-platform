// SPDX-License-Identifier: Apache-2.0
// TM.11: chunk cảnh M1 (`m1-scene-*.js`) và lưới `m1-*.glb` thuộc nhóm tải lười riêng của ngân sách tải, không rơi
// vào `initial` và không lẫn vào nhóm `twin` của SO-101; chỉ được nạp bằng import() động.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../../../../../', import.meta.url);
const budget = JSON.parse(readFileSync(new URL('tooling/bundle-budget.json', ROOT), 'utf8')) as {
  workers: { name: string; match: string; maxGzipBytes?: number; maxBrotliBytes?: number }[];
};

const groupOf = (file: string): string =>
  budget.workers.find((w) => new RegExp(w.match).test(file))?.name ?? 'initial';

describe('ngân sách tải của twin M1 (TM.11)', () => {
  it('m1-scene và m1.glb vào nhóm riêng; twin-scene vẫn ở nhóm twin', () => {
    expect(groupOf('assets/m1-scene-DBzQYpU3.js')).toBe('m1-scene');
    expect(groupOf('assets/m1-C4XQugPr.glb')).toBe('m1-glb');
    expect(groupOf('assets/twin-scene-DV6MddB_.js')).toBe('twin');
    expect(groupOf('assets/so101-DAvzKd1y.glb')).toBe('so101-glb');
  });

  it('trần: m1-scene ≤ 32 KB gzip, m1.glb ≤ 1.200.000 B brotli = trần của repo robot (đo 1.160.866 B ngày 25/11, robot v0.5)', () => {
    const w = (n: string) => budget.workers.find((x) => x.name === n);
    expect(w('m1-scene')?.maxGzipBytes).toBe(32 * 1024);
    expect(w('m1-glb')?.maxBrotliBytes).toBe(1_200_000);
  });

  it('m1-scene chỉ được nạp bằng import() động, không import tĩnh từ file nào của Platform', () => {
    const src = new URL('apps/studio/src/', ROOT).pathname;
    const offenders: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e) && !e.endsWith('.test.ts')) {
          const text = readFileSync(p, 'utf8');
          if (/^\s*import\s+(?!type\b)[^;]*['"][^'"]*m1-scene(\.ts)?['"]/m.test(text)) {
            offenders.push(relative(src, p));
          }
        }
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});
