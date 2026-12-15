// SPDX-License-Identifier: Apache-2.0
// Đường ống camera ở main thread: `getUserMedia` 1–3 camera, `MediaStreamTrackProcessor` biến track thành
// luồng `VideoFrame`, luồng đó được chuyển (transfer) sang camera.worker nên main thread không giữ khung
// nào. Camera ảo chạy hẳn trong worker. Xem trước vẽ trên OffscreenCanvas của worker.
import type { CameraErrorCode } from '@faibotic/contracts';
import type { ImageRefusal } from './image.ts';
import type { CameraFromWorker, CameraReport, CameraToWorker } from './protocol.ts';

/** Tối đa 3 camera (LeRobot SO-101 thường dùng 1–2: `up`, `side`, có thể thêm `wrist`). */
export const MAX_CAMERAS = 3;
export const CAMERA_NAMES = ['up', 'front', 'side', 'wrist'] as const;

/** Một camera Platform đang mở. */
export interface CameraEntry {
  readonly name: string;
  readonly kind: 'usb' | 'fake';
  readonly label: string;
  readonly report: CameraReport | null;
  readonly error: CameraErrorCode | null;
}

export interface CameraSnapshot {
  readonly cameras: readonly CameraEntry[];
  readonly openFrames: number;
  readonly maxOpenFrames: number;
  /** Lỗi khi mở camera mới (trước khi có mục trong danh sách). */
  readonly error: CameraErrorCode | null;
  /** Lần gần nhất camera.worker không trả được ảnh cho policy (cỡ vượt trần, cỡ sai, vẽ lỗi). */
  readonly imageRefusal: ImageRefusal | null;
}

/** Thiết bị video người dùng chọn được. */
export interface VideoDevice {
  readonly deviceId: string;
  readonly label: string;
}

interface ProcessorCtor {
  new (init: { track: MediaStreamTrack }): { readonly readable: ReadableStream<VideoFrame> };
}

function processorCtor(): ProcessorCtor | null {
  const g = globalThis as { MediaStreamTrackProcessor?: ProcessorCtor };
  return g.MediaStreamTrackProcessor ?? null;
}

/** Đổi lỗi của `getUserMedia` sang mã C8. */
export function mapMediaError(e: unknown): CameraErrorCode {
  const name = e instanceof DOMException || e instanceof Error ? e.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'camera.permission_denied';
    case 'NotFoundError':
      return 'camera.not_found';
    case 'NotReadableError':
    case 'AbortError':
      return 'camera.in_use';
    case 'OverconstrainedError':
      return 'camera.overconstrained';
    default:
      return 'camera.unsupported';
  }
}

const EMPTY: CameraSnapshot = {
  cameras: [],
  openFrames: 0,
  maxOpenFrames: 0,
  error: null,
  imageRefusal: null,
};

export class CameraPipeline {
  private snap: CameraSnapshot = EMPTY;
  private readonly listeners = new Set<() => void>();
  private worker: Worker | null = null;
  private readonly tracks = new Map<string, MediaStreamTrack>();

  readonly subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  readonly getSnapshot = (): CameraSnapshot => this.snap;

