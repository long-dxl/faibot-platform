// SPDX-License-Identifier: Apache-2.0
// Chèn lỗi cho e2e edge case (Tầng 1b, mã EC.*) trên Studio với robot ảo. Chỉ kiểm thứ tự sự kiện và câu báo ở tầng
// này; ngưỡng thời gian kiểm ở rig đồng hồ ảo (packages/runtime/test/ec). Hướng dẫn: packages/runtime/test/ec/README.md.
// - rút USB ảo, lỗi servo giả: qua màn Kiểm tra (đường người dùng thật của robot ảo);
// - camera rớt khung, camera mất: bọc `MediaStreamTrackProcessor` ở main thread (camera nguồn "usb", tức camera giả
//   của Chrome), cài trước khi trang tải bằng `installCameraControl`;
// - đầy ổ: bọc `navigator.storage.estimate` và lệnh ghi OPFS ở trang và mọi worker (`installStorageControl`);
// - ngủ, đổi tab: CDP `Page.setWebLifecycleState`, `Emulation.setFocusEmulationEnabled`, `visibilitychange`;
// - mất mạng: `context.setOffline`, cắt yêu cầu thứ n theo mẫu URL;
// - reload giữa episode, hai trang cùng mở;
// - đo heap trang và heap từng dedicated worker qua CDP (`WorkerHeapProbe`).
import {
  expect,
  type BrowserContext,
  type CDPSession,
  type Page,
  type Worker,
} from '@playwright/test';
import { EC } from '../../../../tooling/ec/index.ts';
import { goScreen } from '../helpers.ts';

export { EC, ec } from '../../../../tooling/ec/index.ts';

// ---------- robot ảo ----------

/** Lỗi giả của robot ảo (ô "Giả lập lỗi" ở màn Kiểm tra). */
export type VirtualFault =
  'none' | 'disconnect' | 'overheat' | 'low_voltage' | 'motor_missing' | 'stuck_joint';

/**
 * Đặt lỗi giả cho tay ảo qua màn Kiểm tra rồi quay lại màn `back` (nếu có). Đổi màn bằng thanh bên nên worker, phiên
 * teleop và phiên ghi vẫn chạy.
 */
export async function virtualFault(
  page: Page,
  role: 'leader' | 'follower',
  fault: VirtualFault,
  back?: string,
): Promise<void> {
  await goScreen(page, 'Kiểm tra');
  await page
    .getByRole('radio', { name: role === 'leader' ? 'Tay leader' : 'Tay follower' })
    .check();
  await page.getByLabel('Giả lập lỗi (robot ảo)').selectOption(fault);
  if (back) await goScreen(page, back);
}

/** Rút USB ảo của một tay (EC.P.1, EC.P.2). */
export function unplugUsb(page: Page, role: 'leader' | 'follower', back?: string): Promise<void> {
  return virtualFault(page, role, 'disconnect', back);
}

// ---------- camera ----------

interface CameraCtl {
  frozen: boolean;
  frozenUntil: number;
  dropEvery: number;
  seen: number;
  dropped: number;
  tracks: MediaStreamTrack[];
}

/**
 * Cài bộ điều khiển camera (gọi trước `page.goto`). Bọc `MediaStreamTrackProcessor`: luồng khung đi qua một
 * `TransformStream` có thể đóng băng (bỏ khung), bỏ 1 trên n khung, hay ngắt hẳn camera (dừng track và phát `ended`
 * như rút cáp). Chỉ tác động camera nguồn "usb" (camera giả của Chrome); camera ảo của sim chạy trong worker.
 */
export async function installCameraControl(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const g = globalThis as unknown as {
      MediaStreamTrackProcessor?: new (o: { track: MediaStreamTrack }) => {
        readable: ReadableStream;
      };
      __ecCamera?: CameraCtl;
    };
    const Orig = g.MediaStreamTrackProcessor;
    if (Orig === undefined) return;
    const ctl: CameraCtl = {
      frozen: false,
      frozenUntil: 0,
      dropEvery: 0,
      seen: 0,
      dropped: 0,
      tracks: [],
    };
    g.__ecCamera = ctl;
    class Wrapped {
      readonly readable: ReadableStream;
      constructor(o: { track: MediaStreamTrack }) {
        ctl.tracks.push(o.track);
        const src = new Orig!(o).readable;
        this.readable = src.pipeThrough(
          new TransformStream<VideoFrame, VideoFrame>(
            {
              transform(f, c) {
                ctl.seen++;
                const drop =
                  ctl.frozen ||
                  performance.now() < ctl.frozenUntil ||
                  (ctl.dropEvery > 0 && ctl.seen % ctl.dropEvery === 0);
                if (drop) {
                  ctl.dropped++;
                  f.close();
                  return;
                }
                c.enqueue(f);
              },
            },
            // Hàng đợi rộng hơn mặc định (1): luồng bị chuyển sang worker, chờ từng khung qua hai đầu làm tụt fps.
            { highWaterMark: 8 },
            { highWaterMark: 8 },
          ),
        );
      }
    }
    g.MediaStreamTrackProcessor = Wrapped;
  });
}

