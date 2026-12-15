// SPDX-License-Identifier: Apache-2.0
// Cổng camera phía control.worker (C8 `CameraImageRequest`/`CameraImageReply`, PLAN 3.12 mục 1): xin ảnh theo
// `seq`, kiểm đủ camera và đúng cỡ đã xin, trả lời muộn sau khi huỷ bị bỏ, trần cỡ ảnh. Camera.worker giả nằm ở
// đầu kia một `MessageChannel` của Node.
import type { CameraImageReply, CameraImageRequest, PolicyCameraSpec } from '@faibotic/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_IMAGE_AGE_MS,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_FUTURE_MS,
  cameraPortSource,
  checkCameraReply,
} from '../src/rollout/index.ts';

const ports: MessagePort[] = [];
afterEach(() => {
  for (const p of ports.splice(0)) p.close();
});

const CAMS: readonly PolicyCameraSpec[] = [
  { name: 'front', width: 8, height: 6 },
  { name: 'wrist', width: 4, height: 2 },
];

type Serve = (req: CameraImageRequest) => CameraImageReply | null;

/** Camera.worker giả: trả lời theo `serve` (`null` là không trả lời), ghi lại yêu cầu. */
function rig(serve: Serve) {
  const c = new MessageChannel();
  ports.push(c.port1, c.port2);
  const seen: CameraImageRequest[] = [];
  c.port2.addEventListener('message', (ev: MessageEvent) => {
    const req = ev.data as CameraImageRequest;
    seen.push(req);
    const r = serve(req);
    if (r) {
      const transfer = Object.values(r.images).flatMap((x) => (x ? [x.image.data.buffer] : []));
      c.port2.postMessage(r, transfer as ArrayBuffer[]);
    }
  });
  c.port2.start();
  return { src: cameraPortSource(c.port1), seen, port2: c.port2 };
}

function reply(
  req: CameraImageRequest,
  override: Partial<Record<string, null | [number, number]>> = {},
  tCapture: Partial<Record<string, number>> = {},
) {
  const images: CameraImageReply['images'] = Object.fromEntries(
    req.cameras.map((c) => {
      const o = override[c.name];
      if (o === null) return [c.name, null];
      const [w, h] = o ?? [c.width, c.height];
      return [
        c.name,
        {
          image: { width: w, height: h, data: new Uint8Array(w * h * 3).fill(7) },
          tCaptureMs: tCapture[c.name] ?? req.t - 5,
        },
      ];
    }),
  );
  return { type: 'images' as const, seq: req.seq, images };
}

const ask = (src: ReturnType<typeof rig>['src'], signal = new AbortController().signal) =>
  src.images({ tick: 3, tMs: 1_000, cameras: CAMS, signal });

