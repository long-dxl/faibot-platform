// SPDX-License-Identifier: Apache-2.0
// Giữ khung mới nhất của một camera và đóng khung đúng lúc (C8): mỗi khung chỉ có một chủ, ai giữ thì
// đóng đúng một lần. Slot giữ tối đa `capacity` khung gần nhất (mặc định 2) để tick lấy được khung
// mới nhất có `tCaptureMs` ≤ thời điểm tick; khung cũ hơn bị đóng ngay khi có khung mới đẩy ra.

/** Phần của `VideoFrame` slot cần (để test trong Node bằng khung giả). */
export interface Closable {
  close(): void;
}

/** Một khung đã đọc kèm thời điểm chụp theo đồng hồ chung (ms). */
export interface Slotted<F extends Closable> {
  readonly frame: F;
  readonly tCaptureMs: number;
}

export class FrameSlot<F extends Closable> {
  private frames: Slotted<F>[] = [];
  private dropped = 0;

  constructor(private readonly capacity = 2) {
    if (capacity < 1) throw new RangeError('capacity ≥ 1');
  }

  /** Nhận quyền sở hữu khung mới; khung cũ nhất bị đóng nếu vượt sức chứa. */
  push(f: Slotted<F>): void {
    this.frames.push(f);
    while (this.frames.length > this.capacity) {
      this.frames.shift()?.frame.close();
      this.dropped++;
    }
  }

  /** Khung mới nhất (để vẽ xem trước); slot vẫn giữ quyền sở hữu. */
  latest(): Slotted<F> | null {
    return this.frames.at(-1) ?? null;
  }

  /**
   * Khung mới nhất có `tCaptureMs` ≤ `t`, không giao quyền sở hữu và không đóng khung nào (ảnh cho policy,
   * C8 `image`): slot vẫn là chủ, bên gọi chỉ được đọc khung đồng bộ rồi bỏ tham chiếu, không gọi `close`,
   * không giữ qua một `await` (khung có thể bị khung mới đẩy ra và đóng). Không có khung hợp lệ thì `null`;
   * khung đã giao cho recorder bằng `take` không còn trong slot.
   */
  peek(t: number): Slotted<F> | null {
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const f = this.frames[i]!;
      if (f.tCaptureMs <= t) return f;
    }
    return null;
  }

  /**
   * Lấy khung mới nhất có `tCaptureMs` ≤ `t` và giao quyền sở hữu cho bên gọi; mọi khung cũ hơn nó bị
   * đóng. Khung mới hơn `t` vẫn ở lại cho tick sau. Không có khung hợp lệ thì trả `null`.
   */
  take(t: number): Slotted<F> | null {
    let idx = -1;
    for (let i = 0; i < this.frames.length; i++) if (this.frames[i]!.tCaptureMs <= t) idx = i;
    if (idx < 0) return null;
    const picked = this.frames[idx]!;
    for (let i = 0; i < idx; i++) {
      this.frames[i]!.frame.close();
      this.dropped++;
    }
    this.frames = this.frames.slice(idx + 1);
    return picked;
  }

  /** Số khung slot đang giữ (chưa đóng). */
  get open(): number {
    return this.frames.length;
  }

  /** Số khung bị đóng mà không ai lấy. */
  get droppedCount(): number {
    return this.dropped;
  }

  /** Đóng mọi khung còn giữ; gọi nhiều lần không lỗi. */
  clear(): void {
    for (const f of this.frames) f.frame.close();
    this.frames = [];
  }
}
