// SPDX-License-Identifier: Apache-2.0
// C2. Bus Feetech SCS/STS và bảng thanh ghi STS3215, theo lerobot 0.6.1
// `src/lerobot/motors/feetech/tables.py` (STS_SMS_SERIES_CONTROL_TABLE, STS_SMS_SERIES_ENCODINGS_TABLE)
// và SDK `scservo_sdk` (feetech-servo-sdk 1.0.0). Test đối chiếu: tools/compat/bus/fixtures/sts3215-tables.json.
import type { ErrorCodeOf } from '../infra/errors.ts';

/** Một thanh ghi: địa chỉ, số byte, chỉ-đọc hay không, bit dấu sign-magnitude (nếu có). */
export interface RegisterSpec {
  readonly address: number;
  readonly size: 1 | 2;
  readonly readOnly: boolean;
  /** Vị trí bit dấu theo `STS_SMS_SERIES_ENCODINGS_TABLE`; không có là số không dấu. */
  readonly signBit?: number;
}

/**
 * Bảng thanh ghi STS3215, đủ mọi dòng của `STS_SMS_SERIES_CONTROL_TABLE` v0.6.1, đúng thứ tự.
 * `readOnly` lấy theo chú thích `# read-only` trong tables.py. Tên giữ nguyên văn, kể cả
 * `'Acceleration_Multiplier '` có dấu cách cuối như trong tables.py.
 */
export const STS3215_CONTROL_TABLE = {
  Firmware_Major_Version: { address: 0, size: 1, readOnly: true },
  Firmware_Minor_Version: { address: 1, size: 1, readOnly: true },
  Model_Number: { address: 3, size: 2, readOnly: true },
  ID: { address: 5, size: 1, readOnly: false },
  Baud_Rate: { address: 6, size: 1, readOnly: false },
  Return_Delay_Time: { address: 7, size: 1, readOnly: false },
  Response_Status_Level: { address: 8, size: 1, readOnly: false },
  Min_Position_Limit: { address: 9, size: 2, readOnly: false },
  Max_Position_Limit: { address: 11, size: 2, readOnly: false },
  Max_Temperature_Limit: { address: 13, size: 1, readOnly: false },
  Max_Voltage_Limit: { address: 14, size: 1, readOnly: false },
  Min_Voltage_Limit: { address: 15, size: 1, readOnly: false },
  Max_Torque_Limit: { address: 16, size: 2, readOnly: false },
  Phase: { address: 18, size: 1, readOnly: false },
  Unloading_Condition: { address: 19, size: 1, readOnly: false },
  LED_Alarm_Condition: { address: 20, size: 1, readOnly: false },
  P_Coefficient: { address: 21, size: 1, readOnly: false },
  D_Coefficient: { address: 22, size: 1, readOnly: false },
  I_Coefficient: { address: 23, size: 1, readOnly: false },
  Minimum_Startup_Force: { address: 24, size: 2, readOnly: false },
  CW_Dead_Zone: { address: 26, size: 1, readOnly: false },
  CCW_Dead_Zone: { address: 27, size: 1, readOnly: false },
  Protection_Current: { address: 28, size: 2, readOnly: false },
  Angular_Resolution: { address: 30, size: 1, readOnly: false },
  Homing_Offset: { address: 31, size: 2, readOnly: false, signBit: 11 },
  Operating_Mode: { address: 33, size: 1, readOnly: false },
  Protective_Torque: { address: 34, size: 1, readOnly: false },
  Protection_Time: { address: 35, size: 1, readOnly: false },
  Overload_Torque: { address: 36, size: 1, readOnly: false },
  Velocity_closed_loop_P_proportional_coefficient: { address: 37, size: 1, readOnly: false },
  Over_Current_Protection_Time: { address: 38, size: 1, readOnly: false },
  Velocity_closed_loop_I_integral_coefficient: { address: 39, size: 1, readOnly: false },
  Torque_Enable: { address: 40, size: 1, readOnly: false },
  Acceleration: { address: 41, size: 1, readOnly: false },
  Goal_Position: { address: 42, size: 2, readOnly: false, signBit: 15 },
  Goal_Time: { address: 44, size: 2, readOnly: false },
  Goal_Velocity: { address: 46, size: 2, readOnly: false, signBit: 15 },
  Torque_Limit: { address: 48, size: 2, readOnly: false },
  Lock: { address: 55, size: 1, readOnly: false },
  Present_Position: { address: 56, size: 2, readOnly: true, signBit: 15 },
  Present_Velocity: { address: 58, size: 2, readOnly: true, signBit: 15 },
  Present_Load: { address: 60, size: 2, readOnly: true, signBit: 10 },
  Present_Voltage: { address: 62, size: 1, readOnly: true },
  Present_Temperature: { address: 63, size: 1, readOnly: true },
  Status: { address: 65, size: 1, readOnly: true },
  Moving: { address: 66, size: 1, readOnly: true },
  Present_Current: { address: 69, size: 2, readOnly: true },
  Goal_Position_2: { address: 71, size: 2, readOnly: true },
  Moving_Velocity: { address: 80, size: 1, readOnly: false },
  Moving_Velocity_Threshold: { address: 80, size: 1, readOnly: false },
  DTs: { address: 81, size: 1, readOnly: false },
  Velocity_Unit_factor: { address: 82, size: 1, readOnly: false },
  Hts: { address: 83, size: 1, readOnly: false },
  Maximum_Velocity_Limit: { address: 84, size: 1, readOnly: false },
  Maximum_Acceleration: { address: 85, size: 1, readOnly: false },
  'Acceleration_Multiplier ': { address: 86, size: 1, readOnly: false },
} as const satisfies Record<string, RegisterSpec>;

