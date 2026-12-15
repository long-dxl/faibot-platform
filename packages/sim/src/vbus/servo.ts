// SPDX-License-Identifier: Apache-2.0
// Servo STS3215 ảo: bộ nhớ thanh ghi little-endian và động học bậc 1.
// Quy ước vị trí như LeRobot (feetech.py `_get_half_turn_homings`): Present_Position = Actual − Homing_Offset,
// gói về [0, 4095] (bit 4 của Phase = 0). Goal_Position cùng hệ với Present_Position.
// Tham số động học là (ước lượng, chưa đo), chỉnh lại sau khi đo kit (GĐ7).
// Lock (55): theo bảng nhớ STS3215 của Feetech, Lock = 0 thì giá trị ghi vào vùng EEPROM (địa chỉ < 40) được
// lưu lại khi mất điện; Lock = 1 thì vẫn có hiệu lực ngay nhưng mất khi tắt nguồn. Servo ảo giữ một bản
// "flash" của vùng EEPROM theo đúng quy tắc này; `powerCycle` nạp lại từ bản đó.
import { decodeSignMagnitude, encodeSignMagnitude } from './protocol.ts';
import { VSTS_MEMORY_SIZE, VSTS_READ_ONLY_BYTES, VSTS_TABLE, type VRegName } from './table.ts';

/** Tham số động học bậc 1 của servo ảo. */
export interface ServoDynamicsOptions {
  /** Hằng số thời gian τ (ms), mặc định 60 (ước lượng, chưa đo). */
  readonly tauMs?: number;
  /** Trần tốc độ (bước/giây), mặc định 3000 (ước lượng, chưa đo); `Infinity` để tắt. */
  readonly maxSpeed?: number;
  /** Bước tích phân (ms), mặc định 1. */
  readonly stepMs?: number;
}

/** Trạng thái ban đầu của một servo ảo. */
export interface VirtualServoOptions extends ServoDynamicsOptions {
  readonly id: number;
  /** Vị trí cơ học ban đầu (bước encoder), mặc định 2048. */
  readonly actual?: number;
  /** Điện áp (đơn vị 0,1 V), mặc định 120. */
  readonly voltage?: number;
  /** Nhiệt độ (°C), mặc định 30. */
  readonly temperature?: number;
  /** Chặn cơ khí: vị trí cơ học (bước) không ra ngoài `[lo, hi]` (tay ảo); mặc định không chặn. */
  readonly stops?: { readonly lo: number; readonly hi: number };
}

/** Địa chỉ đầu vùng SRAM (Torque_Enable); địa chỉ nhỏ hơn thuộc EEPROM. */
export const VSTS_EEPROM_END = 40;

const RES = 4096;
const wrap = (v: number) => ((Math.round(v) % RES) + RES) % RES;

/** Một servo STS3215 ảo. */
export class VirtualServo {
  readonly mem = new Uint8Array(VSTS_MEMORY_SIZE);
  private actual: number;
  private velocity = 0;
  private lastT: number | null = null;
  private voltage: number;
  private temperature: number;
  private readonly tauMs: number;
  private readonly maxSpeed: number;
  private readonly stepMs: number;
  private readonly stops: { readonly lo: number; readonly hi: number } | null;
  /** Bản lưu vùng EEPROM (giữ qua `powerCycle`). */
  readonly flash = new Uint8Array(VSTS_EEPROM_END);
  /** Bit lỗi giả gộp vào byte lỗi của mọi gói trạng thái (VOLTAGE 1, ANGLE 2, OVERHEAT 4, OVERELE 8, OVERLOAD 32). */
  statusBits = 0;
  /** Khớp bị kẹt (lỗi giả): bật torque cũng không quay. */
  stalled = false;

