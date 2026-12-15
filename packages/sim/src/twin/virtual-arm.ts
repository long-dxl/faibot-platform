// SPDX-License-Identifier: Apache-2.0
// VirtualArm: digital twin của một tay SO-101 (leader hoặc follower). Sáu servo ảo của `VirtualStsBus` nối
// với mô hình `@faibotic/kinematics`: vị trí cơ học của servo là góc khớp của mô hình, có chặn cơ khí theo
// biên khớp. Bus của tay là một `SerialPeer` (C1): bọc bằng `FakeSerialTransport` rồi đưa cho plugin
// `so101_leader`/`so101_follower` như cổng USB thật, nên calibrate, kiểm tra, teleop đi đúng đường HAL.
//
// Quy ước cơ khí (ước lượng, chưa đo; chỉnh khi đo kit ở GĐ7): vị trí cơ học (bước encoder) của khớp i là
// `zero[i] + q[i] · 4096 / 2π`, cùng chiều với mô hình. `zero` là độ lệch lắp ráp, mỗi tay một bộ (mặc định
// rút theo seed trong ±150 bước quanh 2048), nên calibration của hai tay khác nhau như kit thật.
import type { ArmRole, LeRobotCalibration, MotorCalibration } from '@faibotic/contracts';
import { NJ, SO101_MOTORS, fk, type Pose as BodyPose } from '@faibotic/kinematics';
import { ManualClock, type Clock } from '../clock.ts';
import { mulberry32 } from '../tabletop/scene.ts';
import { VirtualStsBus, type VbusRequest, type VirtualStsBusOptions } from '../vbus/bus.ts';
import {
  JOINT_LIMITS,
  centerPose,
  clampPose,
  compileMotion,
  type ArmMotion,
  type CompiledMotion,
} from './motion.ts';

/** Bước encoder mỗi radian (STS3215: 4096 bước một vòng). */
export const STEPS_PER_RAD = 4096 / (2 * Math.PI);

/** Khớp quay đủ vòng của SO-101 (LeRobot không ghi biên độ, lấy 0–4095). */
const FULL_TURN = 'wrist_roll';
const HALF = 2047; // set_half_turn_homings: Present − trunc(4095 / 2)
const MAX_RES = 4095;

/** Calibration sẵn trên servo lúc tạo tay ảo. */
export type VirtualArmCalibration =
  /** Như servo mới xuất xưởng hoặc sau `reset_calibration`: offset 0, giới hạn 0–4095. Phải calibrate. */
  | 'factory'
  /** Như kit đã calibrate đúng (`twinCalibration`), ghi cả vào bản lưu EEPROM. */
  | 'twin'
  /** Calibration cho trước (ví dụ file LeRobot của lab), ghi vào thanh ghi và bản lưu EEPROM. */
  | LeRobotCalibration;

/** Tuỳ chọn tạo tay ảo. */
export interface VirtualArmOptions {
  readonly role: ArmRole;
  /** Đồng hồ (dùng chung cho mọi tay của một bộ); mặc định đồng hồ giả. */
  readonly clock?: Clock;
  /** Seed cho độ lệch lắp ráp mặc định và RNG của bus (lỗi giả). Mặc định 1. */
  readonly seed?: number;
  /** Độ lệch lắp ráp: vị trí cơ học (bước) ứng với góc 0 của từng khớp. */
  readonly zero?: readonly number[];
  /** Tư thế ban đầu (radian, thứ tự `SO101_MOTORS`); mặc định tư thế giữa (`centerPose`). */
  readonly pose?: readonly number[];
  /** Chặn cơ khí theo biên khớp của mô hình, mặc định `true`; `false` cho kịch bản vị trí thô ngoài biên mô hình. */
  readonly stops?: boolean;
  /** Mặc định `'factory'`. */
  readonly calibration?: VirtualArmCalibration;
  /** Tuỳ chọn chuyển cho bus ảo (lỗi giả, chia đoạn, động học, `timing`...). `wireLimit` mặc định 4096. */
  readonly bus?: Omit<VirtualStsBusOptions, 'ids' | 'clock' | 'servo' | 'onRequest'>;
  /** Gọi với mỗi gói lệnh, sau khi tay ảo cập nhật tư thế người cầm (kịch bản test, log QA). */
  readonly onRequest?: (req: VbusRequest, bus: VirtualStsBus) => void;
}

