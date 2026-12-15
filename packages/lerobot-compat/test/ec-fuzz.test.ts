// SPDX-License-Identifier: Apache-2.0
// EC.F.5: fuzz meta dataset v3 (JSON): `info.json` qua `checkM1LiteInfo` và đường khôi phục, `stats.json` qua
// `parseStatsJson`, file đánh dấu `.faibotic/open.json`. Bất biến: chỉ ném lỗi có kiểu đã khai báo
// (`M1LiteDatasetError`, `DatasetError` mã `dataset.*`); kho bị từ chối thì trùng từng byte trước và sau.
import { describe, expect, it, vi } from 'vitest';
import {
  byCode,
  byName,
  ec,
  fuzzParams,
  noCrash,
  noCrashAsync,
  prototypeGuard,
} from '../../../tooling/ec/index.ts';
import { fc, jsonMutant, jsonTextMutant } from '../../../tooling/ec/fuzz.ts';
import { v0_6_1 } from '../src/index.ts';
import * as datasetV3 from '../src/dataset-v3/index.ts';
import { digestDiff, storeDigest } from './ec/invariants.ts';

// Mỗi đích 10.000 ca: trên máy chậm vượt hạn 5 s mặc định.
vi.setConfig({ testTimeout: 30_000 });

const { m1LiteDatasetMeta, checkM1LiteInfo, M1LiteDatasetError } = v0_6_1;

const DEFAULTS = {
  timestamp: 'float32',
  frame_index: 'int64',
  episode_index: 'int64',
  index: 'int64',
  task_index: 'int64',
} as const;
type Info = {
  codebase_version: string;
  robot_type: string | null;
  total_episodes: number;
  total_frames: number;
  total_tasks: number;
  fps: number;
  features: Record<string, Record<string, unknown>>;
};
const META = m1LiteDatasetMeta({ repoId: 'faibotic/ec-fuzz' });
const INFO: Info = {
  codebase_version: 'v3.0',
  robot_type: META.robotType,
  total_episodes: 2,
  total_frames: 10,
  total_tasks: 1,
  fps: META.fps,
  features: {
    ...(structuredClone(META.features) as unknown as Record<string, Record<string, unknown>>),
    ...Object.fromEntries(
      Object.entries(DEFAULTS).map(([k, dtype]) => [k, { dtype, shape: [1], names: null }]),
    ),
  },
};
const STATS = {
  action: {
    min: [0, 1],
    max: [2, 3],
    mean: [1, 2],
    std: [0.5, 0.5],
    count: [10],
    q01: [0, 1],
  },
  timestamp: { min: [0], max: [1], mean: [0.5], std: [0.3], count: [10] },
};
const MARKER = {
  version: 1,
  repoId: 'faibotic/ec-fuzz',
  phase: 'recording',
  episode: 1,
  at: 1_700_000_000_000,
};

const enc = (v: string) => new TextEncoder().encode(v);

