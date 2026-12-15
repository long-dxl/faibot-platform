// SPDX-License-Identifier: Apache-2.0
// Hai cài đặt `CameraSource` (C8) chạy trong camera.worker: camera USB (đọc `ReadableStream<VideoFrame>`
// của `MediaStreamTrackProcessor` được chuyển từ main thread) và camera ảo (`FakeCamera` của sim).
import type {
  CameraConfig,
  CameraKind,
  CameraSource,
  CameraState,
  CameraStats,
  CapturedFrame,
} from '@faibotic/contracts';
import { FakeCamera, toVideoFrame, type Clock } from '@faibotic/sim';

/** Đồng hồ chung giữa các luồng (C5, C8). */
export const nowMs = (): number => performance.timeOrigin + performance.now();

/** Đo fps trên cửa sổ trượt 1 giây. */
class Meter {
  private times: number[] = [];
  read = 0;
  mark(t: number): void {
    this.read++;
    this.times.push(t);
    while (this.times.length > 0 && t - this.times[0]! > 1000) this.times.shift();
  }
  fps(): number {
    return this.times.length;
  }
}

/** Camera USB: khung đến từ luồng đọc của `MediaStreamTrackProcessor`. */
/**
 * Chép khung chụp sang bộ đệm của trang rồi trả ngay bộ đệm chụp cho trình duyệt (đóng khung gốc).
 *
 * Lý do: Chromium trên Linux ngừng cấp khung từ `MediaStreamTrackProcessor` khi trang còn giữ từ 2 khung
 * chụp trở lên (đo trên máy ảo Ubuntu: giữ 1 khung 20 fps, giữ 2 khung treo ở 2 fps; 5 cờ Chromium không gỡ
 * được). `FrameSlot(2)` giữ tới 2 khung cho recorder nên luôn chạm ngưỡng này. Có thể gặp cả với webcam thật
 * trên Ubuntu ở lab, không chỉ camera giả của e2e.
 *
 * Giá: thêm một lần chép mỗi khung, khoảng 460 KB với 640×480 I420 (≈ 14 MB/s ở 30 fps mỗi camera), cộng
 * bộ đệm cùng cỡ sống tới khi khung mới được đóng. Khung không có `format` (khung mờ, ví dụ trên GPU) thì
 * không chép được: trả nguyên khung gốc.
 */
export async function detachFrame(src: VideoFrame): Promise<VideoFrame> {
  const format = src.format;
  if (format === null) return src;
  try {
    const buf = new Uint8Array(src.allocationSize());
    const layout = await src.copyTo(buf);
    const rect = src.visibleRect;
    return new VideoFrame(buf, {
      format,
      codedWidth: src.codedWidth,
      codedHeight: src.codedHeight,
      timestamp: src.timestamp,
      layout,
      displayWidth: src.displayWidth,
      displayHeight: src.displayHeight,
      ...(rect
        ? { visibleRect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }
        : {}),
      ...(src.duration !== null ? { duration: src.duration } : {}),
    });
  } finally {
    src.close();
  }
}

export class StreamCameraSource implements CameraSource {
  readonly kind: CameraKind = 'usb';
  private s: CameraState = 'closed';
  private reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  private readonly meter = new Meter();

  constructor(
    readonly config: CameraConfig,
    private readonly stream: ReadableStream<VideoFrame>,
  ) {}

  state(): CameraState {
    return this.s;
  }

  open(): Promise<void> {
    this.reader = this.stream.getReader();
    this.s = 'streaming';
    return Promise.resolve();
  }

  async read(): Promise<CapturedFrame | null> {
    if (this.reader === null) return null;
    const r = await this.reader.read();
    if (r.done) {
      // Luồng tự kết thúc khi track dừng: rút camera hoặc main thread đã dừng track.
      if (this.s === 'streaming') this.s = 'error';
      return null;
    }
    const t = nowMs();
    this.meter.mark(t);
    return { frame: await detachFrame(r.value), tCaptureMs: t };
  }

  stats(): CameraStats {
    return { framesRead: this.meter.read, framesDropped: 0, measuredFps: this.meter.fps() };
  }

  async close(): Promise<void> {
    if (this.s === 'closed') return;
    this.s = 'closed';
    const r = this.reader;
    this.reader = null;
    await r?.cancel().catch(() => undefined);
  }
}

const realClock: Clock = {
  now: nowMs,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
};

/** Camera ảo: khung tổng hợp có in số khung (dùng khi chưa có camera, và trong e2e). */
export class FakeCameraSource implements CameraSource {
  readonly kind: CameraKind = 'fake';
  private s: CameraState = 'closed';
  private cam: FakeCamera | null = null;
  private readonly meter = new Meter();

  constructor(readonly config: CameraConfig) {}

  state(): CameraState {
    return this.s;
  }

  open(): Promise<void> {
    this.cam = new FakeCamera({ ...this.config, clock: realClock });
    this.s = 'streaming';
    return Promise.resolve();
  }

  async read(): Promise<CapturedFrame | null> {
    const cam = this.cam;
    if (cam === null || this.s !== 'streaming') return null;
    const f = await cam.nextFrame();
    if (this.s !== 'streaming') return null;
    const t = nowMs();
    this.meter.mark(t);
    return { frame: toVideoFrame(f), tCaptureMs: t };
  }

  stats(): CameraStats {
    return { framesRead: this.meter.read, framesDropped: 0, measuredFps: this.meter.fps() };
  }

  close(): Promise<void> {
    this.s = 'closed';
    this.cam?.stop();
    this.cam = null;
    return Promise.resolve();
  }
}
