// SPDX-License-Identifier: Apache-2.0
// Worker T3.6 / T3.9: writer v3 thật (WebCodecs + Mediabunny) ghi vào OPFS thật qua `OpfsDatasetStore`, 2 camera
// giả 640×480 theo nhịp 30 Hz. Giá trị khớp và độ dài episode suy ra được từ chỉ số (Python tính lại để so).
import type { DatasetMeta, FrameEnvelope } from '@faibotic/contracts';
import {
  OpfsDatasetStore,
  createV3Writer,
  datasetFiles,
  parquetDecoder,
  parquetEncoder,
  webCodecsVideo,
} from '@faibotic/lerobot-compat/dataset-v3';
import initParquet, * as parquet from 'parquet-wasm';
import wasmUrl from 'parquet-wasm/esm/parquet_wasm_bg.wasm?url';
import { makePainter } from './content.ts';
import type { T36Reply, T36Request } from './t36-protocol.ts';

const FPS = 30;
const W = 640;
const H = 480;
const CAMS = ['up', 'side'] as const;
const MOTORS = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
];
const NAMES = MOTORS.map((m) => `${m}.pos`);
const TASKS = ['Pick the red cube', 'Đặt khối vào hộp'];
/** Episode đã chốt trước khi giết, và tổng episode sau khi ghi tiếp. */
const BEFORE = 5;
const TOTAL = 7;

/**
 * Số khung của episode `ep` ở T3.6 (khác nhau để kiểm chỉ số). `kill = saving`: episode 6 dài 20 s để lúc
 * chốt (xả bộ mã hoá, ghi mp4 vài MB) đủ lâu cho lệnh giết rơi vào giữa.
 */
let killMode: T36Request['kill'] = 'recording';
const t36Frames = (ep: number): number =>
  killMode === 'saving' && ep === BEFORE ? 600 : 30 + (ep % 3) * 7;
/** Giá trị khớp `j` của khung `i` episode `ep` (float32 chính xác). */
const value = (ep: number, i: number, j: number, sign: number): number =>
  Math.fround(sign * (ep * 100 + i + j / 8));

const post = (r: T36Reply, transfer: Transferable[] = []): void => postMessage(r, { transfer });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(0, ms)));

function meta(req: T36Request): DatasetMeta {
  const video = {
    dtype: 'video',
    shape: [H, W, 3],
    names: ['height', 'width', 'channels'],
  } as const;
  return {
    repoId: req.phase === 'memory' ? 'faibotic/t39-memory' : 'faibotic/t36-crash',
    robotType: 'so_follower',
    fps: FPS,
    features: {
      action: { dtype: 'float32', shape: [6], names: NAMES },
      'observation.state': { dtype: 'float32', shape: [6], names: NAMES },
      'observation.images.up': video,
      'observation.images.side': video,
    },
    video: { codec: req.codec },
  };
}

/** Nguồn khung giả: vẽ, đếm `VideoFrame` đang mở (tạo − đóng). */
function cameras(): {
  take(tick: number, t: number): Record<string, FrameEnvelope>;
  open(): number;
} {
  let open = 0;
  const cvs = CAMS.map((_, k) => {
    const c = new OffscreenCanvas(W, H);
    const ctx = c.getContext('2d');
    if (ctx === null) throw new Error('không có 2d context');
    return { c, paint: makePainter(ctx, W, H, k) };
  });
  return {
    open: () => open,
    take(tick, t) {
      const images: Record<string, FrameEnvelope> = {};
      CAMS.forEach((cam, k) => {
        const cv = cvs[k];
        if (cv === undefined) return;
        cv.paint(tick);
        const f = new VideoFrame(cv.c, { timestamp: Math.round((tick * 1e6) / FPS) });
        open += 1;
        const close = f.close.bind(f);
        let closed = false;
        f.close = () => {
          if (!closed) open -= 1;
          closed = true;
          close();
        };
        images[`observation.images.${cam}`] = { frame: f, camera: cam, tick, tCaptureMs: t };
      });
      return images;
    },
  };
}