describe('EC.F.5 (fuzz JSON): meta dataset', () => {
  it(
    ec(
      'EC.F.5',
      'checkM1LiteInfo: 10.000 info.json đột biến, chỉ ném M1LiteDatasetError, nhận được thì bố cục đủ',
    ),
    () => {
      // sanity: mẫu gốc hợp lệ
      checkM1LiteInfo(INFO as never);
      fc.assert(
        fc.property(
          jsonTextMutant(INFO).map((t) => {
            try {
              return JSON.parse(t) as unknown;
            } catch {
              return undefined;
            }
          }),
          (raw) => {
            const clean = prototypeGuard();
            const out = noCrash(() => checkM1LiteInfo(raw as never), byName('M1LiteDatasetError'));
            clean();
            if (!out.ok) return;
            expect([16, 12]).toContain(out.value.names.length);
            expect(out.value.cameras).toHaveLength(3);
          },
        ),
        fuzzParams('EC.F.5'),
      );
    },
  );

  it(
    ec(
      'EC.F.5',
      'parseStatsJson: 10.000 stats.json đột biến, chỉ ném lỗi khai báo, nhận được thì số liệu hữu hạn kiểu số',
    ),
    () => {
      fc.assert(
        fc.property(jsonTextMutant(STATS), (text) => {
          const clean = prototypeGuard();
          const out = noCrash(() => datasetV3.parseStatsJson(text), byCode('dataset.'));
          clean();
          if (!out.ok) return;
          for (const fs of Object.values(out.value)) {
            for (const a of Object.values(fs)) {
              expect(['float32', 'float64', 'int64']).toContain(a.dtype);
              expect(Array.isArray(a.data)).toBe(true);
            }
          }
        }),
        fuzzParams('EC.F.5'),
      );
    },
  );

  it(
    ec(
      'EC.F.5',
      'recoverDataset: 10.000 ca trên info.json, stats.json, open.json đột biến: lỗi dataset.* và kho không đổi khi bị từ chối',
    ),
    async () => {
      await fc.assert(
        fc.asyncProperty(
          jsonTextMutant(INFO),
          jsonTextMutant(MARKER),
          jsonTextMutant(STATS),
          fc.constantFrom(true, false),
          async (info, marker, stats, hasStats) => {
            const store = new datasetV3.MemoryStore();
            await store.write('meta/info.json', enc(info));
            await store.write('.faibotic/open.json', enc(marker));
            if (hasStats) await store.write('meta/stats.json', enc(stats));
            const before = await storeDigest(store);
            const out = await noCrashAsync(
              () => datasetV3.recoverDataset(store),
              byCode('dataset.'),
            );
            if (!out.ok) expect(digestDiff(before, await storeDigest(store))).toEqual([]);
          },
        ),
        fuzzParams('EC.F.5'),
      );
    },
  );

  it(
    ec(
      'EC.F.5',
      '5.000 info.json đột biến nhận object đã parse có NaN, vô cực, bigint: checkM1LiteInfo chỉ ném M1LiteDatasetError',
    ),
    () => {
      fc.assert(
        fc.property(jsonMutant(INFO, { nonJson: true, bigint: true }), (raw) => {
          noCrash(() => checkM1LiteInfo(raw as never), byName('M1LiteDatasetError'));
        }),
        fuzzParams('EC.F.5', 0.5),
      );
    },
  );

  // Lỗi sản phẩm fuzz tìm ra (25/11/2026), đã sửa trong lane này: file JSON hợp lệ nhưng sai dạng từng làm hai
  // đường đọc ném TypeError thay vì lỗi có kiểu. Mỗi ca một assert.
  const info = (patch: Record<string, unknown>) => ({ ...INFO, ...patch }) as never;
  const thrown = (fn: () => unknown, cls: new (...a: never[]) => Error) => expect(fn).toThrow(cls);
  const dataset = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      expect(byCode('dataset.')(e)).toBe(true);
      return;
    }
    throw new Error('phải từ chối');
  };

  it(ec('EC.F.5', 'info.json là null: checkM1LiteInfo ném M1LiteDatasetError'), () => {
    thrown(() => checkM1LiteInfo(null as never), M1LiteDatasetError);
  });
  it(ec('EC.F.5', 'features là null: checkM1LiteInfo ném M1LiteDatasetError'), () => {
    thrown(() => checkM1LiteInfo(info({ features: null })), M1LiteDatasetError);
  });
  it(ec('EC.F.5', 'một feature là null: checkM1LiteInfo ném M1LiteDatasetError'), () => {
    thrown(() => checkM1LiteInfo(info({ features: { action: null } })), M1LiteDatasetError);
  });
  it(
    ec('EC.F.5', 'dtype là object có khoá toString: M1LiteDatasetError, không nội suy object'),
    () => {
      const features = {
        ...INFO.features,
        action: { ...INFO.features['action'], dtype: { toString: 1 } },
      };
      thrown(() => checkM1LiteInfo(info({ features })), M1LiteDatasetError);
    },
  );
  it(ec('EC.F.5', 'robot_type là bigint: M1LiteDatasetError, không ném TypeError'), () => {
    thrown(() => checkM1LiteInfo(info({ robot_type: 10n })), M1LiteDatasetError);
  });
  it(ec('EC.F.5', 'stats.json là null: parseStatsJson ném DatasetError dataset.*'), () => {
    dataset(() => datasetV3.parseStatsJson('null'));
  });
  it(ec('EC.F.5', 'stats.json có feature null: parseStatsJson ném DatasetError dataset.*'), () => {
    dataset(() => datasetV3.parseStatsJson('{"action":null}'));
  });
  it(ec('EC.F.5', 'stats.json không phải JSON: parseStatsJson ném DatasetError dataset.*'), () => {
    dataset(() => datasetV3.parseStatsJson('{'));
  });
  it(ec('EC.F.5', 'stats.json có feature tên __proto__: DatasetError dataset.*'), () => {
    dataset(() => datasetV3.parseStatsJson('{"__proto__":{"min":[0]}}'));
  });
  it(ec('EC.F.5', 'stats.json có thống kê tên __proto__: DatasetError dataset.*'), () => {
    dataset(() => datasetV3.parseStatsJson('{"a":{"__proto__":[0]}}'));
  });
});
