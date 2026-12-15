// SPDX-License-Identifier: Apache-2.0
// Worker T3.1: 2 camera giả 640×480 (nội dung như bài thử WP-301) đưa thẳng vào writer v3 thật theo
// nhịp 30 Hz; đo hàng đợi mã hoá, byte giữ trong RAM, thời gian addFrame và endEpisode.
import type { DatasetMeta, FrameEnvelope } from '@faibotic/contracts';
import {
  MemoryStore,
  createV3Writer,
  parquetEncoder,
  webCodecsVideo,
} from '@faibotic/lerobot-compat/dataset-v3';
import initParquet, * as parquet from 'parquet-wasm';
import wasmUrl from 'parquet-wasm/esm/parquet_wasm_bg.wasm?url';
import { makePainter } from './content.ts';
import type { T31Failure, T31Reply, T31Request } from './t31-protocol.ts';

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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const pct = (xs: number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? Number.NaN;
};

/** Store chỉ đếm byte (đo RAM episode dài, không giữ file). */
class CountingStore extends MemoryStore {
  bytes = 0;
  override write(path: string, data: Uint8Array): Promise<void> {
    this.bytes += data.byteLength;
    return super.write(path, path.endsWith('.mp4') ? new Uint8Array(0) : data);
  }
}

async function run(req: T31Request): Promise<T31Reply> {
  await initParquet({ module_or_path: wasmUrl });
  const store = req.save ? new MemoryStore() : new CountingStore();
  const writer = createV3Writer({
    store,
    encodeParquet: parquetEncoder(parquet),
    video: webCodecsVideo({
      bitrateMode: req.bitrateMode,
      ...(req.quantizer === undefined ? {} : { quantizer: req.quantizer }),
    }),
  });
  const video = {
    dtype: 'video',
    shape: [H, W, 3],
    names: ['height', 'width', 'channels'],
  } as const;
  const meta: DatasetMeta = {
    repoId: 'faibotic/t31-video',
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
  await writer.begin(meta);
  const canvases = CAMS.map((_, k) => {
    const c = new OffscreenCanvas(W, H);
    const ctx = c.getContext('2d');
    if (ctx === null) throw new Error('không có 2d context');
    return { c, paint: makePainter(ctx, W, H, k) };
  });
  const frames: [number[], number[]][] = [];
  const episodes: [number, string][] = [];
  const addMs: number[] = [];
  const endMs: number[] = [];
  let maxQueue = 0;
  let maxBuffered = 0;
  let late = 0;
  const period = 1000 / FPS;
  const start = performance.now();
  let tick = 0;
  for (let e = 0; e < req.episodes; e++) {
    // Độ dài khác nhau giữa các episode để kiểm chỉ số.
    const n = req.frames + (e % 3) * 7;
    const task = TASKS[e % 2] ?? 'x';
    for (let i = 0; i < n; i++, tick++) {
      const deadline = start + tick * period;
      if (performance.now() - deadline > period) late += 1;
      await sleep(deadline - performance.now());
      const t = performance.timeOrigin + performance.now();
      const images: Record<string, FrameEnvelope> = {};
      CAMS.forEach((cam, k) => {
        const cv = canvases[k];
        if (cv === undefined) return;
        cv.paint(tick);
        images[`observation.images.${cam}`] = {
          frame: new VideoFrame(cv.c, { timestamp: Math.round(tick * 1e6 * (1 / FPS)) }),
          camera: cam,
          tick,
          tCaptureMs: t,
        };
      });
      const action = MOTORS.map((_, j) => Math.fround(Math.sin(tick * 0.05 + j) * 90));
      const state = MOTORS.map((_, j) => Math.fround(Math.cos(tick * 0.05 + j) * 90));
      if (req.save) frames.push([action, state]);
      const a0 = performance.now();
      writer.addFrame({
        values: {
          action: Float32Array.from(action),
          'observation.state': Float32Array.from(state),
        },
        images,
        t,
      });
      addMs.push(performance.now() - a0);
      const st = writer.status();
      maxQueue = Math.max(maxQueue, st.encodeQueue);
      maxBuffered = Math.max(maxBuffered, st.bufferedBytes);
    }
    const e0 = performance.now();
    await writer.endEpisode(task);
    endMs.push(performance.now() - e0);
    episodes.push([n, task]);
  }
  const handle = await writer.finalize();
  const files: [string, Uint8Array][] = [];
  let videoBytes = 0;
  for (const path of handle.files) {
    const data = await store.read(path);
    if (data === null) continue;
    if (path.endsWith('.mp4')) videoBytes += data.byteLength;
    if (req.save) files.push([path, data]);
  }
  if (store instanceof CountingStore) videoBytes = store.bytes;
  const seconds = handle.totalFrames / FPS;
  return {
    request: req,
    userAgent: navigator.userAgent,
    source: { meta, episodes, frames },
    files,
    summary: {
      episodes: handle.totalEpisodes,
      frames: handle.totalFrames,
      lateFrames: late,
      maxEncodeQueue: maxQueue,
      maxBufferedBytes: maxBuffered,
      addFrameP95Ms: pct(addMs, 0.95),
      endEpisodeMaxMs: Math.max(...endMs),
      bytesWritten: videoBytes,
      mbpsPerCamera: req.save ? (videoBytes * 8) / seconds / CAMS.length / 1e6 : null,
      wallS: (performance.now() - start) / 1000,
    },
  };
}

self.onmessage = (e: MessageEvent<T31Request>) => {
  run(e.data).then(
    (r) => postMessage(r, { transfer: r.files.map(([, d]) => d.buffer as ArrayBuffer) }),
    (err: unknown) => {
      // Báo lỗi về trang để run-t31.sh dừng ngay thay vì chờ hết giờ.
      const code = (err as { code?: unknown } | null)?.code;
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      const fail: T31Failure = { error: typeof code === 'string' ? `${code} ${msg}` : msg };
      postMessage(fail);
    },
  );
};
