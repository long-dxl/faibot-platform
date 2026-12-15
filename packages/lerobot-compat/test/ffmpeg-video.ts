// SPDX-License-Identifier: Apache-2.0
// `VideoBackend` cho test Node ghi mp4 H.264 thật bằng ffmpeg (Node không có WebCodecs): ảnh là `patternRgb` theo hạt
// giống của khung giả, mã hoá libx264 yuv420p, keyframe mỗi `VIDEO_GOP` khung, không B-frame, timestamp `i / fps`
// như bộ mã hoá WebCodecs + Mediabunny. Chỉ để sinh ca thử cho LeRobot Python (TM.13); stats ảnh vẫn qua `fakePixels`.
/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as datasetV3 from '../src/dataset-v3/index.ts';
import { fakePixels, patternRgb } from './fake-pixels.ts';

/** Có lệnh `ffmpeg` mã hoá được libx264 không. */
export function hasFfmpeg(): boolean {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.includes('libx264');
}

class FfmpegTrack implements datasetV3.VideoTrackEncoder {
  private readonly frames: Uint8Array[] = [];
  error: Error | null = null;
  readonly fullRange = false;
  readonly queue = 0;
  constructor(private readonly cfg: datasetV3.VideoTrackConfig) {}
  get bytes(): number {
    return 0;
  }
  encode(frame: VideoFrame, index: number): void {
    if (index !== this.frames.length) this.error = new Error(`khung ${index} sai thứ tự`);
    const f = frame as unknown as { displayWidth: number; displayHeight: number; seed?: number };
    this.frames.push(patternRgb(f.displayWidth, f.displayHeight, f.seed ?? 0));
  }
  finish(): Promise<Uint8Array> {
    if (this.error !== null) return Promise.reject(this.error);
    const dir = mkdtempSync(join(tmpdir(), 'faibotic-ffmpeg-'));
    try {
      const out = join(dir, 'v.mp4');
      const { width, height, fps } = this.cfg;
      const r = spawnSync(
        'ffmpeg',
        [
          ...['-hide_banner', '-loglevel', 'error', '-y'],
          ...['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', `${fps}`],
          ...['-i', '-', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', `${datasetV3.VIDEO_GOP}`],
          ...['-keyint_min', `${datasetV3.VIDEO_GOP}`, '-sc_threshold', '0', '-bf', '0'],
          ...['-color_range', 'tv', out],
        ],
        { input: Buffer.concat(this.frames), maxBuffer: 1 << 26 },
      );
      if (r.status !== 0) return Promise.reject(new Error(`ffmpeg lỗi: ${String(r.stderr)}`));
      return Promise.resolve(new Uint8Array(readFileSync(out)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  abort(): void {
    this.frames.length = 0;
  }
}

/** Bộ mã hoá ffmpeg (chỉ H.264). */
export const ffmpegVideo: datasetV3.VideoBackend = {
  supported: (cfg) => Promise.resolve(cfg.codec === 'h264'),
  open: (cfg) => new FfmpegTrack(cfg),
  pixels: fakePixels,
};
