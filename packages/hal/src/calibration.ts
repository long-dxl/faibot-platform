// SPDX-License-Identifier: Apache-2.0
// Quy trình calibrate theo `SOFollower.calibrate` / `SOLeader.calibrate` của LeRobot 0.6.1:
//   prepare: chụp `read_calibration` (bản lưu để huỷ), `disable_torque`, Operating_Mode = POSITION;
//   center:  người dùng đặt tay giữa biên độ → `set_half_turn_homings` (reset_calibration rồi ghi
//            Homing_Offset = Present − 2047 xuống servo ngay);
//   range:   `record_ranges_of_motion` cho mọi khớp trừ khớp quay đủ vòng (min/max thô, 20 ms một lần đọc);
//   finish:  khớp quay đủ vòng lấy 0–4095, kiểm min ≠ max, `write_calibration`.
// Huỷ (người dùng, lỗi, dừng khẩn, ngắt) ghi lại bản chụp xuống servo.
// Servo cố định (`fixed`, bánh kiểu `LeKiwi.calibrate`): bỏ qua ba bước giữa, vào file với offset 0, biên 0–4095.
import type {
  ArmDevice,
  CalibrationProcedure,
  CalibrationStep,
  CalibrationStepHooks,
  Diagnostic,
  LeRobotCalibration,
  MotorCalibration,
  RangeSample,
} from '@faibotic/contracts';
import { FeetechArmDevice } from './device.ts';
import { HalError } from './errors.ts';

/** Vòng `record_range` nghỉ giữa hai lần đọc (LeRobot `time.sleep(0.02)`). */
const RANGE_PERIOD_MS = 20;
/** LeRobot đọc biên độ với `num_retry=5`; driver giới hạn 3. */
const RANGE_RETRIES = 3;

type Phase = 'prepared' | 'centered' | 'recording' | 'recorded';

interface Session {
  phase: Phase;
  readonly snapshot: LeRobotCalibration;
  homing: Record<string, number>;
  mins: Record<string, number>;
  maxes: Record<string, number>;
  stop: boolean;
  loop: Promise<void> | null;
}

/** Tham số quy trình cho một loại tay Feetech. */
export interface FeetechCalibrationOptions {
  /** Khoá thông điệp, ví dụ `calibrate.so101`. */
  readonly messagePrefix: string;
  /** Khớp quay đủ vòng, không ghi biên độ (SO-101: `wrist_roll`). */
  readonly fullTurn: readonly string[];
  /** Độ phân giải servo (STS3215: 4096). */
  readonly resolution?: number;
  /**
   * Servo cố định kiểu bánh LeKiwi (`LeKiwi.calibrate` 0.6.1): không đổi `Operating_Mode`, không đặt nửa vòng, không
   * ghi biên độ; vào file với `homing_offset` 0, biên 0 tới độ phân giải − 1. `validate` đòi đúng các số đó.
   */
  readonly fixed?: readonly string[];
  /**
   * Thiết bị calibrate thực sự của một `ArmDevice` (tay có servo ngoài calibration, như lift của M1 bản gọn, đưa
   * ra một khung nhìn chỉ gồm servo có trong file). Bỏ trống: chính thiết bị, phải là `FeetechArmDevice`.
   */
  readonly target?: (device: ArmDevice) => CalibrationTarget;
}

/** Phần của thiết bị quy trình calibrate dùng (`FeetechArmDevice` có đủ). */
export type CalibrationTarget = Pick<
  FeetechArmDevice,
  | 'joints'
  | 'clock'
  | 'readCalibration'
  | 'setCalibrationGuard'
  | 'writeOne'
  | 'forgetCalibration'
  | 'readRaw'
  | 'applyCalibration'
> & {
  /** Tắt torque (`disable_torque`). */
  setTorque(on: false): Promise<void>;
};

/** Quy trình calibrate của một tay Feetech theo LeRobot. Trạng thái giữ theo từng thiết bị. */
export class FeetechCalibration implements CalibrationProcedure {
  readonly steps: readonly CalibrationStep[];
  private readonly sessions = new WeakMap<ArmDevice, Session>();
  private readonly cancelling = new WeakMap<ArmDevice, Promise<void>>();
  private readonly fullTurn: ReadonlySet<string>;
  private readonly fixed: ReadonlySet<string>;
  private readonly maxRes: number;
  private readonly target: (device: ArmDevice) => CalibrationTarget;

