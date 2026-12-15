// SPDX-License-Identifier: Apache-2.0
// Nguồn lệnh chuyển động từ bàn phím và gamepad của Studio (C5 `MotionCommand`, docs/M1-LITE-lerobot.md mục 6.3), tách
// khỏi DOM để test được bằng đồng hồ giả:
// - Deadman: bàn phím là chính phím lệnh đang giữ; gamepad là nút deadman riêng (LB). Còn giữ thì gửi lại mỗi
//   `resendMs` (50 ms), mỗi lệnh một số thứ tự tăng theo nguồn và hạn sống.
// - Nhả phím, mất tiêu điểm, tab ẩn, rút gamepad, thả deadman: gửi ngay một lệnh `deadman: false`. Mất `keyup` mà
//   không có sự kiện nào khác: lệnh vẫn gửi lại theo phím đang ghi nhận; nếu trang treo thì không còn lệnh nào tới,
//   watchdog của runtime cắt (và runtime đòi thả hết phím trước khi chạy lại).
// - Sau dừng khẩn: không gửi lệnh có deadman cho tới khi mọi phím và nút deadman đã thả rồi bấm lại.
import type { BaseVelocity, MotionCommand, MotionConfig, MotionSource } from '@faibotic/contracts';

/** Đồng hồ và hẹn giờ (thay được trong test). */
export interface MotionTimers {
  now(): number;
  every(ms: number, fn: () => void): () => void;
}

/** Trạng thái gamepad đã đọc theo bảng nút chuẩn (Web Gamepad API, `mapping: 'standard'`). */
export interface PadState {
  readonly buttons: readonly boolean[];
  readonly axes: readonly number[];
}

/** Nút của bảng chuẩn. */
export const PAD = {
  /** Nút deadman: cò vai trái (LB). */
  deadman: 4,
  /** Giữ để cần điều khiển lái khớp tay thay vì đế (RB). */
  armShift: 5,
  gripClose: 6,
  gripOpen: 7,
  rollDown: 2,
  rollUp: 1,
  speedUp: 12,
  speedDown: 13,
  liftUp: 14,
  liftDown: 15,
} as const;

/** Vùng chết của cần điều khiển. */
export const PAD_DEADZONE = 0.15;

/** Những gì nguồn lệnh được phép lái lúc này (theo mô tả tay và trạng thái runtime). */
export interface MotionEnable {
  readonly base: boolean;
  readonly lift: boolean;
  /** Jog khớp tay (chế độ không leader). */
  readonly jog: boolean;
}

export interface MotionInputOptions {
  readonly config: MotionConfig;
  /** Hạn sống mỗi lệnh, ms; ≤ watchdog của đế. */
  readonly ttlMs: number;
  readonly timers: MotionTimers;
  readonly send: (c: MotionCommand) => void;
  /** Khoá khớp tay theo thứ tự cho gamepad: pan, vai, khuỷu, gập cổ tay, xoay cổ tay, kẹp (tay đang jog). */
  readonly padJoints?: readonly string[];
  readonly enable?: MotionEnable;
  /** Gọi khi trạng thái hiển thị (mức tốc độ, chờ thả phím, nguồn đang giữ) đổi. */
  readonly onChange?: () => void;
}

type Src = Exclude<MotionSource, 'policy'>;

interface Wanted {
  readonly deadman: boolean;
  readonly base?: BaseVelocity;
  readonly liftMmPerS?: number;
  readonly joints?: Readonly<Record<string, number>>;
}

const STOP: Wanted = { deadman: false };

function dz(v: number | undefined): number {
  const x = v ?? 0;
  return Math.abs(x) < PAD_DEADZONE ? 0 : x;
}

/** Bỏ dấu của số 0 (`-0` → `0`) để lệnh 0 luôn so bằng nhau. */
const pos0 = (v: number): number => v + 0;

