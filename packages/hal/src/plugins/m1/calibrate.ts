// SPDX-License-Identifier: Apache-2.0
// Quy trình calibrate Faibot M1 (PLAN 3.15 C.3), kiểu thiết bị: không ghi EEPROM, ra file `faibot-m1-calibration/1`.
//   prepare:       tắt torque mọi servo, kiểm đủ servo đúng ID và model (`diagnose`; P-L 18 servo);
//   zero:          người dùng đặt hai tay ở tư thế chuẩn (`poses.home` của joints.json), đọc servo quay (P-L 12, P-A
//                  thêm 4 servo B đo riêng) và 2 kẹp làm mốc "mở"; zero = raw − sign·q_home·4096/2π; zero lệch 2048
//                  quá 15° thì `hal.calibration_invalid` (lắp lệch răng hoặc sai tư thế), phiên giữ ở bước trước;
//   gripper_range: ghi biên độ hai kẹp tới `stopRecording`;
//   finishDevice:  kẹp `open` là đầu biên độ gần mốc "mở", `closed` đầu kia; lift giữ số mặc định của SDK; kiểm file
//                  rồi thiết bị dùng luôn (`useDeviceCalibration`, gồm kiểm cặp).
// Mọi servo được kiểm, servo quay và kẹp được đo; lift và bánh xe không calibrate. Huỷ không phải ghi lại gì (không ghi EEPROM),
// calibration đang dùng giữ nguyên.
import type {
  ArmDevice,
  CalibrationProcedure,
  CalibrationStep,
  CalibrationStepHooks,
  DeviceCalibrationDoc,
  Diagnostic,
  LeRobotCalibration,
  RangeSample,
} from '@faibotic/contracts';
import { HalError } from '../../errors.ts';
import { m1CalibrationToDoc, M1_ZERO_MAX_DEV_STEPS, validateM1CalibrationDoc } from './caldoc.ts';
import { M1ArmDevice } from './device.ts';
import { M1_POSES } from './joints.gen.ts';
import {
  defaultM1Calibration,
  M1_GRIPPER_MIN_SPAN,
  M1_GRIPPER_SERVOS,
  m1RevoluteServos,
  STEPS_PER_REV,
  type M1ServoCal,
} from './spec.ts';

/** Vòng `gripper_range` nghỉ giữa hai lần đọc (như LeRobot, 20 ms). */
const RANGE_PERIOD_MS = 20;
/** Số lần thử lại khi đọc lúc calibrate (ngoài vòng nóng). */
const READ_RETRIES = 3;
/** Mã lỗi `diagnose` coi là sai danh tính servo (thiếu, sai ID, sai model). */
const IDENTITY_CODES: Readonly<Record<string, 'hal.motor_missing' | 'hal.wrong_model'>> = {
  'hal.motor_missing': 'hal.motor_missing',
  'bus.id_mismatch': 'hal.motor_missing',
  'bus.id_duplicate': 'hal.motor_missing',
  'bus.timeout': 'hal.motor_missing',
  'bus.disconnected': 'hal.motor_missing',
  'hal.wrong_model': 'hal.wrong_model',
};

type Phase = 'prepared' | 'zeroed' | 'recording' | 'recorded';

interface Session {
  phase: Phase;
  zeros: Record<string, number>;
  /** Vị trí kẹp ở tư thế chuẩn (mở). */
  openRef: Record<string, number>;
  mins: Record<string, number>;
  maxes: Record<string, number>;
  stop: boolean;
  loop: Promise<void> | null;
}

/** Tư thế chuẩn để đo zero (rad), theo `poses.home` của joints.json [chưa kiểm trên phần cứng]. */
export const M1_ZERO_POSE: Readonly<Record<string, number>> = M1_POSES['home']!;