async function run(req: T36Request): Promise<void> {
  killMode = req.kill;
  await initParquet({ module_or_path: wasmUrl });
  const m = meta(req);
  const store = await OpfsDatasetStore.open(m.repoId, { minFreeBytes: 0 });
  await store.persist(); // trong worker chỉ đọc trạng thái
  const writer = createV3Writer({
    store,
    encodeParquet: parquetEncoder(parquet),
    decodeParquet: parquetDecoder(parquet),
    video: webCodecsVideo(),
  });
  const cam = cameras();
  const period = 1000 / FPS;
  const start = performance.now();
  let tick = 0;
  let late = 0;
  /** Thêm một khung theo nhịp thời gian thực. */
  const frame = async (ep: number, i: number): Promise<void> => {
    const deadline = start + tick * period;
    if (performance.now() - deadline > period) late += 1;
    await sleep(deadline - performance.now());
    const t = performance.timeOrigin + performance.now();
    writer.addFrame({
      values: {
        action: Float32Array.from(MOTORS, (_, j) => value(ep, i, j, 1)),
        'observation.state': Float32Array.from(MOTORS, (_, j) => value(ep, i, j, -1)),
      },
      images: cam.take(tick, t),
      t,
    });
    tick += 1;
  };

  if (req.phase === 'memory') {
    const h0 = await writer.open(m);
    if (h0.totalEpisodes !== 0) throw new Error('kho T3.9 phải trống');
    let lastSample = -1e9;
    const sample = async (episodes: number): Promise<void> => {
      if (performance.now() - lastSample < 10_000) return;
      lastSample = performance.now();
      const st = writer.status();
      post({
        type: 'sample',
        tS: (performance.now() - start) / 1000,
        episodes,
        openFrames: cam.open(),
        bufferedBytes: st.bufferedBytes,
        encodeQueue: st.encodeQueue,
        usageBytes: (await store.status()).usageBytes,
      });
    };
    let maxOpen = 0;
    for (let ep = 0; ep < req.episodes; ep++) {
      for (let i = 0; i < req.frames; i++) {
        await frame(ep, i);
        maxOpen = Math.max(maxOpen, cam.open());
        if (i % FPS === 0) await sample(ep);
      }
      await writer.endEpisode(TASKS[ep % 2] ?? 'x');
    }
    const h = await writer.finalize();
    post({
      type: 'done',
      result: {
        handle: { ...h, files: h.files.length },
        lateFrames: late,
        maxOpenFrames: maxOpen,
        wallS: (performance.now() - start) / 1000,
      },
      files: [],
    });
    return;
  }

  if (req.phase === 'write') {
    // Lần chạy đầu: kho phải trống (hồ sơ Chrome mới).
    const h0 = await writer.open(m);
    if (h0.totalEpisodes !== 0) throw new Error('kho T3.6 phải trống ở lần ghi đầu');
    for (let ep = 0; ep < BEFORE; ep++) {
      for (let i = 0; i < t36Frames(ep); i++) await frame(ep, i);
      await writer.endEpisode(TASKS[ep % 2] ?? 'x');
      post({ type: 'progress', stage: `episode ${ep} đã chốt`, episodes: ep + 1, frames: 0 });
    }
    const ep = BEFORE;
    for (let i = 0; ; i++) {
      await frame(ep, i);
      if (req.kill === 'recording' && i === 20)
        post({ type: 'progress', stage: 'recording', episodes: BEFORE, frames: i + 1 });
      if (req.kill === 'saving' && i + 1 === t36Frames(ep)) {
        post({ type: 'progress', stage: 'saving', episodes: BEFORE, frames: i + 1 });
        await writer.endEpisode(TASKS[ep % 2] ?? 'x');
        post({ type: 'progress', stage: 'saved', episodes: BEFORE + 1, frames: i + 1 });
        // Chờ bị giết.
        for (;;) await sleep(1000);
      }
    }
  }

  // recover: mở lại, khôi phục, ghi tiếp tới đủ TOTAL episode.
  const h = await writer.open(m, { resume: true });
  const recovery = h.recovery;
  for (let ep = h.totalEpisodes; ep < TOTAL; ep++) {
    for (let i = 0; i < t36Frames(ep); i++) await frame(ep, i);
    await writer.endEpisode(TASKS[ep % 2] ?? 'x');
  }
  const done = await writer.finalize();
  const files: [string, Uint8Array][] = [];
  for (const path of await datasetFiles(store)) {
    const data = await store.read(path);
    if (data !== null) files.push([path, data]);
  }
  const internal = (await store.list('')).filter((p) => !files.some(([f]) => f === p));
  const episodes = Array.from({ length: TOTAL }, (_, ep) => [t36Frames(ep), TASKS[ep % 2]]);
  const frames = episodes.flatMap(([n], ep) =>
    Array.from({ length: n as number }, (_, i) => [
      MOTORS.map((_, j) => value(ep, i, j, 1)),
      MOTORS.map((_, j) => value(ep, i, j, -1)),
    ]),
  );
  post(
    {
      type: 'done',
      result: {
        recovery,
        openedWith: { totalEpisodes: h.totalEpisodes, totalFrames: h.totalFrames },
        handle: { ...done, files: done.files.length },
        leftoverInternal: internal,
        writeMethod: store.lastWriteMethod,
        lateFrames: late,
        source: { meta: m, episodes, frames },
      },
      files,
    },
    files.map(([, d]) => d.buffer as ArrayBuffer),
  );
}

self.onmessage = (e: MessageEvent<T36Request>) => {
  run(e.data).catch((err: unknown) => {
    const code = (err as { code?: unknown } | null)?.code;
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    post({ type: 'error', error: typeof code === 'string' ? `${code} ${msg}` : msg });
  });
};