describe('cổng camera (control.worker)', () => {
  it('gửi image { seq, t, cameras }, nhận đúng ảnh RGB8 đã xin theo tên', async () => {
    const r = rig((req) => reply(req));
    const imgs = await ask(r.src);
    expect(r.seen[0]).toEqual({ type: 'image', seq: 1, t: 1_000, cameras: CAMS });
    expect(Object.keys(imgs).sort()).toEqual(['front', 'wrist']);
    expect(imgs['front']).toMatchObject({ width: 8, height: 6 });
    expect(imgs['front']!.data.length).toBe(8 * 6 * 3);
    r.src.close();
  });

  it('camera chưa có khung (null) hoặc sai cỡ: camera.disconnected', async () => {
    const a = rig((req) => reply(req, { wrist: null }));
    await expect(ask(a.src)).rejects.toMatchObject({ code: 'camera.disconnected' });
    const b = rig((req) => reply(req, { front: [6, 8] }));
    await expect(ask(b.src)).rejects.toMatchObject({ code: 'camera.disconnected' });
    a.src.close();
    b.src.close();
  });

  it('huỷ trước khi có trả lời: policy.aborted; trả lời muộn bị bỏ, lần xin sau vẫn đúng seq', async () => {
    let hold: CameraImageRequest | null = null;
    const r = rig((req) => {
      if (req.seq === 1) {
        hold = req;
        return null;
      }
      return reply(req);
    });
    const ctrl = new AbortController();
    const p = ask(r.src, ctrl.signal);
    await new Promise((res) => setTimeout(res, 5));
    ctrl.abort();
    await expect(p).rejects.toMatchObject({ error: { code: 'policy.aborted' } });
    r.port2.postMessage(reply(hold!));
    const ok = await ask(r.src);
    expect(ok['wrist']).toMatchObject({ width: 4, height: 2 });
    expect(r.seen.map((x) => x.seq)).toEqual([1, 2]);
    r.src.close();
  });

  it('close: lần chờ bị từ chối, lần xin sau cũng vậy', async () => {
    const r = rig(() => null);
    const p = ask(r.src);
    await new Promise((res) => setTimeout(res, 5));
    r.src.close();
    await expect(p).rejects.toMatchObject({ code: 'camera.disconnected' });
    await expect(ask(r.src)).rejects.toMatchObject({ code: 'camera.disconnected' });
  });

  it('checkCameraReply: ảnh vượt trần bị từ chối dù trùng cỡ đã xin', () => {
    const big = { name: 'big', width: 1921, height: 1080 };
    expect(big.width * big.height * 3).toBeGreaterThan(MAX_IMAGE_BYTES);
    const r: CameraImageReply = {
      type: 'images',
      seq: 1,
      images: {
        big: {
          image: { width: 1921, height: 1080, data: new Uint8Array(1921 * 1080 * 3) },
          tCaptureMs: 0,
        },
      },
    };
    expect(() => checkCameraReply([big], r, 0)).toThrow(
      expect.objectContaining({ code: 'camera.disconnected' }) as Error,
    );
  });

  it('khung cũ quá MAX_IMAGE_AGE_MS (camera đóng băng): camera.disconnected, reason stale', async () => {
    const a = rig((req) => reply(req, {}, { wrist: req.t - 3_600_000 }));
    await expect(ask(a.src)).rejects.toMatchObject({
      code: 'camera.disconnected',
      error: { detail: { camera: 'wrist', reason: 'stale' } },
    });
    const b = rig((req) => reply(req, {}, { front: req.t - MAX_IMAGE_AGE_MS - 1 }));
    await expect(ask(b.src)).rejects.toMatchObject({ code: 'camera.disconnected' });
    // Ngay biên: nhận.
    const c = rig((req) => reply(req, {}, { front: req.t - MAX_IMAGE_AGE_MS, wrist: req.t }));
    await expect(ask(c.src)).resolves.toHaveProperty('front');
    a.src.close();
    b.src.close();
    c.src.close();
  });

  it('khung có mốc sau mốc đã xin hoặc mốc không hữu hạn: camera.disconnected', async () => {
    const a = rig((req) => reply(req, {}, { front: req.t + 3_600_000 }));
    await expect(ask(a.src)).rejects.toMatchObject({
      code: 'camera.disconnected',
      error: { detail: { camera: 'front', reason: 'future' } },
    });
    const b = rig((req) => reply(req, {}, { wrist: req.t + MAX_IMAGE_FUTURE_MS + 1 }));
    await expect(ask(b.src)).rejects.toMatchObject({ code: 'camera.disconnected' });
    const c = rig((req) => reply(req, {}, { front: Number.NaN }));
    await expect(ask(c.src)).rejects.toMatchObject({ code: 'camera.disconnected' });
    const d = rig((req) => reply(req, {}, { wrist: req.t + MAX_IMAGE_FUTURE_MS }));
    await expect(ask(d.src)).resolves.toHaveProperty('wrist');
    for (const x of [a, b, c, d]) x.src.close();
  });
});
