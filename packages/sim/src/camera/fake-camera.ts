// SPDX-License-Identifier: Apache-2.0
// FakeCamera: khung tổng hợp có in số khung và timestamp, tần số đặt được, đồng hồ tiêm vào.
// Phần sinh điểm ảnh là hàm thuần (test trong Node). Trên trình duyệt, `toVideoFrame` bọc khung thành
// `VideoFrame` (WebCodecs) để đi vào đường ống camera như webcam thật (C8, nhóm UI giữ hợp đồng).
import { ManualClock, type Clock } from '../clock.ts';

/** Tuỳ chọn camera giả. */
export interface FakeCameraOptions {
  /** Tên camera, như `observation.images.<tên>`; mặc định `front`. */
  readonly name?: string;
  readonly width?: number;
  readonly height?: number;
  /** Tần số khung (Hz), mặc định 30. */
  readonly fps?: number;
  readonly clock?: Clock;
}

/** Một khung tổng hợp (RGBA, hàng nối tiếp). */
export interface FakeFrame {
  readonly camera: string;
  /** Số thứ tự khung, bắt đầu từ 0, tăng đều 1. */
  readonly index: number;
  /** Thời điểm chụp theo đồng hồ của camera (ms). */
  readonly tCaptureMs: number;
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

/** Ô mã vạch: 32 bit số khung, mỗi bit một ô vuông, ở hàng trên cùng. */
export const BARCODE_BITS = 32;
const CELL = 16;

// Phông 3×5 cho chữ số và dấu chấm, mỗi hàng là 3 bit
const FONT: Record<string, number[]> = {
  '0': [7, 5, 5, 5, 7],
  '1': [2, 6, 2, 2, 7],
  '2': [7, 1, 7, 4, 7],
  '3': [7, 1, 7, 1, 7],
  '4': [5, 5, 7, 1, 1],
  '5': [7, 4, 7, 1, 7],
  '6': [7, 4, 7, 5, 7],
  '7': [7, 1, 1, 1, 1],
  '8': [7, 5, 7, 5, 7],
  '9': [7, 5, 7, 1, 7],
  '.': [0, 0, 0, 0, 2],
  ' ': [0, 0, 0, 0, 0],
};

function fillRect(
  buf: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  v: number,
) {
  const height = buf.length / 4 / width;
  for (let y = Math.max(0, y0); y < Math.min(height, y0 + h); y++) {
    for (let x = Math.max(0, x0); x < Math.min(width, x0 + w); x++) {
      const i = (y * width + x) * 4;
      buf[i] = v;
      buf[i + 1] = v;
      buf[i + 2] = v;
      buf[i + 3] = 255;
    }
  }
}

function drawText(
  buf: Uint8ClampedArray,
  width: number,
  text: string,
  x0: number,
  y0: number,
  scale: number,
) {
  let x = x0;
  for (const ch of text) {
    const rows = FONT[ch] ?? FONT[' ']!;
    rows.forEach((bits, r) => {
      for (let c = 0; c < 3; c++) {
        if (bits & (4 >> c)) fillRect(buf, width, x + c * scale, y0 + r * scale, scale, scale, 255);
      }
    });
    x += 4 * scale;
  }
}

/** Vẽ khung: nền đổi màu theo số khung, mã vạch 32 bit, số khung và timestamp bằng chữ. */
export function renderFrame(
  index: number,
  tCaptureMs: number,
  width: number,
  height: number,
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  const hue = (index * 7) % 256;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      buf[i] = hue;
      buf[i + 1] = (x * 255) / width;
      buf[i + 2] = (y * 255) / height;
      buf[i + 3] = 255;
    }
  }
  for (let b = 0; b < BARCODE_BITS; b++) {
    const on = Math.floor(index / 2 ** b) % 2 === 1;
    fillRect(buf, width, b * CELL, 0, CELL, CELL, on ? 255 : 0);
  }
  const scale = Math.max(1, Math.floor(width / 80));
  drawText(buf, width, String(index), 8, CELL + 8, scale);
  drawText(buf, width, tCaptureMs.toFixed(1), 8, CELL + 16 + 6 * scale, scale);
  return buf;
}

/** Đọc lại số khung từ mã vạch trong điểm ảnh (để test và log QA kiểm khung nào đã được ghi). */
export function decodeFrameIndex(rgba: Uint8ClampedArray, width: number): number {
  let v = 0;
  for (let b = 0; b < BARCODE_BITS; b++) {
    const i = ((CELL / 2) * width + b * CELL + CELL / 2) * 4;
    if ((rgba[i] ?? 0) > 127) v += 2 ** b;
  }
  return v;
}

/** Camera giả: phát khung đều theo đồng hồ (đồng hồ giả thì tất định). */
export class FakeCamera {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly clock: Clock;
  private next = 0;
  private t0: number;
  private stopped = false;

  constructor(o: FakeCameraOptions = {}) {
    this.name = o.name ?? 'front';
    this.width = o.width ?? 640;
    this.height = o.height ?? 480;
    this.fps = o.fps ?? 30;
    this.clock = o.clock ?? new ManualClock();
    this.t0 = this.clock.now();
  }

  /** Thời điểm theo lịch của khung thứ `index` (ms). */
  scheduledAt(index: number): number {
    return this.t0 + (index * 1000) / this.fps;
  }

  /** Chờ tới lịch của khung kế tiếp rồi trả khung đó. */
  async nextFrame(): Promise<FakeFrame> {
    const index = this.next++;
    const due = this.scheduledAt(index);
    const wait = due - this.clock.now();
    if (wait > 0) await this.clock.sleep(wait);
    const t = this.clock.now();
    return {
      camera: this.name,
      index,
      tCaptureMs: t,
      width: this.width,
      height: this.height,
      rgba: renderFrame(index, t, this.width, this.height),
    };
  }

  /** Luồng khung tới khi `stop()`. */
  async *frames(): AsyncGenerator<FakeFrame> {
    this.stopped = false;
    while (!this.stopped) yield await this.nextFrame();
  }

  stop(): void {
    this.stopped = true;
  }
}

/** Bọc khung thành `VideoFrame` (chỉ trên trình duyệt có WebCodecs). Bên nhận phải `close()`. */
export function toVideoFrame(f: FakeFrame): VideoFrame {
  return new VideoFrame(f.rgba, {
    format: 'RGBA',
    codedWidth: f.width,
    codedHeight: f.height,
    timestamp: Math.round(f.tCaptureMs * 1000),
  });
}
