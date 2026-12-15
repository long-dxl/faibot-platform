// SPDX-License-Identifier: Apache-2.0
// Ảnh cho policy (C8 `image`): đổi RGBA sang RGB8 HWC, chọn khung mới nhất ≤ t mà không nhận quyền sở hữu
// (không đóng, không lấy khỏi slot, không đổi kết quả `take`), trần kích thước, `null` khi chưa có khung.
import { describe, expect, it } from 'vitest';
import { FrameSlot } from './frame-slot.ts';
import { MAX_POLICY_IMAGE_BYTES, rgbaToRgb8, serveImages, type ImageCam } from './image.ts';
import { takeFrames } from './take.ts';

class Frame {
  closed = 0;
  constructor(readonly id: number) {}
  close() {
    this.closed++;
  }
}

/** Bộ vẽ giả: mỗi điểm ảnh RGB = (id, x, y) để kiểm đúng khung và đúng cỡ. */
const render = (f: Frame, w: number, h: number): Uint8Array => {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const j = (y * w + x) * 4;
      rgba.set([f.id, x, y, 255], j);
    }
  return rgbaToRgb8(rgba, w * h);
};

function cam(...frames: [Frame, number][]): ImageCam<Frame> {
  const slot = new FrameSlot<Frame>(2);
  for (const [frame, tCaptureMs] of frames) slot.push({ frame, tCaptureMs });
  return { slot, streaming: true };
}

describe('rgbaToRgb8', () => {
  it('bỏ kênh alpha, giữ thứ tự R, G, B theo hàng rồi cột', () => {
    const rgba = Uint8ClampedArray.from([1, 2, 3, 255, 4, 5, 6, 0, 7, 8, 9, 128, 10, 11, 12, 1]);
    expect([...rgbaToRgb8(rgba, 4)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('độ dài sai thì ném lỗi', () => {
    expect(() => rgbaToRgb8(new Uint8ClampedArray(7), 2)).toThrow(RangeError);
  });

  it('640x480: đúng 921600 byte', () => {
    expect(rgbaToRgb8(new Uint8ClampedArray(640 * 480 * 4), 640 * 480)).toHaveLength(921600);
  });
});

describe('FrameSlot.peek', () => {
  it('trả khung mới nhất ≤ t, không đóng, không lấy khỏi slot', () => {
    const a = new Frame(1);
    const b = new Frame(2);
    const c = cam([a, 100], [b, 140]);
    expect(c.slot.peek(120)?.frame).toBe(a);
    expect(c.slot.peek(200)?.frame).toBe(b);
    expect(c.slot.peek(99)).toBeNull();
    expect(c.slot.open).toBe(2);
    expect(a.closed + b.closed).toBe(0);
  });
});

describe('serveImages (C8 image)', () => {
  it('trả RGB8 đúng cỡ đã xin, mốc chụp của khung gốc, data chuyển bằng transfer', () => {
    const cams = new Map([['up', cam([new Frame(7), 100], [new Frame(8), 150])]]);
    const r = serveImages(
      cams,
      { type: 'image', seq: 3, t: 120, cameras: [{ name: 'up', width: 4, height: 2 }] },
      render,
    );
    expect(r.reply.type).toBe('images');
    expect(r.reply.seq).toBe(3);
    const img = r.reply.images['up']!;
    expect(img.tCaptureMs).toBe(100);
    expect(img.image.width).toBe(4);
    expect(img.image.height).toBe(2);
    expect(img.image.data).toHaveLength(4 * 2 * 3);
    // Điểm ảnh (x=3, y=1) của khung 7.
    expect([...img.image.data.slice((1 * 4 + 3) * 3, (1 * 4 + 3) * 3 + 3)]).toEqual([7, 3, 1]);
    expect(r.transfer).toEqual([img.image.data.buffer]);
    expect(r.refused).toEqual([]);
  });

  it('không đổi kết quả take của recorder và không rò khung', () => {
    const a = new Frame(1);
    const b = new Frame(2);
    const c = cam([a, 100], [b, 140]);
    const cams = new Map([['up', c]]);
    serveImages(
      cams,
      { type: 'image', seq: 1, t: 200, cameras: [{ name: 'up', width: 2, height: 2 }] },
      render,
    );
    const t = takeFrames(new Map([['up', c.slot]]), {
      type: 'take',
      tick: 1,
      t: 200,
      cameras: ['up'],
    });
    expect(t.reply.frames['up']?.frame).toBe(b);
    expect(a.closed).toBe(1);
    expect(b.closed).toBe(0);
  });

  it('null khi camera chưa mở, chưa streaming, hoặc chưa có khung ≤ t; khoá đúng tên đã xin', () => {
    const off: ImageCam<Frame> = { ...cam([new Frame(1), 10]), streaming: false };
    const cams = new Map([
      ['up', cam([new Frame(1), 500])],
      ['side', off],
    ]);
    const r = serveImages(
      cams,
      {
        type: 'image',
        seq: 2,
        t: 100,
        cameras: [
          { name: 'up', width: 2, height: 2 },
          { name: 'side', width: 2, height: 2 },
          { name: 'wrist', width: 2, height: 2 },
        ],
      },
      render,
    );
    expect(r.reply.images).toEqual({ up: null, side: null, wrist: null });
    expect(r.transfer).toEqual([]);
  });

  it('vượt trần 1920x1080x3 hoặc cỡ không hợp lệ: null kèm lý do, không vẽ', () => {
    let drawn = 0;
    const cams = new Map([['up', cam([new Frame(1), 10])]]);
    const r = serveImages(
      cams,
      {
        type: 'image',
        seq: 4,
        t: 100,
        cameras: [
          { name: 'up', width: 1921, height: 1080 },
          { name: 'side', width: 0, height: 10 },
          { name: 'wrist', width: 2.5, height: 10 },
        ],
      },
      (f, w, h) => {
        drawn++;
        return render(f, w, h);
      },
    );
    expect(drawn).toBe(0);
    expect(r.reply.images).toEqual({ up: null, side: null, wrist: null });
    expect(r.refused.map((x) => [x.camera, x.reason])).toEqual([
      ['up', 'too_large'],
      ['side', 'bad_size'],
      ['wrist', 'bad_size'],
    ]);
    expect(1920 * 1080 * 3).toBe(MAX_POLICY_IMAGE_BYTES);
  });

  it('1920x1080 vừa đúng trần thì vẫn phục vụ', () => {
    const cams = new Map([['up', cam([new Frame(1), 10])]]);
    const r = serveImages(
      cams,
      { type: 'image', seq: 5, t: 100, cameras: [{ name: 'up', width: 1920, height: 1080 }] },
      (_f, w, h) => new Uint8Array(w * h * 3),
    );
    expect(r.reply.images['up']?.image.data).toHaveLength(MAX_POLICY_IMAGE_BYTES);
  });

  it('bộ vẽ lỗi hoặc trả sai độ dài: null kèm lý do render_failed', () => {
    const cams = new Map([['up', cam([new Frame(1), 10])]]);
    const spec = { name: 'up', width: 2, height: 2 };
    const thrown = serveImages(cams, { type: 'image', seq: 6, t: 100, cameras: [spec] }, () => {
      throw new Error('hỏng');
    });
    const short = serveImages(
      cams,
      { type: 'image', seq: 7, t: 100, cameras: [spec] },
      () => new Uint8Array(3),
    );
    for (const r of [thrown, short]) {
      expect(r.reply.images['up']).toBeNull();
      expect(r.refused[0]?.reason).toBe('render_failed');
    }
  });
});
