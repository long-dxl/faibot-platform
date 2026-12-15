// SPDX-License-Identifier: Apache-2.0
// EC.D.1 (file hỏng) và EC.D.2 (thiếu khung), EDGE-CASES mục 3.2. Mỗi ca hỏng một file của dataset đã chốt rồi mở
// bằng từng đường đọc của sản phẩm: ghi tiếp (`open` resume), khôi phục sau crash (`recoverDataset`), đọc lại
// (`readM1LiteDataset`). Ngưỡng: từ chối bằng mã `dataset.*` có tên file, không ghi dataset sai, không xoá hay ghi
// đè file nào (băm kho trước và sau trùng nhau), episode đã chốt không đổi.
// Mỗi ca có lý do dự kiến (`ok` hoặc một lý do lỗi, bảng `GAPS_*`): `ok` = từ chối đúng; `accepted` = sản phẩm nhận im lặng;
// `raw-error` = ném lỗi không có mã `dataset.*`; `no-name` = có mã nhưng không nêu đường dẫn file. Ca khác `ok` là lỗi sản
// phẩm, sửa ở lane toàn vẹn (không sửa ở đây): test khoá hành vi hiện tại, sửa xong thì xoá dòng ở bảng.
// Đường `upload` là bước Studio làm trước khi gửi (apps/studio/src/runtime/studio.ts `uploadDataset`): `verifyDataset` rồi
// mới liệt kê và đọc file; từ chối thì không có request nào (`sent` rỗng).
import * as parquetWasm from 'parquet-wasm';
import { describe, expect, it } from 'vitest';
import type { DatasetMeta, DatasetStore } from '@faibotic/contracts';
import { contractCode, ec } from '../../../tooling/ec/index.ts';
import { v0_6_1 } from '../src/index.ts';
import * as datasetV3 from '../src/dataset-v3/index.ts';
import { fakeVideo, digestDiff, snapshotCommitted, storeDigest } from './ec/invariants.ts';
import { committedDiff } from './ec/invariants.ts';
import { fakeMp4 } from './fake-mp4.ts';

const encodeParquet = datasetV3.parquetEncoder(parquetWasm);
const decodeParquet = datasetV3.parquetDecoder(parquetWasm);
const META: DatasetMeta = v0_6_1.m1LiteDatasetMeta({ repoId: 'lab/ec-d' });
const DIM = META.features['action']?.shape[0] ?? 0;

/** Ghi dataset theo `plan` (số khung mỗi episode). `finalize` false = như tab chết sau episode cuối (còn dấu). */
async function build(plan: readonly number[], finalize: boolean): Promise<datasetV3.MemoryStore> {
  const store = new datasetV3.MemoryStore();
  const w = datasetV3.createV3Writer({ store, encodeParquet, video: fakeVideo });
  await w.begin(META);
  const cams = Object.entries(META.features).filter(([, f]) => f.dtype === 'video');
  for (const [e, n] of plan.entries()) {
    for (let i = 0; i < n; i++) {
      const v = Float32Array.from({ length: DIM }, (_, j) => (e * 100 + i * 10 + j) % 90);
      const images = Object.fromEntries(
        cams.map(([key, f]) => {
          const [h = 0, wd = 0] = f.shape;
          const frame = { displayWidth: wd, displayHeight: h, seed: i, close() {} };
          return [
            key,
            {
              frame: frame as unknown as VideoFrame,
              camera: key.slice(19),
              tick: i,
              tCaptureMs: i * 33,
            },
          ];
        }),
      );
      w.addFrame({ values: { action: v, 'observation.state': v }, images, t: i * 33 });
    }
    await w.endEpisode(`bài ${e}`);
  }
  if (finalize) await w.finalize();
  return store;
}

type Surface = 'resume' | 'recover' | 'read' | 'upload';
const SURFACES: readonly Surface[] = ['resume', 'recover', 'read', 'upload'];

/** File mà đường `upload` đã gửi (giả lập request tới Hub). */
const sent: string[] = [];