/** Tên thanh ghi STS3215: union đóng, không nhận string tự do. */
export type Reg = keyof typeof STS3215_CONTROL_TABLE;

/** Mã lệnh của giao thức Feetech (scservo_def.py). */
export const FEETECH_INSTRUCTION = {
  PING: 0x01,
  READ: 0x02,
  WRITE: 0x03,
  REG_WRITE: 0x04,
  ACTION: 0x05,
  SYNC_READ: 0x82,
  SYNC_WRITE: 0x83,
} as const;

/** Một mã lệnh Feetech. */
export type FeetechInstruction = (typeof FEETECH_INSTRUCTION)[keyof typeof FEETECH_INSTRUCTION];

/** Bit lỗi trong byte trạng thái của gói trả lời (protocol_packet_handler.py). */
export const FEETECH_ERROR_BIT = {
  VOLTAGE: 1,
  ANGLE: 2,
  OVERHEAT: 4,
  OVERELE: 8,
  OVERLOAD: 32,
} as const;

/** Hằng giao thức STS3215 dùng chung giữa driver và giả lập. */
export const STS3215 = {
  /** Số model trả về ở thanh ghi Model_Number (MODEL_NUMBER_TABLE). */
  modelNumber: 777,
  /** Độ phân giải vị trí (MODEL_RESOLUTION). */
  resolution: 4096,
  /** Baud mặc định của LeRobot. */
  defaultBaudRate: 1_000_000,
  /** Timeout gói mặc định của LeRobot (ms). */
  defaultTimeoutMs: 1000,
  /** ID quảng bá: không có gói trả lời. */
  broadcastId: 0xfe,
  /** ID lớn nhất gán được cho servo. */
  maxId: 0xfc,
} as const;

/** Thống kê bus cho UI và log QA. */
export interface BusStats {
  readonly txPackets: number;
  readonly rxErrors: number;
  readonly retries: number;
  readonly lastRoundTripMs: number;
}

/** Mã lỗi thuộc miền `bus`, chi tiết ở `driver/errors.ts`. */
export type BusErrorCode = ErrorCodeOf<'bus'>;

/**
 * Bus Feetech mức thanh ghi; giá trị đã giải mã sign-magnitude. Lỗi ném ra mang mã `bus.*`.
 * Lỗi đường truyền (`bus.timeout`, `bus.checksum`, `bus.garbage`, `bus.id_mismatch`) được thử lại:
 * 1 lần đầu + tối đa 3 lần thử lại = tối đa 4 lần thử. `syncWrite` không có gói trả lời nên không thử lại.
 * Mỗi lần thử có thời hạn, nên mọi lệnh kết thúc trong (số lần thử) × (thời hạn một lần).
 */
export interface FeetechBus {
  /** Ping một ID; không trả lời thì `null`. */
  ping(id: number): Promise<{ model: number } | null>;
  read(reg: Reg, id: number): Promise<number>;
  write(reg: Reg, id: number, value: number): Promise<void>;
  /** Một gói SYNC_READ cho nhiều servo. */
  syncRead(reg: Reg, ids: readonly number[]): Promise<Map<number, number>>;
  /** Một gói SYNC_WRITE cho nhiều servo, không có gói trả lời. */
  syncWrite(reg: Reg, values: ReadonlyMap<number, number>): Promise<void>;
  stats(): BusStats;
  /**
   * Đường khẩn (PLAN 3.5): bật chốt `halted` đồng bộ (mọi lệnh thường và lần thử lại sau đó ném `bus.halted`),
   * gửi ngay một WRITE `Torque_Enable = 0` tới ID quảng bá, gửi lại một gói khi lần thử đang dở kết thúc (hoặc
   * sau 2 ms nếu không có), rồi đọc lại Torque_Enable từng ID; ID còn bật thì WRITE theo ID có gói trạng thái.
   * Không ném lỗi.
   */
  emergencyTorqueOff(ids: readonly number[]): Promise<EmergencyBusReport>;
  /** Gỡ chốt `halted` (runtime gọi lúc `reset`). */
  resume(): void;
}

/** Kết quả đường khẩn của một bus. */
export interface EmergencyBusReport {
  /** Gói tắt torque đã ra transport ít nhất một lần. */
  readonly sent: boolean;
  /** ID đọc lại vẫn còn bật torque. */
  readonly stillOn: readonly number[];
  /** ID không trả lời lần đọc lại. */
  readonly silent: readonly number[];
}