/** Đóng băng camera (bỏ mọi khung) trong `ms`, hoặc tới khi `cameraResume` nếu không truyền `ms` (EC.P.3). */
export async function cameraFreeze(page: Page, ms?: number): Promise<void> {
  await page.evaluate((ms) => {
    const c = (globalThis as unknown as { __ecCamera?: CameraCtl }).__ecCamera;
    if (!c) throw new Error('chưa cài installCameraControl');
    if (ms === undefined) c.frozen = true;
    else c.frozenUntil = performance.now() + ms;
  }, ms);
}

export async function cameraResume(page: Page): Promise<void> {
  await page.evaluate(() => {
    const c = (globalThis as unknown as { __ecCamera?: CameraCtl }).__ecCamera;
    if (c) {
      c.frozen = false;
      c.frozenUntil = 0;
      c.dropEvery = 0;
    }
  });
}

/** Bỏ 1 trên `n` khung (rớt khung lẻ); `n = 0` thôi bỏ. */
export async function cameraDropEvery(page: Page, n: number): Promise<void> {
  await page.evaluate((n) => {
    const c = (globalThis as unknown as { __ecCamera?: CameraCtl }).__ecCamera;
    if (!c) throw new Error('chưa cài installCameraControl');
    c.dropEvery = n;
  }, n);
}

/**
 * Camera mất hẳn (EC.P.4): dừng track nguồn và phát `ended` như khi rút cáp (track dừng từ phía trang không tự phát
 * `ended`). `index` vắng: mọi camera.
 */
export async function cameraDisconnect(page: Page, index?: number): Promise<number> {
  return page.evaluate((index) => {
    const c = (globalThis as unknown as { __ecCamera?: CameraCtl }).__ecCamera;
    if (!c) throw new Error('chưa cài installCameraControl');
    const list = index === undefined ? c.tracks : c.tracks.slice(index, index + 1);
    for (const t of list) {
      t.stop();
      t.dispatchEvent(new Event('ended'));
    }
    return list.length;
  }, index);
}

/** Số khung camera đã thấy và đã bỏ (để test kiểm chèn lỗi có hiệu lực). */
export async function cameraStats(page: Page): Promise<{ seen: number; dropped: number }> {
  return page.evaluate(() => {
    const c = (globalThis as unknown as { __ecCamera?: CameraCtl }).__ecCamera;
    return { seen: c?.seen ?? 0, dropped: c?.dropped ?? 0 };
  });
}

// ---------- kho (OPFS) ----------

/** Trạng thái kho giả trong mỗi ngữ cảnh (trang, worker). */
interface StorageCtl {
  /** Số byte còn ghi được; `null`: không giới hạn. */
  left: number | null;
  /** Số lần ghi bị từ chối. */
  refused: number;
  /** Dung lượng báo cho `estimate`. */
  quota: number | null;
}