/** Mở `store` bằng một đường đọc; ném lỗi của sản phẩm nếu từ chối, ngược lại trả về (đã chấp nhận). */
async function openWith(surface: Surface, store: DatasetStore): Promise<void> {
  if (surface === 'resume') {
    const w = datasetV3.createV3Writer({ store, encodeParquet, decodeParquet, video: fakeVideo });
    await w.open(META, { resume: true });
  } else if (surface === 'recover') {
    await datasetV3.recoverDataset(store, { decode: decodeParquet, encode: encodeParquet });
  } else if (surface === 'read') {
    await datasetV3.readM1LiteDataset(store, decodeParquet);
  } else {
    // Như Studio: kiểm toàn kho trước, rồi mới liệt kê, đọc và gửi từng file.
    await datasetV3.verifyDataset(store, decodeParquet);
    for (const p of await datasetV3.datasetFiles(store)) {
      if ((await store.read(p)) === null) throw new Error(`thiếu ${p}`);
      sent.push(p);
    }
  }
}

/** Kho gốc cho từng đường: `recover` cần kho còn dấu (tab chết), hai đường kia dùng kho đã chốt. */
const baseFor = (s: Surface, plan: readonly number[]): Promise<datasetV3.MemoryStore> =>
  build(plan, s !== 'recover');

type Reason = 'ok' | 'accepted' | 'raw-error' | 'no-name';

function clone(src: datasetV3.MemoryStore): datasetV3.MemoryStore {
  const out = new datasetV3.MemoryStore();
  for (const [p, d] of src.files) void out.write(p, d.slice());
  return out;
}

/**
 * Mở `store` hỏng rồi phân loại kết quả; kho gốc (`pristine`) phải mở được trước, để lỗi dựng kho không bị tính là ca đỏ.
 * Từ chối (mọi lý do khác `accepted`) thì băm kho trước và sau trùng nhau và episode đã chốt không đổi.
 */
async function classify(
  surface: Surface,
  pristine: datasetV3.MemoryStore,
  store: datasetV3.MemoryStore,
  paths: readonly string[],
): Promise<Reason> {
  await openWith(surface, clone(pristine)); // ném thì ca này hỏng vì kho gốc, không phải vì sản phẩm
  const digest = await storeDigest(store);
  let before: Awaited<ReturnType<typeof snapshotCommitted>> | null = null;
  try {
    before = await snapshotCommitted(store, decodeParquet);
  } catch {
    // kho hỏng tới mức không chụp được: bỏ so nội dung, vẫn so băm
  }
  let err: unknown = null;
  sent.length = 0;
  try {
    await openWith(surface, store);
  } catch (e) {
    err = e;
  }
  const code = contractCode(err);
  const text = `${(err as Error | null)?.message ?? ''} ${JSON.stringify((err as { detail?: unknown } | null)?.detail ?? {})}`;
  const reason: Reason =
    err === null
      ? 'accepted'
      : !(code ?? '').startsWith('dataset.')
        ? 'raw-error'
        : paths.some((p) => text.includes(p))
          ? 'ok'
          : 'no-name';
  console.info(`EC.D ${surface}: ${reason}: ${code ?? String(err)}: ${text.slice(0, 120)}`);
  if (reason !== 'accepted') {
    expect(sent, 'từ chối thì không gửi file nào').toEqual([]);
    expect(digestDiff(digest, await storeDigest(store))).toEqual([]);
    if (before !== null)
      expect(committedDiff(before, await snapshotCommitted(store, decodeParquet))).toEqual([]);
  }
  return reason;
}

// ---------------------------------------------------------------------------------------------------------------
// EC.D.1

const CAM_KEY = Object.entries(META.features).find(([, f]) => f.dtype === 'video')?.[0] ?? '';
const KINDS = {
  info: 'meta/info.json',
  tasks: 'meta/tasks.parquet',
  episodes: 'meta/episodes/chunk-000/file-000.parquet',
  data: 'data/chunk-000/file-000.parquet',
  stats: 'meta/stats.json',
  mp4: `videos/${CAM_KEY}/chunk-000/file-000.mp4`,
} as const;
type Kind = keyof typeof KINDS;

const DAMAGE: Record<string, (b: Uint8Array) => Uint8Array> = {
  'cắt cụt 0%': () => new Uint8Array(0),
  'cắt cụt 50%': (b) => b.slice(0, b.byteLength >> 1),
  'cắt cụt 99%': (b) =>
    b.slice(0, Math.max(0, b.byteLength - Math.max(1, Math.ceil(b.byteLength / 100)))),
  'lật 1 byte': (b) => {
    const o = b.slice();
    const i = o.byteLength >> 1;
    o[i] = (o[i] ?? 0) ^ 0xff;
    return o;
  },
};

