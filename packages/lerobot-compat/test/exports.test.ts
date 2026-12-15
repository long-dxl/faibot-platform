// SPDX-License-Identifier: Apache-2.0
// Đường xuất chính không kéo writer dataset (flechette, parquet-wasm): main và control.worker chỉ nhập `.`.
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as main from '@faibotic/lerobot-compat';

describe('đường xuất', () => {
  it('`.` chỉ có v0_6_1, không xuất datasetV3', () => {
    expect(Object.keys(main)).toStrictEqual(['v0_6_1']);
  });

  it('src/v0_6_1 và src/index.ts không import flechette, parquet-wasm, mediabunny, dataset-v3', () => {
    const files = [
      '../src/index.ts',
      ...['index', 'normalize', 'calibration', 'tables'].map((f) => `../src/v0_6_1/${f}.ts`),
    ];
    for (const f of files) {
      const text = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(text, f).not.toMatch(
        /from '(@uwdata\/flechette|parquet-wasm|mediabunny)|dataset-v3\//,
      );
    }
  });
});

describe('đường xuất dataset-v3', () => {
  it('xuất writer, video, stats và kho OPFS', async () => {
    const v3 = await import('../src/dataset-v3/index.ts');
    for (const name of [
      'createV3Writer',
      'webCodecsVideo',
      'videoPixFmt',
      'MemoryStore',
      'computeEpisodeStats',
      'aggregateStats',
      'statsJson',
      'parseStatsJson',
      'OpfsDatasetStore',
      'exportDatasetFiles',
      'datasetDirParts',
    ]) {
      expect(typeof (v3 as Record<string, unknown>)[name], name).toBe('function');
    }
    expect(v3.DEFAULT_QUANTILES).toStrictEqual([0.01, 0.1, 0.5, 0.9, 0.99]);
    expect(v3.DEFAULT_MIN_FREE_BYTES).toBe(500 * 1024 * 1024);
  });
});