/** Quy trình calibrate M1. Trạng thái giữ theo từng thiết bị. */
export class M1Calibrate implements CalibrationProcedure {
  readonly steps: readonly CalibrationStep[] = [
    { id: 'prepare', messageKey: 'calibrate.m1.prepare', kind: 'wait_user' },
    { id: 'zero', messageKey: 'calibrate.m1.zero', kind: 'wait_user' },
    { id: 'gripper_range', messageKey: 'calibrate.m1.gripper_range', kind: 'record_range' },
  ];
  private readonly sessions = new WeakMap<ArmDevice, Session>();

  /** `paired`: bản ghép đôi P-A (file có servo B), như tuỳ chọn cùng tên của plugin. */
  constructor(private readonly paired = false) {}

  async runStep(
    device: ArmDevice,
    stepId: string,
    hooks: CalibrationStepHooks = {},
  ): Promise<void> {
    const d = asM1(device);
    switch (stepId) {
      case 'prepare': {
        if (this.sessions.get(device))
          throw new HalError(
            'hal.calibration_invalid',
            'đang calibrate: huỷ trước khi bắt đầu lại',
          );
        // tắt torque mọi servo; servo thiếu làm lệnh tắt lỗi thì báo lỗi danh tính (rõ hơn), không thì lỗi tắt
        const off = await d.setTorque(false).then(
          () => null,
          (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
        );
        await checkIdentity(d);
        if (off) throw off;
        this.sessions.set(device, {
          phase: 'prepared',
          zeros: {},
          openRef: {},
          mins: {},
          maxes: {},
          stop: false,
          loop: null,
        });
        d.setCalibrationGuard(() => this.cancel(device));
        return;
      }
      case 'zero': {
        const s = this.expect(device, ['prepared', 'zeroed', 'recorded']);
        const paired = Object.keys(d.pairs).length > 0;
        const base = defaultM1Calibration(paired);
        const revolute = m1RevoluteServos(paired);
        const names = [...revolute, ...M1_GRIPPER_SERVOS];
        const raw = await d.readServoRaw('Present_Position', names, READ_RETRIES);
        const zeros: Record<string, number> = {};
        const bad: string[] = [];
        for (const n of revolute) {
          const c = base[n] as Extract<M1ServoCal, { kind: 'revolute' }>;
          const joint = d.servos.find((x) => x.name === n)!.joint!;
          const q = M1_ZERO_POSE[joint]!;
          zeros[n] = raw[n]! - Math.round((c.sign * q * STEPS_PER_REV) / (2 * Math.PI));
          if (Math.abs(zeros[n] - 2048) > M1_ZERO_MAX_DEV_STEPS) bad.push(n);
        }
        if (bad.length > 0) {
          s.phase = 'prepared';
          throw new HalError(
            'hal.calibration_invalid',
            `zero lệch quá ${M1_ZERO_MAX_DEV_STEPS} bước (sai tư thế chuẩn hoặc lắp lệch răng): ${bad.join(', ')}`,
            { motor: bad.join(',') },
          );
        }
        s.zeros = zeros;
        s.openRef = Object.fromEntries(M1_GRIPPER_SERVOS.map((n) => [n, raw[n]!]));
        s.mins = {};
        s.maxes = {};
        s.phase = 'zeroed';
        return;
      }
      case 'gripper_range': {
        const cur = this.expect(device, ['zeroed', 'recorded']);
        const names = M1_GRIPPER_SERVOS;
        const read = () => d.readServoRaw('Present_Position', names, READ_RETRIES);
        const start = await read();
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
              last = await read();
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

  /** M1 không ra file LeRobot. */
  finish(_device: ArmDevice): Promise<LeRobotCalibration> {
    return Promise.reject(
      new HalError('hal.calibration_invalid', 'M1 kết thúc calibrate bằng finishDevice'),
    );
  }

  /**
   * Tính file từ số đo, kiểm, rồi thiết bị dùng luôn. Kẹp ghi được dưới `M1_GRIPPER_MIN_SPAN` bước, hay file không
   * hợp lệ, hay cặp lệch khi đọc lại: ném lỗi, phiên vẫn còn (ghi lại biên độ hoặc huỷ).
   */
  async finishDevice(device: ArmDevice): Promise<DeviceCalibrationDoc> {
    const d = asM1(device);
    const s = this.expect(device, ['recorded']);
    const paired = Object.keys(d.pairs).length > 0;
    const cal: Record<string, M1ServoCal> = { ...defaultM1Calibration(paired) };
    for (const n of m1RevoluteServos(paired)) {
      const c = cal[n] as Extract<M1ServoCal, { kind: 'revolute' }>;
      cal[n] = { kind: 'revolute', zero: s.zeros[n]!, sign: c.sign };
    }
    const short: string[] = [];
    for (const n of M1_GRIPPER_SERVOS) {
      const lo = s.mins[n]!;
      const hi = s.maxes[n]!;
      if (hi - lo < M1_GRIPPER_MIN_SPAN) short.push(n);
      const ref = s.openRef[n]!;
      const openHi = Math.abs(hi - ref) <= Math.abs(ref - lo);
      cal[n] = { kind: 'gripper', open: openHi ? hi : lo, closed: openHi ? lo : hi };
    }
    if (short.length > 0) {
      throw new HalError(
        'hal.calibration_invalid',
        `kẹp chưa mở/đóng hết (dưới ${M1_GRIPPER_MIN_SPAN} bước): ${short.join(', ')}`,
        { motor: short.join(',') },
      );
    }
    const doc = m1CalibrationToDoc(cal, paired);
    await d.adoptDeviceCalibration(doc);
    this.end(d);
    return doc;
  }

  /** Dừng vòng ghi (nếu có), xoá phiên. Không ghi gì xuống servo; calibration đang dùng giữ nguyên. */
  async cancel(device: ArmDevice): Promise<void> {
    const s = this.sessions.get(device);
    if (!s) return;
    await this.stopRecording(device);
    if (device instanceof M1ArmDevice) this.end(device);
    else this.sessions.delete(device);
  }

  /** M1 không dùng file LeRobot: luôn lỗi. */
  validate(_c: LeRobotCalibration): readonly Diagnostic[] {
    return [{ motor: null, level: 'error', code: 'hal.calibration_invalid' }];
  }

  validateDevice(doc: DeviceCalibrationDoc): readonly Diagnostic[] {
    return validateM1CalibrationDoc(doc, this.paired);
  }

  private end(d: M1ArmDevice): void {
    this.sessions.delete(d);
    d.setCalibrationGuard(null);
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

/** Kiểm đủ servo của bảng (P-L 18, P-A 22) đúng ID và model; sai thì ném mã đầu tiên tìm thấy, `detail.motor` liệt kê servo. */
async function checkIdentity(d: M1ArmDevice): Promise<void> {
  const diag = await d.diagnose();
  const hits = new Map<'hal.motor_missing' | 'hal.wrong_model', string[]>();
  for (const x of diag) {
    const code = x.code ? IDENTITY_CODES[x.code] : undefined;
    if (!code) continue;
    hits.set(code, [...(hits.get(code) ?? []), x.motor ?? '(bus)']);
  }
  const named = new Set(diag.map((x) => x.motor));
  const absent = d.servos.filter((s) => !named.has(s.name)).map((s) => s.name);
  if (absent.length > 0 && !diag.some((x) => x.motor === null)) {
    hits.set('hal.motor_missing', [...(hits.get('hal.motor_missing') ?? []), ...absent]);
  }
  for (const code of ['hal.motor_missing', 'hal.wrong_model'] as const) {
    const m = hits.get(code);
    if (m) throw new HalError(code, `servo sai: ${m.join(', ')}`, { motor: m.join(',') });
  }
}

function asM1(device: ArmDevice): M1ArmDevice {
  if (!(device instanceof M1ArmDevice)) throw new TypeError('thiết bị không phải Faibot M1');
  return device;
}
