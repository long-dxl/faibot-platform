// SPDX-License-Identifier: Apache-2.0
// Phục vụ `take` của recorder (C8, PLAN 3.7 mục 1): với mỗi camera được xin, giao khung mới nhất có
// `tCaptureMs ≤ t` cùng quyền sở hữu; `null` khi không có khung mới hơn khung đã giao. Khung cũ hơn khung
// được giao bị slot đóng ngay, nên camera.worker không giữ khung nào quá sức chứa của slot.
import type { CameraTakeReply, CameraTakeRequest, FrameEnvelope } from '@faibotic/contracts';
import type { Closable, FrameSlot } from './frame-slot.ts';

/** Phong bì khung với kiểu khung tham số hoá (để test trong Node bằng khung giả). */
export type Envelope<F> = Omit<FrameEnvelope, 'frame'> & { readonly frame: F };

/** Trả lời `take` cùng danh sách khung cần chuyển (transfer) theo thông điệp. */
export interface TakeResult<F> {
  readonly reply: Omit<CameraTakeReply, 'frames'> & {
    readonly frames: Readonly<Record<string, Envelope<F> | null>>;
  };
  readonly transfer: readonly F[];
}

/**
 * Lấy khung cho một tick. Camera không có trong `slots` (chưa mở, vừa đóng) cho `null`: recorder tự quyết
 * dùng lại khung trước hay bỏ episode theo ngưỡng độ lệch.
 */
export function takeFrames<F extends Closable>(
  slots: ReadonlyMap<string, FrameSlot<F>>,
  req: CameraTakeRequest,
): TakeResult<F> {
  const frames: Record<string, Envelope<F> | null> = {};
  const transfer: F[] = [];
  for (const name of req.cameras) {
    const got = slots.get(name)?.take(req.t) ?? null;
    if (got === null) {
      frames[name] = null;
      continue;
    }
    frames[name] = { frame: got.frame, camera: name, tick: req.tick, tCaptureMs: got.tCaptureMs };
    transfer.push(got.frame);
  }
  return { reply: { type: 'taken', tick: req.tick, frames }, transfer };
}
