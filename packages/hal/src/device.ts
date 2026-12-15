// SPDX-License-Identifier: Apache-2.0
// FeetechArmDevice: một tay gồm các servo Feetech trên một hoặc nhiều bus. Làm như FeetechMotorsBus và
// SOFollower/SOLeader của LeRobot 0.6.1: đọc/ghi theo `sync_read`/`sync_write`, quy đổi bằng Normalizer
// của @faibotic/lerobot-compat, `write_calibration`, `read_calibration`, `enable/disable_torque` (kèm Lock).
import type {
  ArmDevice,
  Diagnostic,
  EmergencyTorqueReport,
  JointSpec,
  LeRobotCalibration,
  MotorCalibration,
  Normalizer,
  Reg,
  SerialTransport,
} from '@faibotic/contracts';
import { STS3215_CONTROL_TABLE } from '@faibotic/contracts';
import { BusError, statusErrorCode, StsBus } from '@faibotic/feetech';
import { v0_6_1 } from '@faibotic/lerobot-compat';
import { HalError } from './errors.ts';

/** Đồng hồ và cách chờ; mặc định `performance.now()` và `setTimeout`. Bus ảo đồng hồ giả truyền vào đây. */
export interface DeviceClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

/** Đồng hồ thật. */
export const REAL_CLOCK: DeviceClock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms))),
};

/** Số model trả về ở Model_Number theo tên model (MODEL_NUMBER_TABLE của tables.py). */
const MODEL_NUMBER: Readonly<Record<string, number>> = {
  sts3215: 777,
  sts3250: 2825,
  sm8512bl: 11272,
};

/** Số lần thử lại khi tắt torque lúc ngắt (LeRobot dùng 5; driver giới hạn 3). */
const DISCONNECT_RETRIES = 3;

/**
 * Địa chỉ đầu vùng SRAM của STS/SMS (Torque_Enable, 40); thanh ghi ở địa chỉ nhỏ hơn nằm trong EEPROM
 * (bảng nhớ STS3215 của Feetech: EEPROM 0–39, SRAM 40 trở đi).
 */
const SRAM_START = STS3215_CONTROL_TABLE.Torque_Enable.address;

/**
 * Số lần thử lại khi ghi một thanh ghi: EEPROM thì 0 (như `num_retry=0` mặc định của `FeetechMotorsBus.write`
 * mà `write_calibration`, `reset_calibration`, `Operating_Mode` của LeRobot dùng), để đường truyền lỗi không
 * làm một lệnh ghi EEPROM bị ghi nhiều lần; SRAM theo mặc định của bus.
 */
export function writeRetries(reg: Reg): number | undefined {
  return STS3215_CONTROL_TABLE[reg].address < SRAM_START ? 0 : undefined;
}

/**
 * Cấu hình servo kiểu `configure()` của LeRobot 0.6.1 cho một loại tay: sau `configure_motors`, ghi thêm các
 * thanh ghi của từng motor theo thứ tự; `torqueAfter` bật lại torque ở cuối (follower, như `torque_disabled`).
 */
export interface ConfigureProfile {
  readonly torqueAfter: boolean;
  readonly motor: (joint: JointSpec) => readonly (readonly [Reg, number])[];
}

/** Bit 4 của Phase: chế độ phản hồi góc; LeRobot xoá để Present_Position nằm trong [0, 4095]. */
const PHASE_ANGLE_FEEDBACK = 0x10;

/** Một lệnh ghi EEPROM: thanh ghi, tên khớp, giá trị. */
export type EepromWrite = readonly [Reg, string, number];

const isEeprom = (reg: Reg) => STS3215_CONTROL_TABLE[reg].address < SRAM_START;