  constructor(o: VirtualServoOptions) {
    this.tauMs = o.tauMs ?? 60;
    this.maxSpeed = o.maxSpeed ?? 3000;
    this.stepMs = o.stepMs ?? 1;
    this.stops = o.stops ?? null;
    this.actual = this.limit(o.actual ?? 2048);
    // giá trị mặc định của nhà sản xuất (ước lượng, chưa đo); Model_Number theo MODEL_NUMBER_TABLE
    this.setRaw('Firmware_Major_Version', 3);
    this.setRaw('Firmware_Minor_Version', 10);
    this.setRaw('Model_Number', 777);
    this.setRaw('ID', o.id);
    this.setRaw('Baud_Rate', 0);
    this.setRaw('Return_Delay_Time', 250);
    this.setRaw('Response_Status_Level', 1);
    this.setRaw('Min_Position_Limit', 0);
    this.setRaw('Max_Position_Limit', 4095);
    this.setRaw('Max_Temperature_Limit', 70);
    this.setRaw('Max_Voltage_Limit', 140);
    this.setRaw('Min_Voltage_Limit', 40);
    this.setRaw('Max_Torque_Limit', 1000);
    this.setRaw('P_Coefficient', 32);
    this.setRaw('D_Coefficient', 32);
    this.setRaw('Torque_Limit', 1000);
    this.setRaw('Lock', 1);
    this.voltage = o.voltage ?? 120;
    this.temperature = o.temperature ?? 30;
    this.setRaw('Present_Voltage', this.voltage);
    this.setRaw('Present_Temperature', this.temperature);
    this.syncPresent();
    this.set('Goal_Position', this.get('Present_Position'));
    this.flash.set(this.mem.subarray(0, VSTS_EEPROM_END));
  }

  /**
   * Tắt rồi bật nguồn: vùng EEPROM nạp lại từ bản lưu (giá trị ghi khi Lock = 1 mất), SRAM về mặc định
   * (torque tắt, Lock = 1, Goal = Present). Vị trí cơ học giữ nguyên.
   */
  powerCycle(): void {
    this.mem.set(this.flash, 0);
    this.mem.fill(0, VSTS_EEPROM_END);
    this.setRaw('Torque_Limit', 1000);
    this.setRaw('Lock', 1);
    this.setRaw('Present_Voltage', this.voltage);
    this.setRaw('Present_Temperature', this.temperature);
    this.velocity = 0;
    this.syncPresent();
    this.set('Goal_Position', this.get('Present_Position'));
  }

  /** Cập nhật Present_Voltage, Present_Temperature (lỗi giả), giữ qua `powerCycle`. */
  setSensors(o: { readonly voltage?: number; readonly temperature?: number }): void {
    if (o.voltage !== undefined) this.voltage = o.voltage;
    if (o.temperature !== undefined) this.temperature = o.temperature;
    this.setRaw('Present_Voltage', this.voltage);
    this.setRaw('Present_Temperature', this.temperature);
  }

  /** ID hiện tại (đọc từ thanh ghi ID). */
  get id(): number {
    return this.mem[VSTS_TABLE.ID.address]!;
  }

  /** Đọc thô (không giải mã dấu) một thanh ghi. */
  getRaw(name: VRegName): number {
    const s = VSTS_TABLE[name];
    const lo = this.mem[s.address]!;
    return s.size === 1 ? lo : lo | (this.mem[s.address + 1]! << 8);
  }

  /** Ghi thô một thanh ghi, bỏ qua kiểm chỉ-đọc (dùng cho cấu hình servo ảo). */
  setRaw(name: VRegName, raw: number): void {
    const s = VSTS_TABLE[name];
    this.mem[s.address] = raw & 0xff;
    if (s.size === 2) this.mem[s.address + 1] = (raw >> 8) & 0xff;
  }

  /** Đọc một thanh ghi đã giải mã sign-magnitude. */
  get(name: VRegName): number {
    const s = VSTS_TABLE[name];
    const raw = this.getRaw(name);
    return 'signBit' in s && s.signBit !== undefined ? decodeSignMagnitude(raw, s.signBit) : raw;
  }

  /** Ghi một thanh ghi theo giá trị có dấu (mã hoá sign-magnitude nếu có), bỏ qua kiểm chỉ-đọc. */
  set(name: VRegName, value: number): void {
    const s = VSTS_TABLE[name];
    this.setRaw(
      name,
      'signBit' in s && s.signBit !== undefined ? encodeSignMagnitude(value, s.signBit) : value,
    );
  }