/** Hàm cài chạy trong trang và trong worker (phải tự chứa, không dùng biến ngoài). */
function storagePatch([left, quota]: readonly [number | null, number | null]): void {
  const g = globalThis as unknown as {
    __ecStorage?: StorageCtl;
    FileSystemSyncAccessHandle?: { prototype: { write: (b: BufferSource, o?: unknown) => number } };
    FileSystemWritableFileStream?: { prototype: { write: (d: unknown) => Promise<void> } };
    navigator: { storage?: { estimate: () => Promise<{ usage?: number; quota?: number }> } };
  };
  if (g.__ecStorage) {
    g.__ecStorage.left = left;
    g.__ecStorage.quota = quota;
    return;
  }
  const ctl: StorageCtl = { left, refused: 0, quota };
  g.__ecStorage = ctl;
  const size = (d: unknown): number => {
    if (d instanceof ArrayBuffer) return d.byteLength;
    if (ArrayBuffer.isView(d)) return d.byteLength;
    if (d instanceof Blob) return d.size;
    if (typeof d === 'string') return d.length;
    if (d && typeof d === 'object' && 'data' in d) return size(d.data);
    return 0;
  };
  const spend = (n: number) => {
    if (ctl.left === null) return;
    if (n > ctl.left) {
      ctl.refused++;
      throw new DOMException('Kho đầy (giả lập)', 'QuotaExceededError');
    }
    ctl.left -= n;
  };
  const sync = g.FileSystemSyncAccessHandle?.prototype;
  if (sync) {
    const w = sync.write;
    sync.write = function (this: unknown, b: BufferSource, o?: unknown) {
      spend(size(b));
      return w.call(this, b, o);
    };
  }
  const ws = g.FileSystemWritableFileStream?.prototype;
  if (ws) {
    const w = ws.write;
    ws.write = function (this: unknown, d: unknown) {
      try {
        spend(size(d));
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
      return w.call(this, d);
    };
  }
  const st = g.navigator.storage;
  if (st) {
    const est = st.estimate.bind(st);
    st.estimate = async () => {
      const r = await est();
      if (ctl.left === null) return r;
      const q = ctl.quota ?? r.quota ?? 0;
      return { ...r, quota: q, usage: Math.max(0, q - ctl.left) };
    };
  }
}

/**
 * Giới hạn kho (EC.P.5): từ giờ chỉ ghi được thêm `bytesLeft` byte trong OPFS (trang và mọi worker hiện có và worker
 * tạo sau đó); vượt thì lệnh ghi ném `QuotaExceededError`, `navigator.storage.estimate` báo còn đúng chừng đó.
 * `bytesLeft = null`: bỏ giới hạn. Trả hàm đếm số lần ghi bị từ chối (tổng các ngữ cảnh).
 */
export async function storageQuota(
  page: Page,
  bytesLeft: number | null,
  quota: number | null = null,
): Promise<() => Promise<number>> {
  const arg = [bytesLeft, quota] as const;
  await Promise.all([
    page.evaluate(storagePatch, arg),
    ...page.workers().map((w) => w.evaluate(storagePatch, arg)),
  ]);
  const onWorker = (w: Worker) => void w.evaluate(storagePatch, arg).catch(() => undefined);
  page.on('worker', onWorker);
  return async () => {
    const read = () =>
      (globalThis as unknown as { __ecStorage?: StorageCtl }).__ecStorage?.refused ?? 0;
    const counts = await Promise.all([
      page.evaluate(read).catch(() => 0),
      ...page.workers().map((w) => w.evaluate(read).catch(() => 0)),
    ]);
    return counts.reduce((a, b) => a + b, 0);
  };
}

// ---------- vòng đời tab ----------

/** Giả tab bị ẩn (`visibilityState = hidden`, phát `visibilitychange`), hoặc hiện lại (EC.P.6). */
export async function setTabHidden(page: Page, hidden: boolean): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: !hidden });
  await cdp.detach();
  await page.evaluate((hidden) => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (hidden ? 'hidden' : 'visible'),
    });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

/**
 * Đóng băng trang (như máy ngủ hay trình duyệt đóng băng tab nền) trong `ms` rồi mở lại: mọi timer, worker của trang
 * đứng yên trong lúc đó (CDP `Page.setWebLifecycleState`).
 */
export async function freezePage(page: Page, ms: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
  await new Promise((r) => setTimeout(r, ms));
  await cdp.send('Page.setWebLifecycleState', { state: 'active' });
  await cdp.detach();
}

// ---------- mạng ----------

/** Mất mạng hoặc có mạng lại cho cả context (EC.P.7, EC.P.8). */
export function setOffline(context: BrowserContext, offline: boolean): Promise<void> {
  return context.setOffline(offline);
}

/**
 * Cho `passes` yêu cầu khớp `url` đi qua rồi cắt mọi yêu cầu sau đó (như rớt mạng giữa chừng); `offline` thì kèm
 * `context.setOffline(true)` ngay lúc cắt. Trả hàm gỡ và bộ đếm.
 */
export async function cutAfter(
  page: Page,
  url: string | RegExp,
  passes: number,
  o: { offline?: boolean } = {},
): Promise<{ readonly seen: () => number; restore: () => Promise<void> }> {
  let n = 0;
  const handler: Parameters<Page['route']>[1] = async (route) => {
    n++;
    if (n <= passes) return route.fallback();
    if (o.offline && n === passes + 1) await page.context().setOffline(true);
    return route.abort('internetdisconnected');
  };
  await page.route(url, handler);
  return {
    seen: () => n,
    restore: async () => {
      await page.unroute(url, handler);
      if (o.offline) await page.context().setOffline(false);
    },
  };
}

// ---------- reload, hai trang ----------

/** Reload khi đang ghi (EC.P.13): chờ pha `recording` rồi tải lại trang. */
export async function reloadWhileRecording(page: Page): Promise<void> {
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'recording');
  await page.reload();
}