/** Tuỳ chọn thêm của thiết bị (plugin đặt). */
export interface FeetechDeviceOptions {
  /**
   * Hạn mỗi lần thử của vòng nóng (`readState`), ms; vòng nóng không thử lại. Bỏ trống: hạn tự tính của bus
   * (như LeRobot), vẫn không thử lại.
   */
  readonly hotIoTimeoutMs?: number;
  /** Cấu hình servo cho `configure()`; bỏ trống thì `configure()` không làm gì. */
  readonly configure?: ConfigureProfile;
  /**
   * Kiểm calibration đọc từ servo (thường là `CalibrationProcedure.validate` của plugin). Bản đọc không có
   * mục `error` thì `readCalibration` dùng luôn để quy đổi khi thiết bị chưa có calibration.
   */
  readonly validate?: (c: LeRobotCalibration) => readonly Diagnostic[];
  /**
   * Servo có mục trong calibration LeRobot (thứ tự của `joints`). Bỏ trống: mọi servo. Servo ngoài danh sách (lift
   * của M1 bản gọn: zero lấy bằng về gốc mỗi phiên) không bị đòi trong `applyCalibration`/`useCalibration`, không
   * được đọc trong `readCalibration`, không có quy đổi.
   */
  readonly calibrated?: readonly string[];
  /** Độ phân giải theo model cho quy đổi; bỏ trống: bảng LeRobot 0.6.1 (`FEETECH_MODEL_RESOLUTION`). */
  readonly resolution?: Readonly<Record<string, number>>;
  /** `Model_Number` theo model cho `diagnose`; bỏ trống: bảng LeRobot (`sts3215`, `sts3250`, `sm8512bl`). */
  readonly modelNumbers?: Readonly<Record<string, number>>;
}

interface BusGroup {
  readonly name: string;
  readonly bus: StsBus;
  readonly transport: SerialTransport;
  readonly joints: readonly JointSpec[];
}

/** Tay Feetech đã kết nối. */
export class FeetechArmDevice implements ArmDevice {
  readonly joints: readonly JointSpec[];
  readonly clock: DeviceClock;
  private readonly groups: BusGroup[] = [];
  private readonly byName = new Map<string, { group: BusGroup; joint: JointSpec }>();
  private calibration: LeRobotCalibration | null = null;
  private normalizer: Normalizer | null = null;
  private closed = false;
  /** Huỷ calibrate đang dở (quy trình calibrate đặt ở bước đầu, gỡ khi xong hoặc huỷ). */
  private calibrationGuard: (() => Promise<void>) | null = null;
  private readonly validate: FeetechDeviceOptions['validate'];
  private readonly profile: ConfigureProfile | undefined;
  private readonly hotIoTimeoutMs: number | undefined;
  /** Servo có mục trong calibration LeRobot, theo thứ tự `joints`. */
  private readonly calJoints: readonly JointSpec[];
  private readonly resolution: Readonly<Record<string, number>> | undefined;
  private readonly modelNumbers: Readonly<Record<string, number>>;

  constructor(
    joints: readonly JointSpec[],
    transports: Readonly<Record<string, SerialTransport>>,
    clock: DeviceClock = REAL_CLOCK,
    o: FeetechDeviceOptions = {},
  ) {
    this.joints = joints;
    this.clock = clock;
    this.validate = o.validate;
    this.profile = o.configure;
    this.hotIoTimeoutMs = o.hotIoTimeoutMs;
    const cal = o.calibrated === undefined ? null : new Set(o.calibrated);
    for (const n of cal ?? []) {
      if (!joints.some((j) => j.name === n)) throw new TypeError(`calibrated: không có khớp ${n}`);
    }
    this.calJoints = cal === null ? joints : joints.filter((j) => cal.has(j.name));
    this.resolution = o.resolution;
    this.modelNumbers = o.modelNumbers ?? MODEL_NUMBER;
    const names = [...new Set(joints.map((j) => j.bus ?? 'main'))];
    for (const name of names) {
      const transport = transports[name];
      if (!transport)
        throw new HalError('hal.motor_missing', `thiếu transport cho bus ${name}`, { bus: name });
      const group: BusGroup = {
        name,
        transport,
        bus: new StsBus(transport, { now: clock.now, sleep: clock.sleep }),
        joints: joints.filter((j) => (j.bus ?? 'main') === name),
      };
      this.groups.push(group);
      for (const joint of group.joints) this.byName.set(joint.name, { group, joint });
    }
  }