  constructor(o: FeetechCalibrationOptions) {
    this.fullTurn = new Set(o.fullTurn);
    this.fixed = new Set(o.fixed ?? []);
    this.maxRes = (o.resolution ?? 4096) - 1;
    this.target = o.target ?? asFeetech;
    this.steps = [
      { id: 'prepare', messageKey: `${o.messagePrefix}.prepare`, kind: 'wait_user' },
      { id: 'center', messageKey: `${o.messagePrefix}.center`, kind: 'wait_user' },
      { id: 'range', messageKey: `${o.messagePrefix}.range`, kind: 'record_range' },
    ];
  }

  async runStep(
    device: ArmDevice,
    stepId: string,
    hooks: CalibrationStepHooks = {},
  ): Promise<void> {
    const d = this.target(device);
    const s = this.sessions.get(device);
    const moving = d.joints.filter((j) => !this.fixed.has(j.name));
    switch (stepId) {
      case 'prepare': {
        if (s)
          throw new HalError(
            'hal.calibration_invalid',
            'đang calibrate: huỷ trước khi bắt đầu lại',
          );
        const snapshot = await d.readCalibration();
        this.sessions.set(device, {
          phase: 'prepared',
          snapshot,
          homing: {},
          mins: {},
          maxes: {},
          stop: false,
          loop: null,
        });
        d.setCalibrationGuard(() => this.cancel(device));
        await d.setTorque(false);
        for (const j of moving) await d.writeOne('Operating_Mode', j.name, 0);
        return;
      }
      case 'center': {
        const cur = this.expect(device, ['prepared', 'centered', 'recorded']);
        // reset_calibration: Homing_Offset 0, Min 0, Max 4095 cho từng motor
        for (const j of moving) {
          await d.writeOne('Homing_Offset', j.name, 0);
          await d.writeOne('Min_Position_Limit', j.name, 0);
          await d.writeOne('Max_Position_Limit', j.name, this.maxRes);
        }
        d.forgetCalibration();
        const present = await d.readRaw(
          'Present_Position',
          moving.map((j) => j.name),
        );
        const homing: Record<string, number> = {};
        for (const j of moving) homing[j.name] = present[j.name]! - Math.trunc(this.maxRes / 2);
        for (const j of moving) await d.writeOne('Homing_Offset', j.name, homing[j.name]!);
        cur.homing = homing;
        cur.mins = {};
        cur.maxes = {};
        cur.phase = 'centered';
        return;
      }
      case 'range': {
        const cur = this.expect(device, ['centered', 'recorded']);
        const names = moving.map((j) => j.name).filter((n) => !this.fullTurn.has(n));
        const start = await this.readRange(d, names);
        cur.mins = { ...start };
        cur.maxes = { ...start };
        cur.stop = false;
        cur.phase = 'recording';
        const emit = (pos: Record<string, number>) => {
          if (!hooks.onRange) return;
          const m: Record<string, RangeSample> = {};
          for (const n of names) m[n] = { min: cur.mins[n]!, max: cur.maxes[n]!, current: pos[n]! };
          hooks.onRange(m);
        };
        emit(start);
        const loop = (async () => {
          let last = start;
          try {
            while (!cur.stop) {
              last = await this.readRange(d, names);
              for (const n of names) {
                cur.mins[n] = Math.min(cur.mins[n]!, last[n]!);
                cur.maxes[n] = Math.max(cur.maxes[n]!, last[n]!);
              }
              emit(last);
              if (!cur.stop) await d.clock.sleep(RANGE_PERIOD_MS);
            }
          } finally {
            cur.phase = 'recorded';
            emit(last);
          }
        })();
        cur.loop = loop;
        await loop;
        return;
      }
      default:
        throw new HalError('hal.calibration_invalid', `bước lạ ${stepId}`, { step: stepId });
    }
  }

  async stopRecording(device: ArmDevice): Promise<void> {
    const s = this.sessions.get(device);
    if (!s?.loop) return;
    s.stop = true;
    await s.loop.catch(() => undefined);
    s.loop = null;
  }

