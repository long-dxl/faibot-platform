// SPDX-License-Identifier: Apache-2.0
// Máy trạng thái phiên (C5): idle / calibrate / teleop / record / rollout / estopping / estopped / fault.
import type { ContractError, SessionState } from '@faibotic/contracts';
import { failure } from './errors.ts';

/**
 * Chuyển trạng thái hợp lệ. `calibrate` chỉ vào từ `idle`; khi đang `calibrate` thì mọi phiên khác bị
 * từ chối. `record` chỉ vào từ `teleop` (`startRecord`; `map` và `fps` chỉ có một nguồn là `startTeleop`), về
 * `teleop` khi dừng, bỏ episode hoặc bị bỏ (bóp nhịp, recorder lỗi), về `idle` khi `stop()`. `estopping` vào từ mọi trạng thái (kể cả `estopped`, `fault`: gọi lại dừng
 * khẩn) và chỉ ra `estopped` (mọi tay xác nhận) hoặc `fault` (`runtime.estop_incomplete`). `estopped` ra
 * bằng `reset` (về `idle`, hoặc `fault` khi reset không xác nhận được torque đã tắt).
 */
export const TRANSITIONS: Readonly<Record<SessionState, readonly SessionState[]>> = {
  idle: ['calibrate', 'teleop', 'rollout', 'estopping', 'fault'],
  calibrate: ['idle', 'estopping', 'fault'],
  teleop: ['idle', 'record', 'estopping', 'fault'],
  record: ['idle', 'teleop', 'estopping', 'fault'],
  rollout: ['idle', 'estopping', 'fault'],
  estopping: ['estopped', 'fault'],
  estopped: ['idle', 'estopping', 'fault'],
  fault: ['idle', 'estopping'],
};

/** Phiên có vòng lặp 30 Hz. */
export function isLoopState(s: SessionState): boolean {
  return s === 'teleop' || s === 'record' || s === 'rollout';
}

/** Giữ trạng thái và báo mỗi lần đổi. */
export class SessionMachine {
  private s: SessionState = 'idle';
  constructor(
    private readonly onChange: (s: SessionState, prev: SessionState, error?: ContractError) => void,
  ) {}

  get state(): SessionState {
    return this.s;
  }

  canEnter(next: SessionState): boolean {
    return TRANSITIONS[this.s].includes(next);
  }

  /** Đổi trạng thái (kèm lỗi nếu có); chuyển không hợp lệ thì ném `runtime.invalid_state`. */
  enter(next: SessionState, error?: ContractError): void {
    if (!this.canEnter(next)) {
      throw failure('runtime.invalid_state', `không chuyển được từ ${this.s} sang ${next}`, {
        from: this.s,
        to: next,
      });
    }
    const prev = this.s;
    this.s = next;
    if (prev !== next) this.onChange(next, prev, error);
  }

  /** Ném `runtime.invalid_state` nếu trạng thái hiện tại không nằm trong `allowed`. */
  require(allowed: readonly SessionState[], what: string): void {
    if (!allowed.includes(this.s)) {
      throw failure('runtime.invalid_state', `${what} không chạy được khi phiên đang ${this.s}`, {
        state: this.s,
      });
    }
  }
}
