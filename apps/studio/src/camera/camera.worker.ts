// SPDX-License-Identifier: Apache-2.0
// Worker camera: đọc khung của 1–3 camera, giữ khung mới nhất trong `FrameSlot`, vẽ xem trước lên
// OffscreenCanvas, giao khung cho recorder qua cổng riêng (`take`, C8), và phục vụ ảnh RGB8 cho policy qua cổng
// của control.worker (`image`, C8). Mỗi `VideoFrame` được đóng đúng một lần: khi bị khung mới đẩy ra, khi camera
// đóng, hoặc bởi recorder sau khi nhận quyền sở hữu qua transfer. Ảnh policy chỉ đọc khung slot đang giữ.
import type { CameraImageRequest, CameraSource, CameraTakeRequest } from '@faibotic/contracts';
import { FrameSlot } from './frame-slot.ts';
import { canvasRenderer, serveImages, type ImageCam } from './image.ts';
import type { CameraFromWorker, CameraReport, CameraToWorker } from './protocol.ts';
import { FakeCameraSource, StreamCameraSource } from './sources.ts';
import { takeFrames } from './take.ts';

/** Ngưỡng báo rò khung (T2.5: luôn ≤ 4 với 2 camera). */
const LEAK_LIMIT = 6;
const PREVIEW_FPS = 15;

interface Cam {
  readonly source: CameraSource;
  readonly slot: FrameSlot<VideoFrame>;
  canvas: OffscreenCanvas | null;
  ctx: OffscreenCanvasRenderingContext2D | null;
  lastDraw: number;
  width: number;
  height: number;
}

const scope = self as unknown as {
  postMessage(m: CameraFromWorker): void;
  addEventListener(t: 'message', l: (e: MessageEvent<CameraToWorker>) => void): void;
};
const cams = new Map<string, Cam>();
let maxOpen = 0;
let leakReported = false;
let recorder: MessagePort | null = null;
let policyPort: MessagePort | null = null;
const renderImage = canvasRenderer();
/** Lý do từ chối đã báo main (mỗi camera, lý do, cỡ một lần) để không gửi lại ở 30 Hz. */
const refusedReported = new Set<string>();

/** Trả lời một `image` của control.worker: bản sao RGB8, khung vẫn ở lại slot. */
function serveImage(port: MessagePort, req: CameraImageRequest): void {
  const view = new Map<string, ImageCam<VideoFrame>>(
    [...cams].map(([name, c]) => [
      name,
      { slot: c.slot, streaming: c.source.state() === 'streaming' },
    ]),
  );
  const { reply, transfer, refused } = serveImages(view, req, renderImage);
  port.postMessage(reply, transfer as ArrayBuffer[]);
  for (const r of refused) {
    const key = `${r.camera}|${r.reason}|${r.width}x${r.height}`;
    if (refusedReported.has(key)) continue;
    refusedReported.add(key);
    scope.postMessage({ type: 'image-refused', refusal: r });
  }
}

/** Trả lời một `take` của recorder; khung đi theo transfer nên worker không còn giữ. */
function serveTake(port: MessagePort, req: CameraTakeRequest): void {
  const slots = new Map([...cams].map(([name, c]) => [name, c.slot]));
  const { reply, transfer } = takeFrames(slots, req);
  port.postMessage(reply, transfer as VideoFrame[]);
}

function openFrames(): number {
  let n = 0;
  for (const c of cams.values()) n += c.slot.open;
  return n;
}

function draw(c: Cam, frame: VideoFrame): void {
  if (c.canvas === null || c.ctx === null) return;
  const now = performance.now();
  if (now - c.lastDraw < 1000 / PREVIEW_FPS) return;
  c.lastDraw = now;
  const w = frame.displayWidth;
  const h = frame.displayHeight;
  const scale = Math.min(1, 640 / w);
  const cw = Math.round(w * scale);
  const ch = Math.round(h * scale);
  if (c.canvas.width !== cw || c.canvas.height !== ch) {
    c.canvas.width = cw;
    c.canvas.height = ch;
  }
  c.ctx.drawImage(frame, 0, 0, cw, ch);
}

async function pump(name: string, c: Cam): Promise<void> {
  for (;;) {
    let f;
    try {
      f = await c.source.read();
    } catch {
      f = null;
    }
    if (f === null) break;
    if (cams.get(name) !== c) {
      f.frame.close();
      break;
    }
    c.width = f.frame.displayWidth;
    c.height = f.frame.displayHeight;
    c.slot.push(f);
    draw(c, f.frame);
    const open = openFrames();
    maxOpen = Math.max(maxOpen, open);
    if (open > LEAK_LIMIT && !leakReported) {
      leakReported = true;
      scope.postMessage({ type: 'error', name, code: 'camera.frame_leak' });
    }
  }
  // Nguồn tự dừng mà main chưa yêu cầu đóng: camera bị rút hoặc track kết thúc.
  if (cams.get(name) === c) {
    c.slot.clear();
    scope.postMessage({ type: 'error', name, code: 'camera.disconnected' });
  }
}

async function closeCam(name: string): Promise<void> {
  const c = cams.get(name);
  if (!c) return;
  cams.delete(name);
  c.slot.clear();
  await c.source.close();
}

scope.addEventListener('message', (e) => {
  const m = e.data;
  switch (m.type) {
    case 'open': {
      void closeCam(m.config.name).then(async () => {
        const source =
          m.kind === 'usb' && m.stream
            ? new StreamCameraSource(m.config, m.stream)
            : new FakeCameraSource(m.config);
        const c: Cam = {
          source,
          slot: new FrameSlot<VideoFrame>(2),
          canvas: null,
          ctx: null,
          lastDraw: 0,
          width: m.config.width,
          height: m.config.height,
        };
        cams.set(m.config.name, c);
        await source.open();
        void pump(m.config.name, c);
      });
      break;
    }
    case 'preview': {
      const c = cams.get(m.name);
      if (!c) break;
      c.canvas = m.canvas;
      c.ctx = m.canvas ? m.canvas.getContext('2d') : null;
      c.lastDraw = 0;
      const latest = c.slot.latest();
      if (latest) draw(c, latest.frame);
      break;
    }
    case 'close':
      void closeCam(m.name);
      break;
    case 'recorder': {
      recorder?.close();
      const port = m.port;
      recorder = port;
      port.onmessage = (ev: MessageEvent<CameraTakeRequest>) => {
        if (ev.data.type === 'take') serveTake(port, ev.data);
      };
      break;
    }
    case 'policy-camera': {
      policyPort?.close();
      const port = m.port;
      policyPort = port;
      refusedReported.clear();
      port.onmessage = (ev: MessageEvent<CameraImageRequest>) => {
        if (ev.data.type === 'image') serveImage(port, ev.data);
      };
      break;
    }
  }
});

setInterval(() => {
  const cameras: Record<string, CameraReport> = {};
  for (const [name, c] of cams) {
    const s = c.source.stats();
    cameras[name] = {
      ...s,
      framesDropped: c.slot.droppedCount,
      state: c.source.state(),
      open: c.slot.open,
      width: c.width,
      height: c.height,
    };
  }
  scope.postMessage({ type: 'stats', cameras, openFrames: openFrames(), maxOpenFrames: maxOpen });
}, 1000);
