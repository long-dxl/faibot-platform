// SPDX-License-Identifier: Apache-2.0
// WP-304a: stats như compute_stats.py v0.6.1. Số đối chiếu lấy từ LeRobot 0.6.1 (NumPy 2.2.6) trên Mac;
// đối chiếu đầy đủ trên dataset tổng hợp nằm ở tools/compat/tests/test_stats.py (T3.3).
import { describe, expect, it } from 'vitest';
import {
  aggregateStats,
  autoDownsample,
  computeEpisodeStats,
  computeVectorStats,
  parseStatsJson,
  pyFloatRepr,
  sampleIndices,
  statsJson,
} from '../src/dataset-v3/stats.ts';

const data = (s: { data: readonly number[] } | undefined): readonly number[] => s?.data ?? [];

describe('sampleIndices', () => {
  it('khớp sample_indices', () => {
    expect(sampleIndices(1)).toEqual([0]);
    expect(sampleIndices(5)).toEqual([0, 1, 2, 3, 4]);
    expect(sampleIndices(100)).toHaveLength(100);
    const s101 = sampleIndices(101);
    expect(s101).toHaveLength(100);
    expect(s101.slice(48, 52)).toEqual([48, 49, 51, 52]);
    const s625 = sampleIndices(625);
    expect(s625).toHaveLength(125);
    expect(s625.slice(14, 18)).toEqual([70, 75, 81, 86]);
    const s1000 = sampleIndices(1000);
    expect(s1000).toHaveLength(177);
    expect(s1000.slice(0, 6)).toEqual([0, 6, 11, 17, 23, 28]);
    expect(sampleIndices(1296)).toHaveLength(216);
    expect(sampleIndices(2401)).toHaveLength(343);
  });
});

describe('computeVectorStats', () => {
  it('khớp get_feature_stats trên float32 6x2', () => {
    const v = Float32Array.from({ length: 12 }, (_, i) => i * 1.5 - 3.25);
    const s = computeVectorStats({ kind: 'vector', dtype: 'float32', rows: 6, dim: 2, data: v });
    expect(Object.keys(s)).toEqual([
      'min',
      'max',
      'mean',
      'std',
      'count',
      'q01',
      'q10',
      'q50',
      'q90',
      'q99',
    ]);
    expect(data(s['min'])).toEqual([-3.25, -1.75]);
    expect(data(s['max'])).toEqual([11.75, 13.25]);
    expect(data(s['mean'])).toEqual([4.25, 5.75]);
    expect(data(s['std'])).toEqual([5.123475551605225, 5.123475551605225]);
    expect(data(s['count'])).toEqual([6]);
    expect(data(s['q01'])).toEqual([-3.25, -1.75]);
    expect(data(s['q10'])).toEqual([-3.25, -1.75]);
    expect(data(s['q50'])).toEqual([2.753000259399414, 4.253000259399414]);
    expect(data(s['q90'])).toEqual([11.748199844360352, 13.248199844360352]);
    expect(data(s['q99'])).toEqual([11.749819984436035, 13.249819984436035]);
  });

  it('một hàng: std 0, phân vị bằng mean', () => {
    const s = computeVectorStats({
      kind: 'vector',
      dtype: 'float32',
      rows: 1,
      dim: 2,
      data: [1, 2],
    });
    expect(data(s['std'])).toEqual([0, 0]);
    expect(data(s['q50'])).toEqual([1, 2]);
    expect(data(s['count'])).toEqual([1]);
  });

  it('cột hằng không ra NaN', () => {
    const s = computeVectorStats({
      kind: 'vector',
      dtype: 'float32',
      rows: 50,
      dim: 1,
      data: new Array(50).fill(7),
    });
    expect(data(s['std'])).toEqual([0]);
    for (const q of ['q01', 'q50', 'q99']) expect(data(s[q])[0]).toBeCloseTo(7, 6);
  });
});