/**
 * Ca khác `ok` (khoá `đường|loại|kiểu hỏng`), đo lại 25/11/2026 sau `verifyDataset`. Còn lại: lật 1 byte giữa dữ liệu
 * (giá trị số trong trang parquet nén snappy, dữ liệu ảnh trong mdat) không làm hỏng cấu trúc file, nên chỉ bắt được
 * bằng checksum từng file khi chốt episode (chưa làm) hoặc giải mã ảnh.
 */
const GAPS_D1: Record<string, Reason> = {
  'read|data|lật 1 byte': 'accepted',
  'read|mp4|lật 1 byte': 'accepted',
  'recover|data|lật 1 byte': 'accepted',
  'recover|mp4|lật 1 byte': 'accepted',
  'resume|data|lật 1 byte': 'accepted',
  'resume|mp4|lật 1 byte': 'accepted',
  'upload|data|lật 1 byte': 'accepted',
  'upload|mp4|lật 1 byte': 'accepted',
};

describe('EC.D.1: file hỏng', () => {
  for (const surface of SURFACES) {
    for (const kind of Object.keys(KINDS) as Kind[]) {
      for (const [dmg, fn] of Object.entries(DAMAGE)) {
        const key = `${surface}|${kind}|${dmg}`;
        it(ec('EC.D.1', `${surface}: ${KINDS[kind]} ${dmg}`), async () => {
          const pristine = await baseFor(surface, [4, 3]);
          const store = clone(pristine);
          const path = KINDS[kind];
          const raw = await store.read(path);
          expect(raw, `kho gốc phải có ${path}`).not.toBeNull();
          await store.write(path, fn(raw as Uint8Array));
          expect(await classify(surface, pristine, store, [path])).toBe(GAPS_D1[key] ?? 'ok');
        });
      }
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// EC.D.2

/** Ca khác `ok` của EC.D.2: không còn (đo 25/11/2026). */
const GAPS_D2: Record<string, Reason> = {};

describe('EC.D.2: thiếu khung', () => {
  const D = KINDS.data;
  const E = KINDS.episodes;
  const V = KINDS.mp4;
  const cases: [
    string,
    (a: datasetV3.MemoryStore, b: datasetV3.MemoryStore) => Promise<string[]>,
  ][] = [
    [
      'bớt hàng parquet (episode 0 còn 3 hàng, meta nói 4)',
      async (a, b) => {
        await a.write(D, (await b.read(D)) as Uint8Array);
        return [D];
      },
    ],
    [
      'sửa length trong meta/episodes (episode 0 ghi 3, data có 4 hàng)',
      async (a, b) => {
        await a.write(E, (await b.read(E)) as Uint8Array);
        return [E, D, KINDS.info];
      },
    ],
    [
      'sửa total_frames trong info.json (ghi 6, thật 7)',
      async (a) => {
        const raw = JSON.parse(
          new TextDecoder().decode((await a.read(KINDS.info)) as Uint8Array),
        ) as {
          total_frames: number;
        };
        raw.total_frames -= 1;
        await a.write(KINDS.info, new TextEncoder().encode(JSON.stringify(raw)));
        return [KINDS.info];
      },
    ],
    [
      'xoá khung cuối của mp4 camera đầu tiên (3 khung, parquet 4 hàng)',
      async (a) => {
        const [h = 0, w = 0] = META.features[CAM_KEY]?.shape ?? [];
        await a.write(V, await fakeMp4({ width: w, height: h, fps: META.fps }, 3));
        return [V];
      },
    ],
  ];
  const ids = ['rows', 'length', 'total_frames', 'mp4'];
  for (const surface of ['resume', 'read', 'upload'] as const) {
    for (const [n, [name, mutate]] of cases.entries()) {
      const key = `${surface}|${ids[n]}`;
      it(ec('EC.D.2', `${surface}: ${name}`), async () => {
        const pristine = await build([4, 3], true);
        const other = await build([3, 3], true);
        const store = clone(pristine);
        const names = await mutate(store, other);
        expect(digestDiff(await storeDigest(pristine), await storeDigest(store))).not.toEqual([]);
        expect(await classify(surface, pristine, store, names)).toBe(GAPS_D2[key] ?? 'ok');
      });
    }
  }
});