function same(a: Wanted, b: Wanted): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export class MotionInput {
  private config: MotionConfig;
  private enable: MotionEnable;
  private padJoints: readonly string[];
  private readonly keys = new Set<string>();
  private pad: PadState | null = null;
  private level = 0;
  /** Chờ thả hết phím và deadman sau dừng khẩn. */
  private latched = false;
  private readonly seq: Record<Src, number> = { keyboard: 0, gamepad: 0 };
  private readonly last: Record<Src, Wanted> = { keyboard: STOP, gamepad: STOP };
  private readonly timer: Record<Src, (() => void) | null> = { keyboard: null, gamepad: null };
  private disposed = false;

  constructor(private readonly o: MotionInputOptions) {
    this.config = o.config;
    this.enable = o.enable ?? { base: false, lift: false, jog: false };
    this.padJoints = o.padJoints ?? [];
  }

  /** Mức tốc độ đang chọn (0 là chậm nhất). */
  get speedLevel(): number {
    return this.level;
  }

  /** Đang chờ thả hết phím và nút deadman (sau dừng khẩn). */
  get awaitingRelease(): boolean {
    return this.latched;
  }

  /** Nguồn đang gửi lệnh có deadman. */
  get active(): readonly Src[] {
    return (['keyboard', 'gamepad'] as const).filter((s) => this.last[s].deadman);
  }

  /** Phím đang giữ (chữ thường), để hiện trên bảng phím. */
  get held(): ReadonlySet<string> {
    return this.keys;
  }

  /**
   * Khởi bộ đếm số thứ tự từ `MotionStatus.lastSeq` của runtime (control.worker sống lâu hơn trang: sau HMR hay mở lại
   * tab, số mới phải lớn hơn số runtime đã nhận).
   */
  syncSeq(last: Readonly<Partial<Record<MotionSource, number>>> | undefined): void {
    for (const s of ['keyboard', 'gamepad'] as const) {
      const v = last?.[s];
      if (v !== undefined && Number.isSafeInteger(v)) this.seq[s] = Math.max(this.seq[s], v + 1);
    }
  }

  setConfig(c: MotionConfig, enable: MotionEnable, padJoints: readonly string[] = []): void {
    this.config = c;
    this.enable = enable;
    this.padJoints = padJoints;
    this.level = Math.min(this.level, c.speedLevels.length - 1);
    // Phím jog cũ không còn trong bảng mới thì bỏ.
    for (const key of [...this.keys]) if (!this.isMotionKey(key)) this.keys.delete(key);
    this.update('keyboard');
    this.update('gamepad');
  }

  private isMotionKey(key: string): boolean {
    const m = this.config.keymap;
    if (
      this.enable.base &&
      [m.forward, m.backward, m.left, m.right, m.rotateLeft, m.rotateRight].includes(key)
    )
      return true;
    if (this.enable.lift && (key === m.liftUp || key === m.liftDown)) return true;
    return this.enable.jog && (this.config.jog ?? []).some((b) => b.key === key);
  }

  /** Phím xuống. Trả `true` khi phím thuộc bảng (nơi gọi chặn hành vi mặc định). */
  keyDown(raw: string, repeat = false): boolean {
    const key = raw.toLowerCase();
    const m = this.config.keymap;
    if (this.enable.base && (key === m.speedUp || key === m.speedDown)) {
      if (!repeat) this.changeLevel(key === m.speedUp ? 1 : -1);
      return true;
    }
    if (!this.isMotionKey(key)) return false;
    this.keys.add(key);
    this.update('keyboard');
    return true;
  }

  keyUp(raw: string): boolean {
    const key = raw.toLowerCase();
    const had = this.keys.delete(key);
    this.maybeUnlatch();
    this.update('keyboard');
    return had;
  }

  /** Cửa sổ mất tiêu điểm hoặc tab ẩn: coi như nhả mọi phím, gửi lệnh dừng ngay cho cả hai nguồn. */
  releaseAll(): void {
    this.keys.clear();
    this.pad = this.pad ? { buttons: [], axes: [] } : null;
    this.maybeUnlatch();
    this.forceStop('keyboard');
    this.forceStop('gamepad');
  }

  /** Gamepad rút ra: gửi lệnh dừng ngay. */
  gamepadGone(): void {
    this.pad = null;
    this.maybeUnlatch();
    this.forceStop('gamepad');
  }

  /** Trạng thái gamepad mới (gọi mỗi lần thăm dò). */
  gamepad(p: PadState): void {
    const prev = this.pad;
    this.pad = p;
    if (this.enable.base) {
      if (p.buttons[PAD.speedUp] && !prev?.buttons[PAD.speedUp]) this.changeLevel(1);
      if (p.buttons[PAD.speedDown] && !prev?.buttons[PAD.speedDown]) this.changeLevel(-1);
    }
    this.maybeUnlatch();
    this.update('gamepad');
  }

  /** Dừng khẩn (hoặc đặt lại): gửi dừng ngay, chờ thả hết rồi mới nhận lệnh. */
  estop(): void {
    this.latched = true;
    this.maybeUnlatch();
    this.forceStop('keyboard');
    this.forceStop('gamepad');
    this.o.onChange?.();
  }

  dispose(): void {
    this.forceStop('keyboard');
    this.forceStop('gamepad');
    this.disposed = true;
  }

  private changeLevel(d: 1 | -1): void {
    const n = Math.max(0, Math.min(this.config.speedLevels.length - 1, this.level + d));
    if (n === this.level) return;
    this.level = n;
    this.update('keyboard');
    this.update('gamepad');
    this.o.onChange?.();
  }

  private maybeUnlatch(): void {
    if (!this.latched) return;
    const padHeld = this.pad?.buttons[PAD.deadman] === true;
    if (this.keys.size === 0 && !padHeld) {
      this.latched = false;
      this.o.onChange?.();
    }
  }

  private wanted(src: Src): Wanted {
    if (this.latched) return STOP;
    const lvl = this.config.speedLevels[this.level]!;
    if (src === 'keyboard') {
      if (this.keys.size === 0) return STOP;
      const m = this.config.keymap;
      const h = (key: string) => (this.keys.has(key) ? 1 : 0);
      const out: { -readonly [K in keyof Wanted]: Wanted[K] } = { deadman: true };
      if (this.enable.base) {
        out.base = {
          x: (h(m.forward) - h(m.backward)) * lvl.linearMps,
          y: (h(m.left) - h(m.right)) * lvl.linearMps,
          theta: (h(m.rotateLeft) - h(m.rotateRight)) * lvl.angularDps,
        };
      }
      if (this.enable.lift) out.liftMmPerS = (h(m.liftUp) - h(m.liftDown)) * this.config.liftMmPerS;
      if (this.enable.jog) {
        const joints: Record<string, number> = {};
        for (const b of this.config.jog ?? []) {
          if (!this.keys.has(b.key)) continue;
          joints[b.joint] = (joints[b.joint] ?? 0) + b.direction * (this.config.jogUnitsPerS ?? 0);
        }
        if (Object.keys(joints).length > 0) out.joints = joints;
      }
      return out;
    }
    const p = this.pad;
    if (p === null || p.buttons[PAD.deadman] !== true) return STOP;
    const out: { -readonly [K in keyof Wanted]: Wanted[K] } = { deadman: true };
    const armMode = this.enable.jog && p.buttons[PAD.armShift] === true;
    if (this.enable.base) {
      out.base = armMode
        ? { x: 0, y: 0, theta: 0 }
        : {
            x: pos0(-dz(p.axes[1]) * lvl.linearMps),
            y: pos0(-dz(p.axes[0]) * lvl.linearMps),
            theta: pos0(-dz(p.axes[2]) * lvl.angularDps),
          };
    }
    if (this.enable.lift) {
      const b = (i: number) => (p.buttons[i] ? 1 : 0);
      out.liftMmPerS = (b(PAD.liftUp) - b(PAD.liftDown)) * this.config.liftMmPerS;
    }
    if (armMode) {
      const u = this.config.jogUnitsPerS ?? 0;
      const b = (i: number) => (p.buttons[i] ? 1 : 0);
      const v = [
        dz(p.axes[0]),
        pos0(-dz(p.axes[1])),
        pos0(-dz(p.axes[3])),
        dz(p.axes[2]),
        b(PAD.rollUp) - b(PAD.rollDown),
        b(PAD.gripOpen) - b(PAD.gripClose),
      ];
      const joints: Record<string, number> = {};
      this.padJoints.forEach((j, i) => {
        const s = v[i] ?? 0;
        if (s !== 0) joints[j] = s * u;
      });
      if (Object.keys(joints).length > 0) out.joints = joints;
    }
    return out;
  }

  private command(src: Src, w: Wanted): MotionCommand {
    const c: MotionCommand = {
      source: src,
      seq: this.seq[src]++,
      t: this.o.timers.now(),
      ttlMs: this.o.ttlMs,
      deadman: w.deadman,
      ...(w.base ? { base: w.base } : {}),
      ...(w.liftMmPerS !== undefined ? { liftMmPerS: w.liftMmPerS } : {}),
      ...(w.joints ? { joints: w.joints } : {}),
    };
    return c;
  }

  private emit(src: Src, w: Wanted): void {
    if (this.disposed) return;
    this.o.send(this.command(src, w));
  }

  /** Gửi dừng ngay cho một nguồn, kể cả khi nó chưa từng giữ (an toàn hơn thiếu). */
  private forceStop(src: Src): void {
    this.timer[src]?.();
    this.timer[src] = null;
    const was = this.last[src].deadman;
    this.last[src] = STOP;
    this.emit(src, STOP);
    if (was) this.o.onChange?.();
  }

  private update(src: Src): void {
    const w = this.wanted(src);
    const prev = this.last[src];
    if (!w.deadman) {
      if (prev.deadman) this.forceStop(src);
      return;
    }
    if (same(w, prev) && this.timer[src] !== null) return;
    this.last[src] = w;
    this.emit(src, w);
    if (this.timer[src] === null) {
      this.timer[src] = this.o.timers.every(this.config.resendMs, () => {
        const cur = this.last[src];
        if (cur.deadman) this.emit(src, cur);
      });
    }
    if (!prev.deadman) this.o.onChange?.();
  }
}
