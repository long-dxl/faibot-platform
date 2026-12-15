// SPDX-License-Identifier: Apache-2.0
// Mutex thiết bị: mỗi tay một khoá, để vòng 30 Hz, calibrate, chẩn đoán, bật/tắt torque và dừng khẩn
// không chen gói tin của nhau trên cùng một bus.

/** Khoá bất đồng bộ, vào theo thứ tự (FIFO). */
export class Mutex {
  private held = false;
  private readonly waiters: (() => void)[] = [];

  /** Đang có người giữ khoá hoặc đang có người xếp hàng. */
  get locked(): boolean {
    return this.held || this.waiters.length > 0;
  }

  private acquire(): Promise<void> {
    if (!this.held) {
      this.held = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.held = false;
  }

  /** Chờ tới lượt rồi chạy `fn`; khoá được trả kể cả khi `fn` ném lỗi. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  /**
   * Chạy `fn` chỉ khi khoá đang trống; khác thì trả `null` ngay, không xếp hàng. Vòng 30 Hz dùng cách này:
   * lệnh cũ chưa xong (bus treo) thì bỏ lượt, không dồn lệnh.
   */
  tryRun<T>(fn: () => Promise<T>): Promise<T> | null {
    if (this.locked) return null;
    return this.run(fn);
  }
}