/** Độ lệch lắp ráp mặc định theo vai trò và seed (±150 bước quanh 2048). */
export function defaultZero(role: ArmRole, seed = 1): number[] {
  const rng = mulberry32((seed >>> 0) * 2 + (role === 'leader' ? 0 : 1) || 1);
  return SO101_MOTORS.map(() => 2048 + Math.round((rng() - 0.5) * 300));
}

const wrap = (v: number) => ((Math.round(v) % 4096) + 4096) % 4096;

/**
 * Calibration mà quy trình calibrate của LeRobot 0.6.1 cho ra trên tay ảo có độ lệch `zero`, khi người dùng
 * đặt tay ở `centerPose()` rồi quét mỗi khớp hết biên (`ArmMotion` `sweep`). Với calibration này, độ
 * của LeRobot xấp xỉ góc mô hình (sai lệch do 360/4095 so với 2π/4096 và làm tròn ≤ 0,2°).
 */
export function twinCalibration(zero: readonly number[]): LeRobotCalibration {
  const center = centerPose();
  const out: Record<string, MotorCalibration> = {};
  SO101_MOTORS.forEach((name, i) => {
    const j = JOINT_LIMITS[i]!;
    const z = zero[i]!;
    const homing = wrap(z + center[i]! * STEPS_PER_RAD) - HALF;
    const full = name === FULL_TURN;
    out[name] = {
      id: i + 1,
      drive_mode: 0,
      homing_offset: homing,
      range_min: full ? 0 : wrap(z + j.lo * STEPS_PER_RAD - homing),
      range_max: full ? MAX_RES : wrap(z + j.hi * STEPS_PER_RAD - homing),
    };
  });
  return out;
}

/** Digital twin một tay SO-101. */
export class VirtualArm {
  readonly role: ArmRole;
  readonly clock: Clock;
  /** Bus servo ảo của tay: `SerialPeer` cho `FakeSerialTransport`. */
  readonly bus: VirtualStsBus;
  /** Độ lệch lắp ráp (bước) theo thứ tự `SO101_MOTORS`. */
  readonly zero: readonly number[];
  private motion: CompiledMotion | null = null;
  private motionStart = 0;
  private motionSpec: ArmMotion = { kind: 'hold' };

  constructor(o: VirtualArmOptions) {
    this.role = o.role;
    this.clock = o.clock ?? new ManualClock();
    const zero = o.zero ?? defaultZero(o.role, o.seed);
    if (zero.length !== NJ) throw new RangeError(`zero cần ${NJ} giá trị`);
    this.zero = [...zero];
    const pose = clampPose(o.pose ?? centerPose());
    const user = o.onRequest;
    this.bus = new VirtualStsBus({
      wireLimit: 4096,
      ...o.bus,
      ...(o.seed !== undefined ? { seed: o.seed } : {}),
      clock: this.clock,
      ids: SO101_MOTORS.map((_, i) => i + 1),
      servo: (id) => {
        const i = id - 1;
        const j = JOINT_LIMITS[i]!;
        return {
          actual: this.toSteps(i, pose[i]!),
          ...(o.stops === false
            ? {}
            : { stops: { lo: this.toSteps(i, j.lo), hi: this.toSteps(i, j.hi) } }),
        };
      },
      onRequest: (req, bus) => {
        this.applyHand(req.atMs);
        user?.(req, bus);
      },
    });
    const cal = o.calibration ?? 'factory';
    if (cal !== 'factory') this.writeCalibration(cal === 'twin' ? this.calibration() : cal);
  }

