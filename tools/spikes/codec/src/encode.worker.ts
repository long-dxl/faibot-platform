// SPDX-License-Identifier: Apache-2.0
// Một camera: vẽ khung theo nhịp thời gian thực (hạn tuyệt đối 1/fps), VideoEncoder với keyframe
// mỗi `gop` khung, Mediabunny đóng mp4 trong bộ nhớ. Đo độ trễ mã hoá, hàng đợi, khung trễ hạn.
import {
  BufferTarget,
  EncodedPacket,
  EncodedVideoPacketSource,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';
import { makePainter } from './content.ts';
import type { EncodeReply, EncodeRequest } from './protocol.ts';

function pct(xs: number[], p: number): number {
  if (xs.length === 0) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? Number.NaN;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(0, ms)));

async function run(req: EncodeRequest): Promise<EncodeReply> {
  const { width, height, fps, frames, gop } = req;
  const c = req.case;
  const base = { id: c.id, camera: req.camera, frames: 0, keyframes: 0 };
  const empty = {
    latencyP50: 0,
    latencyP95: 0,
    latencyMax: 0,
    maxQueue: 0,
    lateFrames: 0,
    wallMs: 0,
    bytes: 0,
  };
  const config: VideoEncoderConfig = {
    codec: c.codec,
    width,
    height,
    bitrate: c.bitrate,
    bitrateMode: 'variable',
    framerate: fps,
    latencyMode: 'realtime',
    hardwareAcceleration: c.hardwareAcceleration,
    ...(c.mux === 'avc' ? { avc: { format: 'avc' as const } } : {}),
  };
  const support = await VideoEncoder.isConfigSupported(config);
  if (support.supported !== true) return { ...base, ...empty, supported: false };

  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
    target: new BufferTarget(),
  });
  const source = new EncodedVideoPacketSource(c.mux);
  output.addVideoTrack(source, { frameRate: fps });
  await output.start();

  const sentAt = new Map<number, number>();
  const latencies: number[] = [];
  const pending: Promise<void>[] = [];
  let keyframes = 0;
  let outFrames = 0;
  let error: string | undefined;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      const t0 = sentAt.get(chunk.timestamp);
      if (t0 !== undefined) latencies.push(performance.now() - t0);
      if (chunk.type === 'key') keyframes += 1;
      outFrames += 1;
      pending.push(source.add(EncodedPacket.fromEncodedChunk(chunk), meta));
    },
    error: (e) => {
      error = `${e.name}: ${e.message}`;
    },
  });
  encoder.configure(config);

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  if (ctx === null) return { ...base, ...empty, supported: true, error: 'không có 2d context' };
  const paint = makePainter(ctx, width, height, req.camera);
  let maxQueue = 0;
  let late = 0;
  const start = performance.now();
  const period = 1000 / fps;
  for (let i = 0; i < frames && error === undefined; i++) {
    const deadline = start + i * period;
    const now = performance.now();
    if (now - deadline > period) late += 1;
    await sleep(deadline - now);
    paint(i);
    const ts = Math.round((i * 1e6) / fps);
    const frame = new VideoFrame(canvas, { timestamp: ts, duration: Math.round(1e6 / fps) });
    sentAt.set(ts, performance.now());
    encoder.encode(frame, { keyFrame: i % gop === 0 });
    frame.close();
    maxQueue = Math.max(maxQueue, encoder.encodeQueueSize);
  }
  await encoder.flush();
  encoder.close();
  await Promise.all(pending);
  await output.finalize();
  const wallMs = performance.now() - start;
  const buf = output.target.buffer;
  return {
    ...base,
    supported: true,
    ...(error === undefined ? {} : { error }),
    frames: outFrames,
    keyframes,
    latencyP50: pct(latencies, 50),
    latencyP95: pct(latencies, 95),
    latencyMax: Math.max(...latencies),
    maxQueue,
    lateFrames: late,
    wallMs,
    bytes: buf?.byteLength ?? 0,
    ...(buf === null ? {} : { mp4: buf }),
    config: JSON.stringify(support.config ?? {}),
  };
}

self.onmessage = (e: MessageEvent<EncodeRequest>) => {
  run(e.data).then(
    (r) => postMessage(r, { transfer: r.mp4 === undefined ? [] : [r.mp4] }),
    (err: unknown) =>
      postMessage({
        id: e.data.case.id,
        camera: e.data.camera,
        supported: true,
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      }),
  );
};
