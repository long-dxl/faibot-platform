// SPDX-License-Identifier: Apache-2.0
// Mục 5: VideoEncoder H.264 (keyframe mỗi 2 khung như g=2 của LeRobot) + Mediabunny mux mp4 trong worker.
import {
  BufferTarget,
  EncodedPacket,
  EncodedVideoPacketSource,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';
import { runInWorker } from './worker-kit.ts';

const FRAMES = 30;
const FPS = 30;
const W = 320;
const H = 240;
const CODEC = 'avc1.42001f'; // H.264 Baseline 3.1

runInWorker(5, 'H.264 + Mediabunny mp4, 30 khung', async () => {
  const config: VideoEncoderConfig = {
    codec: CODEC,
    width: W,
    height: H,
    bitrate: 1_000_000,
    framerate: FPS,
    avc: { format: 'avc' },
  };
  const support = await VideoEncoder.isConfigSupported(config);
  if (support.supported !== true)
    return { ok: false, detail: `isConfigSupported false cho ${CODEC}` };

  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
    target: new BufferTarget(),
  });
  const source = new EncodedVideoPacketSource('avc');
  output.addVideoTrack(source, { frameRate: FPS });
  await output.start();

  const pending: Promise<void>[] = [];
  const failed: { error: DOMException | null } = { error: null };
  let keyframes = 0;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (chunk.type === 'key') keyframes += 1;
      pending.push(source.add(EncodedPacket.fromEncodedChunk(chunk), meta));
    },
    error: (e) => {
      failed.error = e;
    },
  });
  encoder.configure(config);

  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d');
  if (ctx === null) return { ok: false, detail: 'OffscreenCanvas 2d không có' };
  const t0 = performance.now();
  for (let i = 0; i < FRAMES; i += 1) {
    ctx.fillStyle = `hsl(${(i * 12) % 360} 70% 50%)`;
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#fff';
    ctx.font = '48px sans-serif';
    ctx.fillText(String(i), 20, 120);
    const frame = new VideoFrame(canvas, {
      timestamp: Math.round((i * 1e6) / FPS),
      duration: Math.round(1e6 / FPS),
    });
    encoder.encode(frame, { keyFrame: i % 2 === 0 });
    frame.close();
  }
  await encoder.flush();
  encoder.close();
  await Promise.all(pending);
  await output.finalize();
  const ms = performance.now() - t0;
  if (failed.error !== null)
    return { ok: false, detail: `VideoEncoder lỗi: ${failed.error.name}: ${failed.error.message}` };
  const buf = output.target.buffer;
  if (buf === null) return { ok: false, detail: 'BufferTarget rỗng' };
  return {
    ok: keyframes === FRAMES / 2,
    detail: `${FRAMES} khung ${W}x${H} ${CODEC}, ${keyframes} keyframe, mp4 ${buf.byteLength} B, mã hoá + mux ${ms.toFixed(0)} ms`,
    file: { name: 'spike.mp4', bytes: buf },
  };
});