  private set(patch: Partial<CameraSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const l of this.listeners) l();
  }

  private post(m: CameraToWorker, transfer: Transferable[] = []): void {
    this.ensureWorker().postMessage(m, transfer);
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL('./camera.worker.ts', import.meta.url), {
      type: 'module',
      name: 'camera',
    });
    w.addEventListener('message', (e: MessageEvent<CameraFromWorker>) => this.onMessage(e.data));
    this.worker = w;
    return w;
  }

  private onMessage(m: CameraFromWorker): void {
    if (m.type === 'stats') {
      const cameras = this.snap.cameras.map((c) => ({
        ...c,
        report: m.cameras[c.name] ?? c.report,
      }));
      this.set({ cameras, openFrames: m.openFrames, maxOpenFrames: m.maxOpenFrames });
    } else if (m.type === 'image-refused') {
      this.set({ imageRefusal: m.refusal });
    } else {
      const cameras = this.snap.cameras.map((c) =>
        c.name === m.name ? { ...c, error: m.code } : c,
      );
      this.set({ cameras });
    }
  }

  /** Danh sách camera video; tên thiết bị chỉ có sau khi đã cấp quyền camera. */
  async devices(): Promise<VideoDevice[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    return all
      .filter((d) => d.kind === 'videoinput')
      .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Camera USB ${i + 1}` }));
  }

  /** Mở một camera; `deviceId` rỗng thì dùng camera mặc định. Trả `true` khi mở được. */
  async add(name: string, kind: 'usb' | 'fake', deviceId = '', label = ''): Promise<boolean> {
    this.set({ error: null });
    if (this.snap.cameras.length >= MAX_CAMERAS || this.snap.cameras.some((c) => c.name === name)) {
      return false;
    }
    const config = { name, width: 640, height: 480, fps: 30 };
    if (kind === 'fake') {
      this.post({ type: 'open', kind, config: { ...config, width: 320, height: 240 } });
      this.push({ name, kind, label: label || 'Camera ảo' });
      return true;
    }
    const Processor = processorCtor();
    if (Processor === null || !navigator.mediaDevices?.getUserMedia) {
      this.set({ error: 'camera.unsupported' });
      return false;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          width: { ideal: config.width },
          height: { ideal: config.height },
          frameRate: { ideal: config.fps },
        },
      });
    } catch (e) {
      this.set({ error: mapMediaError(e) });
      return false;
    }
    const track = stream.getVideoTracks()[0];
    if (track === undefined) {
      this.set({ error: 'camera.not_found' });
      return false;
    }
    this.tracks.set(name, track);
    track.addEventListener('ended', () => {
      const cameras = this.snap.cameras.map((c) =>
        c.name === name ? { ...c, error: 'camera.disconnected' as const } : c,
      );
      this.set({ cameras });
    });
    const readable = new Processor({ track }).readable;
    this.post({ type: 'open', kind, config, stream: readable }, [readable]);
    this.push({ name, kind, label: label || track.label || 'Camera USB' });
    return true;
  }

  private push(e: Omit<CameraEntry, 'report' | 'error'>): void {
    this.set({ cameras: [...this.snap.cameras, { ...e, report: null, error: null }] });
  }

  remove(name: string): void {
    this.post({ type: 'close', name });
    this.tracks.get(name)?.stop();
    this.tracks.delete(name);
    this.set({ cameras: this.snap.cameras.filter((c) => c.name !== name) });
  }

  /** Gắn canvas xem trước; trả hàm gỡ. Canvas chỉ chuyển được một lần nên mỗi lần gắn là canvas mới. */
  attachPreview(name: string, canvas: HTMLCanvasElement): () => void {
    const off = canvas.transferControlToOffscreen();
    this.post({ type: 'preview', name, canvas: off }, [off]);
    return () => {
      if (this.snap.cameras.some((c) => c.name === name)) {
        this.post({ type: 'preview', name, canvas: null });
      }
    };
  }

  /**
   * Nối camera.worker với recorder.worker (WP-308a): chuyển một đầu `MessageChannel` sang camera.worker;
   * recorder giữ đầu kia và xin khung bằng `take`. Main chỉ tạo cổng, không chuyển khung nào.
   */
  connectRecorder(port: MessagePort): void {
    this.post({ type: 'recorder', port }, [port]);
  }

  /**
   * Nối camera.worker với control.worker cho ảnh của policy (C8 `image`, PLAN 3.12 mục 1): chuyển một đầu
   * `MessageChannel` sang camera.worker; control.worker giữ đầu kia. Main không chuyển ảnh nào.
   */
  connectPolicy(port: MessagePort): void {
    this.set({ imageRefusal: null });
    this.post({ type: 'policy-camera', port }, [port]);
  }

  dismissError(): void {
    this.set({ error: null });
  }
}

let instance: CameraPipeline | null = null;

/** Đường ống camera của app (một bản, giữ camera khi đổi màn). */
export function cameras(): CameraPipeline {
  instance ??= new CameraPipeline();
  return instance;
}
