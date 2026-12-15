// SPDX-License-Identifier: Apache-2.0
// Ảnh cho stats video (WP-304b): đọc điểm ảnh, thu nhỏ như `auto_downsample_height_width` của LeRobot 0.6.1.
// `SPOOL_DIR`: thư mục đệm khung của bản writer cũ (đệm trên kho); khôi phục vẫn dọn nếu còn sót.
import { INTERNAL_DIR } from './layout.ts';
import type { ImageU8 } from './stats.ts';

/** Thư mục đệm khung của bản writer cũ; khôi phục dọn nếu còn sót. */
export const SPOOL_DIR = `${INTERNAL_DIR}frames/`;
/** Ảnh đọc từ `VideoFrame`: RGBA (4 byte mỗi điểm) hoặc RGB, xếp theo hàng, không đệm cuối hàng. */
export interface FramePixels {
  readonly width: number;
  readonly height: number;
  readonly format: 'RGBA' | 'RGB';
  readonly data: Uint8Array;
}

/** Cỡ sau `auto_downsample_height_width` (target 150, ngưỡng 300) và hệ số lấy cách. */
export function downsampleSize(
  width: number,
  height: number,
): { width: number; height: number; factor: number } {
  if (Math.max(width, height) < 300) return { width, height, factor: 1 };
  const factor = width > height ? Math.trunc(width / 150) : Math.trunc(height / 150);
  return { width: Math.ceil(width / factor), height: Math.ceil(height / factor), factor };
}

/** Thu nhỏ như `img[:, ::f, ::f]` và bỏ kênh alpha: ra RGB HWC uint8. */
export function downsampleRgb(px: FramePixels): ImageU8 {
  const { width, height } = px;
  const step = px.format === 'RGBA' ? 4 : 3;
  if (px.data.length < width * height * step)
    throw new RangeError(`ảnh ${width}×${height} ${px.format} thiếu dữ liệu`);
  const d = downsampleSize(width, height);
  const out = new Uint8Array(d.width * d.height * 3);
  let o = 0;
  for (let y = 0; y < height; y += d.factor) {
    let p = y * width * step;
    for (let x = 0; x < width; x += d.factor) {
      out[o] = px.data[p] as number;
      out[o + 1] = px.data[p + 1] as number;
      out[o + 2] = px.data[p + 2] as number;
      o += 3;
      p += d.factor * step;
    }
  }
  return { width: d.width, height: d.height, channels: 3, data: out };
}

/** Bước lấy mẫu ban đầu (khung 0, 6, 12, …): đọc điểm ảnh 5 lần mỗi giây ở 30 fps. */
export const SAMPLE_STEP = 6;
/** Trần số khung giữ mỗi camera. */
export const SAMPLE_CAP = 600;

/** Histogram 256 giá trị mỗi kênh của một ảnh RGB HWC: `out[c·256 + v]`. */
export function rgbHistogram(img: ImageU8): Uint32Array {
  const out = new Uint32Array(img.channels * 256);
  const c = img.channels;
  const d = img.data;
  for (let o = 0; o < d.length; o += c) {
    for (let j = 0; j < c; j++) {
      const k = j * 256 + (d[o + j] as number);
      out[k] = (out[k] as number) + 1;
    }
  }
  return out;
}

/**
 * Khung giữ cho stats ảnh xấp xỉ (WP-304b vòng 5): giữ khung có chỉ số chia hết cho `step`; quá `SAMPLE_CAP` khung
 * thì bỏ một nửa và gấp đôi bước. Tất định, rải đều cả episode. Mỗi khung chỉ giữ histogram 256 giá trị mỗi kênh
 * (3 kB), không giữ điểm ảnh; chốt episode chỉ cộng các histogram. Khác `sample_indices` của LeRobot (khung khác,
 * số khung khác), xem README.
 */
export class ImageSampler {
  step = SAMPLE_STEP;
  private readonly kept = new Map<number, Uint32Array>();

  /** Khung `index` có cần đọc điểm ảnh không (gọi trước khi đọc). */
  wants(index: number): boolean {
    return index % this.step === 0;
  }

  /** Thêm khung đã thu nhỏ; bỏ qua nếu bước đã gấp đôi trong lúc đọc. */
  add(index: number, img: ImageU8): void {
    if (!this.wants(index)) return;
    this.kept.set(index, rgbHistogram(img));
    while (this.kept.size > SAMPLE_CAP) {
      this.step *= 2;
      for (const k of [...this.kept.keys()]) if (k % this.step !== 0) this.kept.delete(k);
    }
  }

  /** Histogram gộp của các khung đang giữ; `null` khi chưa có khung. */
  histogram(): Float64Array | null {
    let out: Float64Array | null = null;
    for (const h of this.kept.values()) {
      out ??= new Float64Array(h.length);
      for (let i = 0; i < h.length; i++) out[i] = (out[i] as number) + (h[i] as number);
    }
    return out;
  }

  get size(): number {
    return this.kept.size;
  }

  /** Byte đang giữ. */
  get bytes(): number {
    let n = 0;
    for (const v of this.kept.values()) n += v.byteLength;
    return n;
  }
}
