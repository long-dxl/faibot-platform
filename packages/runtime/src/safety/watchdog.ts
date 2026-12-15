// SPDX-License-Identifier: Apache-2.0
// Watchdog lệnh: không có lệnh mới tới follower trong `timeoutMs` thì giữ vị trí.

/**
 * Được "cho ăn" mỗi khi một lệnh mới tới được follower. Vòng lặp hỏi theo tick, nên `expired` nhận thêm
 * `horizonMs` (tới hạn tick sau cộng thời hạn đọc và ghi lệnh giữ): trip sớm để việc giữ vị trí xong
 * trước mốc `timeoutMs`, không phải muộn tới `timeoutMs + chu kỳ`.
 */
export class Watchdog {
  private lastFed: number;
  constructor(
    private timeoutMs: number,
    now: number,
  ) {
    this.lastFed = now;
  }

  setTimeout(ms: number): void {
    this.timeoutMs = ms;
  }

  get timeout(): number {
    return this.timeoutMs;
  }

  /** Lần cuối có lệnh mới. */
  get lastFedAt(): number {
    return this.lastFed;
  }

  feed(now: number): void {
    this.lastFed = now;
  }

  /** Đã quá hạn, hoặc sẽ quá hạn trước tick kế tiếp (`now + horizonMs`). */
  expired(now: number, horizonMs = 0): boolean {
    return now + horizonMs >= this.lastFed + this.timeoutMs;
  }
}