  /** Calibration đang dùng để quy đổi (đã ghi xuống servo), hoặc `null`. */
  get currentCalibration(): LeRobotCalibration | null {
    return this.calibration;
  }

  async readState(): Promise<Record<string, number>> {
    const norm = this.requireNormalizer();
    const raw = await this.readRaw('Present_Position', undefined, 0, this.hotIoTimeoutMs);
    const out: Record<string, number> = {};
    for (const j of this.joints) out[`${j.name}.pos`] = norm.toUser(j.name, raw[j.name]!);
    return out;
  }

  /**
   * Byte lỗi trong gói trạng thái hợp lệ gần nhất của từng motor (`StsBus.lastStatus`, gồm cả gói trả lời
   * `SYNC_READ` của `readState`), theo tên motor; chưa có gói nào thì 0. Đồng bộ, không IO (C4, PLAN 3.7
   * điểm 2). Khác LeRobot có chủ ý: `_sync_read` của LeRobot 0.6.1 bỏ qua byte này.
   */
  lastStatus(): Readonly<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const j of this.joints) {
      out[j.name] = this.byName.get(j.name)!.group.bus.lastStatus(j.motorId) ?? 0;
    }
    return out;
  }

  /**
   * Nhiệt độ từng motor (°C, `Present_Temperature`), một `SYNC_READ` mỗi bus, thử lại theo mặc định của bus.
   * Chỉ gọi ngoài vòng nóng (lúc vào phiên). Byte lỗi trong gói trả lời không làm hỏng lần đọc (xem `lastStatus`).
   */
  async readTemperatures(): Promise<Record<string, number>> {
    return this.readRaw('Present_Temperature');
  }

  /** Vòng nóng: một SYNC_WRITE, không có gói trả lời, không thử lại. */
  async sendAction(a: Readonly<Record<string, number>>): Promise<void> {
    const norm = this.requireNormalizer();
    const goals: Record<string, number> = {};
    for (const [key, v] of Object.entries(a)) {
      if (!key.endsWith('.pos')) continue;
      const name = key.slice(0, -4);
      if (!this.byName.has(name))
        throw new HalError('hal.motor_missing', `không có khớp ${name}`, { motor: name });
      goals[name] = norm.toRaw(name, v);
    }
    await this.writeRaw('Goal_Position', goals);
  }

  /**
   * Bật: soft start (Goal = Present) rồi Torque_Enable 1, Lock 1. Tắt: Torque_Enable 0, Lock 0 (như LeRobot).
   *
   * Khác LeRobot có chủ ý khi tắt (WP-210): đi hết mọi motor dù một motor lỗi, rồi mới ném lỗi đầu tiên; bus mất
   * cổng thì bỏ phần còn lại của bus đó nhưng vẫn tắt các bus khác. Gói
   * trả lời có bit lỗi (quá nhiệt, điện áp, quá tải…) nghĩa là servo đã nhận và chạy lệnh ghi, nên không tính là
   * lỗi. LeRobot dừng ở motor đầu tiên lỗi, khiến servo đang quá nhiệt chặn việc nhả torque các motor sau nó.
   */
  async setTorque(on: boolean, retries?: number): Promise<void> {
    if (on) {
      const present = await this.readRaw('Present_Position');
      await this.writeRaw('Goal_Position', present);
      for (const j of this.joints) {
        const { bus } = this.byName.get(j.name)!.group;
        await bus.write('Torque_Enable', j.motorId, 1, { retries });
        await bus.write('Lock', j.motorId, 1, { retries });
      }
      return;
    }
    let first: Error | null = null;
    /** Bus đã mất cổng: bỏ các motor còn lại của bus đó (không chờ hết hạn từng motor), bus khác vẫn tắt tiếp. */
    const lost = new Set<StsBus>();
    for (const j of this.joints) {
      const { bus } = this.byName.get(j.name)!.group;
      if (lost.has(bus)) continue;
      for (const reg of ['Torque_Enable', 'Lock'] as const) {
        try {
          await bus.write(reg, j.motorId, 0, { retries });
        } catch (e) {
          if (e instanceof BusError && isStatusCode(e.code)) continue;
          if (
            e instanceof BusError &&
            (e.code === 'bus.disconnected' || e.code === 'bus.port_closed')
          ) {
            // tay nhiều bus (Faibot M1): rút một cổng không được để servo trên các cổng còn lại giữ lực
            lost.add(bus);
            first ??= e;
            break;
          }
          first ??= e instanceof Error ? e : new Error('tắt torque lỗi');
        }
      }
    }
    if (first !== null) throw first;
  }

  /**
   * Cấu hình servo như `configure()` của LeRobot 0.6.1, cùng thứ tự lệnh ghi, ghi vô điều kiện:
   * 1. `disable_torque`: từng motor Torque_Enable = 0, Lock = 0;
   * 2. `configure_motors`: từng motor Return_Delay_Time = 0, Maximum_Acceleration = 254, Acceleration = 254,
   *    đọc Phase và xoá bit 4 nếu đang bật (chỉ STS3215);
   * 3. các thanh ghi riêng của loại tay (`ConfigureProfile.motor`), motor theo thứ tự;
   * 4. `torqueAfter` (follower): bật lại torque kể cả khi bước 2–3 lỗi, như `finally` của `torque_disabled`.
   *    Khác LeRobot có chủ ý: bật bằng `setTorque(true)`, tức ghi Goal_Position = Present_Position (một
   *    SYNC_WRITE) trước; đọc Present lỗi thì không bật torque (tránh giật tới goal cũ) và ném lỗi.
   * Thanh ghi EEPROM không thử lại (`writeRetries`). Lỗi đầu tiên được ném lại (mã `bus.*`).
   */
  async configure(): Promise<void> {
    const p = this.profile;
    if (!p) return;
    for (const j of this.joints) {
      await this.writeOne('Torque_Enable', j.name, 0);
      await this.writeOne('Lock', j.name, 0);
    }
    let failure: Error | null = null;
    const asError = (e: unknown) => (e instanceof Error ? e : new Error('configure lỗi'));
    try {
      for (const j of this.joints) {
        await this.writeOne('Return_Delay_Time', j.name, 0);
        await this.writeOne('Maximum_Acceleration', j.name, 254);
        await this.writeOne('Acceleration', j.name, 254);
        if (j.model === 'sts3215') {
          const { bus } = this.byName.get(j.name)!.group;
          const phase = await bus.read('Phase', j.motorId);
          if (phase & PHASE_ANGLE_FEEDBACK) {
            await this.writeOne('Phase', j.name, phase & ~PHASE_ANGLE_FEEDBACK);
          }
        }
      }
      for (const j of this.joints) {
        for (const [reg, v] of p.motor(j)) await this.writeOne(reg, j.name, v);
      }
    } catch (e) {
      failure = asError(e);
    }
    if (p.torqueAfter) {
      try {
        await this.setTorque(true);
      } catch (e) {
        failure ??= asError(e);
      }
    }
    if (failure) throw failure;
  }

  /**
   * Tắt torque khẩn (PLAN 3.5): gọi đường khẩn của mọi bus song song (`StsBus.emergencyTorqueOff`: chốt bus,
   * WRITE quảng bá Torque_Enable = 0, gửi lại khi dây lặng, đọc lại từng motor). Không qua mutex của runtime,
   * không ném. Bus giữ chốt (`bus.halted`) tới `resume()`.
   */
  async emergencyTorqueOff(): Promise<EmergencyTorqueReport> {
    const reports = await Promise.all(
      this.groups.map(async (g) => ({
        g,
        r: await g.bus.emergencyTorqueOff(g.joints.map((j) => j.motorId)),
      })),
    );
    const unconfirmed: string[] = [];
    for (const { g, r } of reports) {
      for (const j of g.joints) {
        if (r.stillOn.includes(j.motorId) || r.silent.includes(j.motorId)) unconfirmed.push(j.name);
      }
    }
    const sent = reports.every(({ r }) => r.sent);
    return { sent, confirmed: unconfirmed.length === 0, unconfirmed };
  }

  /**
   * Cố gắng thêm sau dừng khẩn (gọi sau khi `emergencyTorqueOff` đã trả): `Goal_Velocity = 0` cho các servo chỉ ra
   * (bánh, lift chạy chế độ vận tốc), một SYNC_WRITE mỗi bus song song, đi qua chốt (`StsBus.emergencyStopVelocity`).
   * Không ném; `true` khi mọi bus liên quan đã giao gói cho transport.
   */
  async emergencyStopVelocity(names: readonly string[]): Promise<boolean> {
    const per = this.groups
      .map((g) => ({
        g,
        ids: g.joints.filter((j) => names.includes(j.name)).map((j) => j.motorId),
      }))
      .filter((x) => x.ids.length > 0);
    if (per.length === 0) return false;
    const r = await Promise.all(per.map(({ g, ids }) => g.bus.emergencyStopVelocity(ids)));
    return r.every(Boolean);
  }

  /** Gỡ chốt dừng khẩn của mọi bus (runtime gọi lúc `reset`). */
  resume(): void {
    for (const g of this.groups) g.bus.resume();
  }

  /** Đọc Torque_Enable mọi motor (một SYNC_READ mỗi bus, không ghi gì); `true` khi có ít nhất một motor bật. */
  async readTorque(): Promise<boolean> {
    const t = await this.readRaw('Torque_Enable');
    return Object.values(t).some((v) => v !== 0);
  }

  /**
   * Như `write_calibration`: theo thứ tự khoá của `c`, mỗi motor ghi Homing_Offset, Min, Max, qua
   * `writeEeprom` (torque đang bật thì `hal.torque_on`; mở Lock trước; đọc lại để kiểm).
   */
  async applyCalibration(c: LeRobotCalibration): Promise<void> {
    this.checkCalibration(c);
    const entries: EepromWrite[] = [];
    for (const [name, m] of Object.entries(c)) {
      entries.push(['Homing_Offset', name, m.homing_offset]);
      entries.push(['Min_Position_Limit', name, m.range_min]);
      entries.push(['Max_Position_Limit', name, m.range_max]);
    }
    await this.writeEeprom(entries);
    this.adopt(c);
  }

  /** Như `read_calibration`: mỗi motor đọc Min, Max, Homing_Offset; `drive_mode` luôn 0. Chỉ đọc, không đổi trạng thái. */
  async readCalibration(): Promise<LeRobotCalibration> {
    const out: Record<string, MotorCalibration> = {};
    for (const j of this.calJoints) {
      const { bus } = this.byName.get(j.name)!.group;
      const range_min = await bus.read('Min_Position_Limit', j.motorId);
      const range_max = await bus.read('Max_Position_Limit', j.motorId);
      const homing_offset = await bus.read('Homing_Offset', j.motorId);
      out[j.name] = { id: j.motorId, drive_mode: 0, homing_offset, range_min, range_max };
    }
    return out;
  }

  /**
   * Dùng `c` để quy đổi khi trùng servo như `is_calibrated` của LeRobot 0.6.1: đủ motor, trùng `range_min`,
   * `range_max`, `homing_offset` (không so `id`, `drive_mode`), và `validate` của plugin không lỗi. Không ghi gì.
   */
  async useCalibration(c: LeRobotCalibration): Promise<void> {
    this.checkCalibration(c);
    const diag = this.validate?.(c).find((d) => d.level === 'error');
    if (diag) {
      const code = diag.code?.startsWith('hal.') ? diag.code : 'hal.calibration_invalid';
      throw new HalError(
        code as `hal.${string}`,
        `${diag.motor ?? ''}: calibration không dùng được`,
        {
          motor: diag.motor ?? '',
        },
      );
    }
    const servo = await this.readCalibration();
    for (const [name, m] of Object.entries(c)) {
      const s = servo[name]!;
      if (
        s.range_min !== m.range_min ||
        s.range_max !== m.range_max ||
        s.homing_offset !== m.homing_offset
      ) {
        throw new HalError('hal.calibration_mismatch', `${name}: calibration khác servo`, {
          motor: name,
        });
      }
    }
    this.adopt(c);
  }

  /**
   * Mỗi khớp: ping (thiếu → `hal.motor_missing`, sai ID → `bus.id_mismatch`, sai model → `hal.wrong_model`),
   * đọc điện áp (V), nhiệt (°C); byte trạng thái có bit lỗi → mã tương ứng (`bus.low_voltage`,
   * `bus.overheat`, `bus.stall`). Mất kết nối → một mục `bus.disconnected` cho cả tay.
   */
  async diagnose(): Promise<readonly Diagnostic[]> {
    const out: Diagnostic[] = [];
    for (const j of this.joints) {
      const { bus } = this.byName.get(j.name)!.group;
      try {
        let found: { model: number } | null;
        try {
          found = await bus.ping(j.motorId, { retries: 1 });
        } catch (e) {
          if (e instanceof BusError && isStatusCode(e.code)) found = { model: -1 };
          else throw e;
        }
        if (found === null) {
          out.push({
            motor: j.name,
            level: 'error',
            code: 'hal.motor_missing',
            values: { id: j.motorId },
          });
          continue;
        }
        const values: Record<string, number> = { id: j.motorId };
        const status = bus.lastStatus(j.motorId) ?? 0;
        const voltage = await this.readLenient(bus, 'Present_Voltage', j.motorId);
        const temperature = await this.readLenient(bus, 'Present_Temperature', j.motorId);
        values['voltage'] = voltage / 10;
        values['temperature'] = temperature;
        if (found.model >= 0) {
          values['model'] = found.model;
          const want = this.modelNumbers[j.model];
          if (want !== undefined && found.model !== want) {
            out.push({ motor: j.name, level: 'error', code: 'hal.wrong_model', values });
            continue;
          }
        }
        const code = statusCode(bus.lastStatus(j.motorId) ?? status);
        out.push(
          code
            ? { motor: j.name, level: 'error', code, values }
            : { motor: j.name, level: 'ok', code: null, values },
        );
      } catch (e) {
        if (
          e instanceof BusError &&
          (e.code === 'bus.disconnected' || e.code === 'bus.port_closed')
        ) {
          return [{ motor: null, level: 'error', code: e.code }];
        }
        const code = e instanceof BusError ? e.code : 'bus.garbage';
        out.push({ motor: j.name, level: 'error', code, values: { id: j.motorId } });
      }
    }
    return out;
  }

  /**
   * Đang calibrate dở thì huỷ trước (ghi lại bản chụp), rồi tắt torque (cố hết sức, thử lại tối đa 3 lần)
   * và đóng mọi transport. Tắt torque lỗi (mất kết nối, bus còn chốt dừng khẩn…) thì vẫn đóng cổng nhưng ném
   * lại lỗi đó: servo có thể còn giữ lực, bên gọi phải biết. Gọi lại thì không làm gì.
   */
  async disconnect(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const guard = this.calibrationGuard;
    this.calibrationGuard = null;
    if (guard) {
      try {
        await guard();
      } catch {
        // ghi lại bản chụp lỗi (mất kết nối): vẫn tắt torque và đóng cổng
      }
    }
    let torqueError: Error | null = null;
    try {
      await this.setTorque(false, DISCONNECT_RETRIES);
    } catch (e) {
      // vẫn đóng cổng, rồi mới báo lỗi
      torqueError = e instanceof Error ? e : new Error('tắt torque lỗi');
    }
    for (const g of this.groups) await g.transport.close();
    if (torqueError !== null) throw torqueError;
  }

  // ---------- dùng nội bộ HAL (quy trình calibrate) ----------

  /** Đọc thô một thanh ghi của mọi khớp (hoặc các khớp chỉ ra), một SYNC_READ mỗi bus. */
  async readRaw(
    reg: Reg,
    names?: readonly string[],
    retries?: number,
    timeoutMs?: number,
  ): Promise<Record<string, number>> {
    const want = new Set(names ?? this.joints.map((j) => j.name));
    const out: Record<string, number> = {};
    for (const g of this.groups) {
      const js = g.joints.filter((j) => want.has(j.name));
      if (js.length === 0) continue;
      const m = await g.bus.syncRead(
        reg,
        js.map((j) => j.motorId),
        { retries, timeoutMs },
      );
      for (const j of js) out[j.name] = m.get(j.motorId)!;
    }
    return out;
  }

  /**
   * PING lần lượt các ID trên bus `bus` (không đọc, không ghi thanh ghi nào ngoài `Model_Number` của ID trả lời), trả
   * ID có trả lời theo thứ tự hỏi. Dùng để dò servo không thuộc thiết bị (bánh, lift của M1 bản gọn ở chế độ trạm bàn)
   * lúc kết nối. Bus không có trong thiết bị: `hal.motor_missing`. Servo báo lỗi trạng thái vẫn tính là có mặt.
   */
  async pingIds(bus: string, ids: readonly number[], retries = 1): Promise<number[]> {
    const g = this.groups.find((x) => x.name === bus);
    if (!g) throw new HalError('hal.motor_missing', `không có bus ${bus}`, { bus });
    const out: number[] = [];
    for (const id of ids) {
      let found: boolean;
      try {
        found = (await g.bus.ping(id, { retries })) !== null;
      } catch (e) {
        if (e instanceof BusError && isStatusCode(e.code)) found = true;
        else throw e;
      }
      if (found) out.push(id);
    }
    return out;
  }

  /** Ghi thô một thanh ghi cho các khớp có trong `values`, một SYNC_WRITE mỗi bus, theo thứ tự khoá. */
  async writeRaw(reg: Reg, values: Readonly<Record<string, number>>): Promise<void> {
    for (const g of this.groups) {
      const m = new Map<number, number>();
      for (const [name, v] of Object.entries(values)) {
        const e = this.byName.get(name);
        if (e?.group === g) m.set(e.joint.motorId, v);
      }
      if (m.size > 0) await g.bus.syncWrite(reg, m);
    }
  }

  /** Ghi một thanh ghi của một khớp (chờ xác nhận); thanh ghi EEPROM đi qua `writeEeprom`. */
  async writeOne(reg: Reg, name: string, value: number): Promise<void> {
    if (isEeprom(reg)) {
      await this.writeEeprom([[reg, name, value]]);
      return;
    }
    const { group, joint } = this.byName.get(name)!;
    await group.bus.write(reg, joint.motorId, value);
  }

  /**
   * Đường duy nhất ghi thanh ghi EEPROM (địa chỉ < 40) của HAL (PLAN 3.6 mục 4, WP-109):
   * 1. đọc Torque_Enable và Lock của các motor liên quan (lệnh đọc, không vào vết ghi);
   * 2. còn motor bật torque: ném `hal.torque_on`, không ghi gì (không tự nhả torque: tay rơi);
   * 3. motor có Lock ≠ 0: ghi Lock = 0 trước (Lock đã bằng 0 thì không ghi thêm, vết T1.8 không đổi);
   * 4. ghi theo thứ tự, không thử lại; 5. đọc lại từng thanh ghi vừa ghi, lệch thì `hal.calibration_mismatch`.
   * Kết thúc với Lock = 0, torque tắt; Lock = 1 chỉ ghi cùng Torque_Enable = 1 trong `setTorque(true)`.
   */
  async writeEeprom(entries: readonly EepromWrite[]): Promise<void> {
    if (entries.length === 0) return;
    const names = [...new Set(entries.map(([, n]) => n))];
    for (const n of names) {
      if (!this.byName.has(n))
        throw new HalError('hal.motor_missing', `không có khớp ${n}`, { motor: n });
    }
    for (const [reg] of entries) {
      if (!isEeprom(reg)) throw new TypeError(`${reg} không thuộc EEPROM`);
    }
    const torque = await this.readRaw('Torque_Enable', names);
    const on = names.filter((n) => torque[n] !== 0);
    if (on.length > 0) {
      throw new HalError('hal.torque_on', `torque đang bật: ${on.join(', ')}`, {
        motors: on.join(','),
      });
    }
    const lock = await this.readRaw('Lock', names);
    for (const n of names) {
      if (lock[n] !== 0) {
        const { group, joint } = this.byName.get(n)!;
        await group.bus.write('Lock', joint.motorId, 0);
      }
    }
    for (const [reg, n, v] of entries) {
      const { group, joint } = this.byName.get(n)!;
      await group.bus.write(reg, joint.motorId, v, { retries: 0 });
    }
    for (const [reg, n, v] of entries) {
      const { group, joint } = this.byName.get(n)!;
      const got = await group.bus.read(reg, joint.motorId);
      if (got !== v) {
        throw new HalError('hal.calibration_mismatch', `${n}.${reg}: ghi ${v}, đọc lại ${got}`, {
          motor: n,
          reg,
        });
      }
    }
  }

  /** Quy trình calibrate đặt hàm huỷ khi bắt đầu, `null` khi xong; `disconnect` gọi nó trước khi đóng. */
  setCalibrationGuard(cancel: (() => Promise<void>) | null): void {
    this.calibrationGuard = cancel;
  }

  /** Bỏ calibration đang dùng (sau `reset_calibration`). */
  forgetCalibration(): void {
    this.calibration = null;
    this.normalizer = null;
  }

  /** Kiểm calibration khớp các khớp của tay; sai thì ném `hal.calibration_*`. */
  checkCalibration(c: LeRobotCalibration): void {
    for (const [name, m] of Object.entries(c)) {
      const e = this.byName.get(name);
      if (!e || !this.calJoints.includes(e.joint))
        throw new HalError('hal.calibration_mismatch', `calibration có khớp lạ ${name}`, {
          motor: name,
        });
      if (m.id !== e.joint.motorId) {
        throw new HalError(
          'hal.calibration_mismatch',
          `${name}: id ${m.id} khác ${e.joint.motorId}`,
          {
            motor: name,
          },
        );
      }
      const ints = [m.id, m.drive_mode, m.homing_offset, m.range_min, m.range_max];
      if (
        !ints.every(Number.isInteger) ||
        m.range_min < 0 ||
        m.range_max > 4095 ||
        Math.abs(m.homing_offset) > 2047
      ) {
        throw new HalError('hal.calibration_invalid', `${name}: giá trị ngoài biên`, {
          motor: name,
        });
      }
    }
    for (const j of this.calJoints) {
      if (!(j.name in c))
        throw new HalError('hal.calibration_mismatch', `thiếu khớp ${j.name}`, { motor: j.name });
    }
  }

  private adopt(c: LeRobotCalibration): void {
    this.calibration = c;
    this.normalizer = v0_6_1.createNormalizer({
      calibration: c,
      motors: Object.fromEntries(
        this.calJoints.map((j) => [j.name, { id: j.motorId, model: j.model, norm: j.norm }]),
      ),
      ...(this.resolution ? { resolution: this.resolution } : {}),
    });
  }

  /** Gắn calibration vừa ghi (dùng cho quy trình calibrate). */
  adoptCalibration(c: LeRobotCalibration): void {
    this.adopt(c);
  }

  private requireNormalizer(): Normalizer {
    if (!this.normalizer) throw new HalError('hal.not_calibrated', 'tay chưa có calibration');
    return this.normalizer;
  }

  /** Đọc một thanh ghi; servo báo bit lỗi thì vẫn lấy giá trị bằng SYNC_READ một servo (như LeRobot bỏ qua byte lỗi). */
  private async readLenient(bus: StsBus, reg: Reg, id: number): Promise<number> {
    try {
      return await bus.read(reg, id);
    } catch (e) {
      if (e instanceof BusError && isStatusCode(e.code))
        return (await bus.syncRead(reg, [id])).get(id)!;
      throw e;
    }
  }
}

function isStatusCode(code: string): boolean {
  return ['bus.low_voltage', 'bus.overheat', 'bus.stall', 'bus.servo_status'].includes(code);
}

function statusCode(error: number): Diagnostic['code'] {
  return statusErrorCode(error);
}