describe('ảnh', () => {
  it('autoDownsample như img[:, ::f, ::f]', () => {
    const img = { width: 640, height: 480, channels: 3, data: new Uint8Array(640 * 480 * 3) };
    const d = autoDownsample(img);
    expect([d.width, d.height]).toEqual([160, 120]);
    const small = { width: 96, height: 96, channels: 3, data: new Uint8Array(96 * 96 * 3) };
    expect(autoDownsample(small)).toBe(small);
  });

  it('shape [3,1,1], chia 255, count là số khung', () => {
    const frames = [0, 1, 2].map((k) => ({
      width: 4,
      height: 2,
      channels: 3,
      data: Uint8Array.from({ length: 24 }, (_, i) => (i * 7 + k * 31) % 256),
    }));
    const s = computeEpisodeStats({ 'observation.images.top': { kind: 'image', frames } });
    const st = s['observation.images.top'];
    expect(st?.['mean']?.shape).toEqual([3, 1, 1]);
    expect(data(st?.['count'])).toEqual([3]);
    for (const v of data(st?.['max'])) expect(v).toBeLessThanOrEqual(1);
  });
});

describe('aggregateStats và stats.json', () => {
  it('gộp hai episode như gộp dữ liệu', () => {
    const a = Float32Array.from({ length: 40 }, (_, i) => Math.sin(i));
    const b = Float32Array.from({ length: 60 }, (_, i) => Math.cos(i) * 2);
    const all = new Float32Array([...a, ...b]);
    const sa = computeEpisodeStats({
      x: { kind: 'vector', dtype: 'float32', rows: 20, dim: 2, data: a },
    });
    const sb = computeEpisodeStats({
      x: { kind: 'vector', dtype: 'float32', rows: 30, dim: 2, data: b },
    });
    const sall = computeVectorStats({
      kind: 'vector',
      dtype: 'float32',
      rows: 50,
      dim: 2,
      data: all,
    });
    const agg = aggregateStats([sa, sb])['x'];
    expect(data(agg?.['count'])).toEqual([50]);
    expect(data(agg?.['min'])).toEqual(data(sall['min']));
    data(agg?.['mean']).forEach((m, j) => expect(m).toBeCloseTo(data(sall['mean'])[j] ?? 0, 5));
    data(agg?.['std']).forEach((m, j) => expect(m).toBeCloseTo(data(sall['std'])[j] ?? 0, 5));
  });

  it('repr float của Python', () => {
    const cases: [number, string][] = [
      [1e-5, '1e-05'],
      [0.0001, '0.0001'],
      [123, '123.0'],
      [1e16, '1e+16'],
      [1.5e16, '1.5e+16'],
      [0.1, '0.1'],
      [-2.5e-7, '-2.5e-07'],
      [1234567890123456, '1234567890123456.0'],
      [3.0000001192092896, '3.0000001192092896'],
      [0, '0.0'],
    ];
    for (const [x, s] of cases) expect(pyFloatRepr(x)).toBe(s);
  });

  it('stats.json indent 4, count nguyên, đọc lại được', () => {
    const s = computeEpisodeStats({
      a: { kind: 'vector', dtype: 'float32', rows: 3, dim: 1, data: [1, 2, 4] },
    });
    const text = statsJson(s);
    expect(text.startsWith('{\n    "a": {\n        "min": [\n            1.0\n        ],')).toBe(
      true,
    );
    expect(text).toContain('"count": [\n            3\n        ]');
    const back = parseStatsJson(text);
    expect(data(back['a']?.['mean'])).toEqual(data(s['a']?.['mean']));
    expect(back['a']?.['mean']?.dtype).toBe('float64');
  });
});

describe('EC.F.4 (hồi quy): stats.json có khoá "__proto__"', () => {
  for (const [what, text] of [
    ['tên feature', '{"__proto__": {"count": [3]}, "action": {"count": [3]}}'],
    ['tên thống kê', '{"action": {"__proto__": [1], "count": [3]}}'],
  ] as const) {
    it(`parseStatsJson từ chối ${what} "__proto__" rõ ràng, không làm mất khoá trong im lặng`, () => {
      const before = Reflect.ownKeys(Object.prototype).length;
      expect(() => parseStatsJson(text)).toThrow(/__proto__/);
      expect(Reflect.ownKeys(Object.prototype).length).toBe(before);
    });
  }
});