/** Trang thứ hai cùng context (cùng origin, cùng OPFS, cùng quyền cổng) để thử hai tab (EC.P.12). */
export async function secondPage(context: BrowserContext, path = '/thiet-bi'): Promise<Page> {
  const p = await context.newPage();
  await p.goto(path);
  return p;
}

// ---------- đo bộ nhớ ----------

/** Heap JS của trang sau khi ép GC (byte), như camera.spec. */
export async function pageHeap(page: Page): Promise<number> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('Performance.enable');
    const { metrics } = await cdp.send('Performance.getMetrics');
    return metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0;
  } finally {
    await cdp.detach();
  }
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/**
 * Đo heap từng dedicated worker của trang (EDGE-CASES mục 3.3): phiên CDP của trang bật `Target.setAutoAttach`
 * (không flatten), gửi lệnh tới phiên của từng worker bằng `Target.sendMessageToTarget`: `HeapProfiler.collectGarbage`
 * rồi `Runtime.getHeapUsage`. Worker tạo sau `open` cũng được gắn.
 */
export class WorkerHeapProbe {
  private readonly workers = new Map<string, string>();
  private readonly pending = new Map<number, Pending>();
  private id = 0;

  private constructor(private readonly cdp: CDPSession) {}

  static async open(page: Page): Promise<WorkerHeapProbe> {
    const cdp = await page.context().newCDPSession(page);
    const p = new WorkerHeapProbe(cdp);
    cdp.on('Target.attachedToTarget', (e) => {
      if (e.targetInfo.type === 'worker') p.workers.set(e.sessionId, e.targetInfo.url);
    });
    cdp.on('Target.detachedFromTarget', (e) => {
      if (e.sessionId) p.workers.delete(e.sessionId);
    });
    cdp.on('Target.receivedMessageFromTarget', (e) => {
      const m = JSON.parse(e.message) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (m.id === undefined) return;
      const w = p.pending.get(m.id);
      if (!w) return;
      p.pending.delete(m.id);
      if (m.error) w.reject(new Error(m.error.message));
      else w.resolve(m.result);
    });
    await cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: false,
    });
    return p;
  }

  private call<T>(sessionId: string, method: string, params: object = {}): Promise<T> {
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.cdp
        .send('Target.sendMessageToTarget', {
          sessionId,
          message: JSON.stringify({ id, method, params }),
        })
        .catch(reject);
    });
  }

  /** URL các worker đang gắn. */
  urls(): string[] {
    return [...this.workers.values()];
  }

  /** Heap đã dùng (byte) của từng worker sau GC, theo URL (tên file worker trong bản build). */
  async sample(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const [sid, url] of this.workers) {
      await this.call(sid, 'HeapProfiler.collectGarbage');
      const r = await this.call<{ usedSize: number }>(sid, 'Runtime.getHeapUsage');
      const name = url.split('/').pop() ?? url;
      out[name] = (out[name] ?? 0) + r.usedSize;
    }
    return out;
  }

  async close(): Promise<void> {
    for (const p of this.pending.values()) p.reject(new Error('WorkerHeapProbe đã đóng'));
    this.pending.clear();
    await this.cdp.detach().catch(() => undefined);
  }
}

// ---------- đối chứng đồng hồ thật ----------

/** p50, p95, max của các mẫu (ms). */
export function percentiles(ms: readonly number[]): { p50: number; p95: number; max: number } {
  const s = [...ms].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] ?? Number.NaN;
  return { p50: at(0.5), p95: at(0.95), max: s.at(-1) ?? Number.NaN };
}

/**
 * Đo đồng hồ thật từ lúc chèn lỗi tới lúc `until` thoả (ví dụ chữ "Có lỗi" hiện ra), theo `performance.now()` của
 * tiến trình test. Chỉ để ghi báo cáo đêm và cảnh báo khi p95 > `EC.realClockWarnP95Ms`; không dùng làm cổng PR.
 */
export async function timeToUi(
  inject: () => Promise<void>,
  until: () => Promise<void>,
): Promise<number> {
  const t0 = performance.now();
  await inject();
  await until();
  return performance.now() - t0;
}

/** In một dòng đối chứng đồng hồ thật (không assert). */
export function reportRealClock(id: string, samples: readonly number[]): string {
  const p = percentiles(samples);
  const warn = p.p95 > EC.realClockWarnP95Ms ? ` CẢNH BÁO p95 > ${EC.realClockWarnP95Ms} ms` : '';
  return `${id} đồng hồ thật (${samples.length} mẫu): p50 ${p.p50.toFixed(0)} ms, p95 ${p.p95.toFixed(0)} ms, max ${p.max.toFixed(0)} ms${warn}`;
}