  /** Calibration "đúng" của tay này (`twinCalibration(zero)`). */
  calibration(): LeRobotCalibration {
    return twinCalibration(this.zero);
  }

  /** Góc khớp hiện tại (radian, thứ tự `SO101_MOTORS`), đọc từ vị trí cơ học của servo. */
  joints(): number[] {
    this.applyHand(this.clock.now());
    return SO101_MOTORS.map((_, i) => {
      const s = this.bus.servo(i + 1)!;
      return (s.actualPosition - this.zero[i]!) / STEPS_PER_RAD;
    });
  }

  /** Góc khớp theo tên motor (radian). */
  jointsByName(): Record<string, number> {
    const q = this.joints();
    return Object.fromEntries(SO101_MOTORS.map((m, i) => [m, q[i]!]));
  }

  /** Vị trí thế giới của mọi body (FK của mô hình), cho cảnh 3D hoặc kiểm va chạm. */
  bodies(): BodyPose[] {
    return fk(this.joints());
  }

  /** Chuyển động đang chạy (dữ liệu thuần) và đã xong chưa. */
  get currentMotion(): { readonly motion: ArmMotion; readonly done: boolean } {
    const done = !this.motion || this.clock.now() - this.motionStart >= this.motion.durationMs;
    return { motion: this.motionSpec, done };
  }

  /**
   * Người dùng cầm tay đặt khớp (radian; khoá là tên motor, khớp không nêu giữ nguyên). Kẹp theo biên khớp.
   * Dừng chuyển động đang chạy. Khớp đang bật torque không nhúc nhích (servo giữ vị trí), như tay thật.
   */
  setJoints(q: Readonly<Record<string, number>>): void {
    const cur = this.joints();
    const next = SO101_MOTORS.map((m, i) => {
      const v = q[m];
      return v !== undefined && Number.isFinite(v) ? v : cur[i]!;
    });
    this.motion = null;
    this.motionSpec = { kind: 'hold' };
    this.place(clampPose(next), this.clock.now());
  }

  /** Bắt đầu một chuyển động từ tư thế hiện tại (leader cho teleop: `trajectory`; calibrate: `sweep`). */
  play(m: ArmMotion): void {
    const from = this.joints();
    this.motionSpec = m;
    this.motionStart = this.clock.now();
    this.motion = m.kind === 'hold' ? null : compileMotion(m, from);
  }

  /** Dừng chuyển động, tay đứng yên ở tư thế hiện tại. */
  stop(): void {
    this.play({ kind: 'hold' });
  }

  /** Ghi calibration vào thanh ghi và bản lưu EEPROM của servo (như kit đã calibrate từ trước). */
  writeCalibration(c: LeRobotCalibration): void {
    for (const m of Object.values(c)) {
      const s = this.bus.servo(m.id);
      if (!s) throw new RangeError(`không có servo ${m.id}`);
      s.set('Homing_Offset', m.homing_offset);
      s.setRaw('Min_Position_Limit', m.range_min);
      s.setRaw('Max_Position_Limit', m.range_max);
      s.flash.set(s.mem.subarray(0, s.flash.length));
      s.refresh();
    }
  }

  private toSteps(i: number, rad: number): number {
    return this.zero[i]! + rad * STEPS_PER_RAD;
  }

  /** Đặt vị trí cơ học theo tư thế người cầm, chỉ ở khớp đang tắt torque. */
  private place(q: readonly number[], t: number): void {
    q.forEach((rad, i) => {
      const s = this.bus.servos[i]!;
      s.update(t);
      if (s.getRaw('Torque_Enable') !== 0) return;
      s.setActual(this.toSteps(i, rad), t);
    });
  }

  private applyHand(t: number): void {
    if (!this.motion) return;
    const el = t - this.motionStart;
    if (el < 0) return;
    this.place(this.motion.at(Math.min(el, this.motion.durationMs)), t);
    if (el >= this.motion.durationMs) this.motion = null;
  }
}