  async finish(device: ArmDevice): Promise<LeRobotCalibration> {
    const d = this.target(device);
    const s = this.expect(device, ['recorded']);
    const out: Record<string, MotorCalibration> = {};
    const same: string[] = [];
    for (const j of d.joints) {
      const fixed = this.fixed.has(j.name);
      const full = fixed || this.fullTurn.has(j.name);
      const min = full ? 0 : s.mins[j.name]!;
      const max = full ? this.maxRes : s.maxes[j.name]!;
      if (min === max) same.push(j.name);
      out[j.name] = {
        id: j.motorId,
        drive_mode: 0,
        homing_offset: fixed ? 0 : s.homing[j.name]!,
        range_min: min,
        range_max: max,
      };
    }
    if (same.length > 0) {
      throw new HalError('hal.calibration_invalid', `min = max: ${same.join(', ')}`, {
        motors: same.join(','),
      });
    }
    try {
      await d.applyCalibration(out);
    } catch (e) {
      await this.restore(d, s).catch(() => undefined);
      this.end(device, d);
      throw e;
    }
    this.end(device, d);
    return out;
  }

  /** Dừng vòng ghi (nếu có), ghi lại bản chụp xuống servo, xoá phiên. Không có phiên thì không làm gì. */
  cancel(device: ArmDevice): Promise<void> {
    const running = this.cancelling.get(device);
    if (running) return running;
    const s = this.sessions.get(device);
    if (!s) return Promise.resolve();
    const p = (async () => {
      try {
        await this.stopRecording(device);
        const d = this.target(device);
        await this.restore(d, s);
        this.end(device, d);
      } finally {
        this.cancelling.delete(device);
      }
    })();
    this.cancelling.set(device, p);
    return p;
  }

  /**
   * Lỗi `hal.calibration_invalid` khi giá trị sai; `hal.not_calibrated` khi khớp không quay đủ vòng còn giới
   * hạn 0–4095 (trạng thái xuất xưởng hoặc sau `reset_calibration`: chưa ghi biên độ).
   */
  validate(c: LeRobotCalibration): readonly Diagnostic[] {
    const out: Diagnostic[] = [];
    for (const [name, m] of Object.entries(c)) {
      const ints = [m.id, m.drive_mode, m.homing_offset, m.range_min, m.range_max].every(
        Number.isInteger,
      );
      const ok =
        ints &&
        m.range_min >= 0 &&
        m.range_max <= this.maxRes &&
        m.range_min < m.range_max &&
        Math.abs(m.homing_offset) <= 2047;
      if (!ok) out.push({ motor: name, level: 'error', code: 'hal.calibration_invalid' });
      else if (
        this.fixed.has(name) &&
        (m.homing_offset !== 0 || m.range_min !== 0 || m.range_max !== this.maxRes)
      )
        out.push({ motor: name, level: 'error', code: 'hal.calibration_invalid' });
      else if (
        !this.fullTurn.has(name) &&
        !this.fixed.has(name) &&
        m.range_min === 0 &&
        m.range_max === this.maxRes
      )
        out.push({ motor: name, level: 'error', code: 'hal.not_calibrated' });
    }
    return out;
  }

  /** Xoá phiên của thiết bị và gỡ hàm huỷ khỏi `disconnect`. */
  private end(device: ArmDevice, d: CalibrationTarget): void {
    this.sessions.delete(device);
    d.setCalibrationGuard(null);
  }

  private async restore(d: CalibrationTarget, s: Session): Promise<void> {
    await d.applyCalibration(s.snapshot);
  }

  private readRange(
    d: CalibrationTarget,
    names: readonly string[],
  ): Promise<Record<string, number>> {
    return d.readRaw('Present_Position', names, RANGE_RETRIES);
  }

  private expect(device: ArmDevice, phases: readonly Phase[]): Session {
    const s = this.sessions.get(device);
    if (!s || !phases.includes(s.phase)) {
      throw new HalError(
        'hal.calibration_invalid',
        `sai thứ tự bước (đang ${s?.phase ?? 'chưa bắt đầu'})`,
      );
    }
    return s;
  }
}

function asFeetech(device: ArmDevice): FeetechArmDevice {
  if (!(device instanceof FeetechArmDevice)) throw new TypeError('thiết bị không phải tay Feetech');
  return device;
}