  /** Đọc `length` byte từ `address` (lệnh READ). */
  readBytes(address: number, length: number): Uint8Array | null {
    if (address < 0 || length < 0 || address + length > this.mem.length) return null;
    return this.mem.slice(address, address + length);
  }

  /**
   * Ghi byte từ `address` (lệnh WRITE). Đụng byte chỉ-đọc hoặc ra ngoài bảng thì không ghi, trả `false`.
   * Byte EEPROM vào bản lưu khi Lock (theo giá trị trước lệnh ghi) bằng 0.
   */
  writeBytes(address: number, data: ArrayLike<number>): boolean {
    if (address < 0 || address + data.length > this.mem.length) return false;
    for (let i = 0; i < data.length; i++) if (VSTS_READ_ONLY_BYTES.has(address + i)) return false;
    const persist = this.getRaw('Lock') === 0;
    for (let i = 0; i < data.length; i++) {
      this.mem[address + i] = data[i]!;
      if (persist && address + i < VSTS_EEPROM_END) this.flash[address + i] = data[i]!;
    }
    return true;
  }

  /** Vị trí cơ học (bước encoder, số thực). */
  get actualPosition(): number {
    return this.actual;
  }

  /** Đặt vị trí cơ học (mô phỏng người dùng xoay tay khi tắt torque). */
  setActual(pos: number, nowMs?: number): void {
    if (nowMs !== undefined) this.update(nowMs);
    this.actual = this.limit(pos);
    this.velocity = 0;
    this.syncPresent();
  }

  /** Tích phân động học tới thời điểm `nowMs`, rồi cập nhật các thanh ghi Present_*. */
  update(nowMs: number): void {
    if (this.lastT === null) {
      this.lastT = nowMs;
      return;
    }
    const total = nowMs - this.lastT;
    if (total <= 0) return;
    this.lastT = nowMs;
    if (this.getRaw('Torque_Enable') === 0 || this.stalled) {
      // tắt torque hoặc bị kẹt: servo đứng yên (không có ngoại lực trong giả lập)
      this.velocity = 0;
      this.syncPresent();
      return;
    }
    const target = this.goalActual();
    const before = this.actual;
    let dt = total;
    while (dt > 1e-9) {
      const h = Math.min(this.stepMs, dt);
      let step = (target - this.actual) * (1 - Math.exp(-h / this.tauMs));
      const cap = (this.maxSpeed * h) / 1000;
      if (Math.abs(step) > cap) step = Math.sign(step) * cap;
      this.actual = this.limit(this.actual + step);
      dt -= h;
    }
    this.velocity = ((this.actual - before) * 1000) / total;
    this.syncPresent();
  }

  /** Cập nhật Present_* sau khi host ghi thanh ghi (offset, giới hạn, torque). */
  refresh(): void {
    this.syncPresent();
  }

  private limit(pos: number): number {
    return this.stops ? Math.min(this.stops.hi, Math.max(this.stops.lo, pos)) : pos;
  }

  /** Goal theo hệ cơ học, sau khi kẹp trong [Min, Max]_Position_Limit như servo thật. */
  private goalActual(): number {
    let goal = this.get('Goal_Position');
    const lo = this.getRaw('Min_Position_Limit');
    const hi = this.getRaw('Max_Position_Limit');
    if (lo < hi) goal = Math.min(hi, Math.max(lo, goal));
    return goal + this.get('Homing_Offset');
  }

  private syncPresent(): void {
    const present = wrap(this.actual - this.get('Homing_Offset'));
    this.set('Present_Position', present);
    this.set('Present_Velocity', Math.max(-32767, Math.min(32767, Math.round(this.velocity))));
    const moving =
      this.getRaw('Torque_Enable') !== 0 && Math.abs(this.goalActual() - this.actual) > 1;
    this.setRaw('Moving', moving ? 1 : 0);
  }
}
