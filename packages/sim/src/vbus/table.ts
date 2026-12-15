// SPDX-License-Identifier: Apache-2.0
// Bảng thanh ghi STS3215 của servo ảo, theo lerobot 0.6.1 tables.py (STS_SMS_SERIES_CONTROL_TABLE,
// STS_SMS_SERIES_ENCODINGS_TABLE). Bản này thuộc thiết bị ảo; test đối chiếu cùng fixture LeRobot
// với bảng trong contracts (C2), nên hai bản không lệch được. Khi contracts xuất lại driver/*,
// có thể dùng thẳng STS3215_CONTROL_TABLE của contracts.

/** Một thanh ghi: địa chỉ, số byte, chỉ-đọc, bit dấu sign-magnitude. */
export interface VRegister {
  readonly address: number;
  readonly size: 1 | 2;
  readonly readOnly: boolean;
  readonly signBit?: number;
}

const r = (address: number, size: 1 | 2, readOnly = false, signBit?: number): VRegister =>
  signBit === undefined ? { address, size, readOnly } : { address, size, readOnly, signBit };

/** Bảng thanh ghi STS3215 (đủ dòng, đúng thứ tự tables.py). */
export const VSTS_TABLE = {
  Firmware_Major_Version: r(0, 1, true),
  Firmware_Minor_Version: r(1, 1, true),
  Model_Number: r(3, 2, true),
  ID: r(5, 1),
  Baud_Rate: r(6, 1),
  Return_Delay_Time: r(7, 1),
  Response_Status_Level: r(8, 1),
  Min_Position_Limit: r(9, 2),
  Max_Position_Limit: r(11, 2),
  Max_Temperature_Limit: r(13, 1),
  Max_Voltage_Limit: r(14, 1),
  Min_Voltage_Limit: r(15, 1),
  Max_Torque_Limit: r(16, 2),
  Phase: r(18, 1),
  Unloading_Condition: r(19, 1),
  LED_Alarm_Condition: r(20, 1),
  P_Coefficient: r(21, 1),
  D_Coefficient: r(22, 1),
  I_Coefficient: r(23, 1),
  Minimum_Startup_Force: r(24, 2),
  CW_Dead_Zone: r(26, 1),
  CCW_Dead_Zone: r(27, 1),
  Protection_Current: r(28, 2),
  Angular_Resolution: r(30, 1),
  Homing_Offset: r(31, 2, false, 11),
  Operating_Mode: r(33, 1),
  Protective_Torque: r(34, 1),
  Protection_Time: r(35, 1),
  Overload_Torque: r(36, 1),
  Velocity_closed_loop_P_proportional_coefficient: r(37, 1),
  Over_Current_Protection_Time: r(38, 1),
  Velocity_closed_loop_I_integral_coefficient: r(39, 1),
  Torque_Enable: r(40, 1),
  Acceleration: r(41, 1),
  Goal_Position: r(42, 2, false, 15),
  Goal_Time: r(44, 2),
  Goal_Velocity: r(46, 2, false, 15),
  Torque_Limit: r(48, 2),
  Lock: r(55, 1),
  Present_Position: r(56, 2, true, 15),
  Present_Velocity: r(58, 2, true, 15),
  Present_Load: r(60, 2, true, 10),
  Present_Voltage: r(62, 1, true),
  Present_Temperature: r(63, 1, true),
  Status: r(65, 1, true),
  Moving: r(66, 1, true),
  Present_Current: r(69, 2, true),
  Goal_Position_2: r(71, 2, true),
  Moving_Velocity: r(80, 1),
  Moving_Velocity_Threshold: r(80, 1),
  DTs: r(81, 1),
  Velocity_Unit_factor: r(82, 1),
  Hts: r(83, 1),
  Maximum_Velocity_Limit: r(84, 1),
  Maximum_Acceleration: r(85, 1),
  'Acceleration_Multiplier ': r(86, 1),
} as const;

/** Tên thanh ghi của servo ảo. */
export type VRegName = keyof typeof VSTS_TABLE;

/** Kích thước bộ nhớ thanh ghi của servo ảo (byte). */
export const VSTS_MEMORY_SIZE = 128;

/** Tập địa chỉ byte chỉ-đọc (ghi vào là bị từ chối). */
export const VSTS_READ_ONLY_BYTES: ReadonlySet<number> = new Set(
  Object.values(VSTS_TABLE).flatMap((s) =>
    s.readOnly ? Array.from({ length: s.size }, (_, i) => s.address + i) : [],
  ),
);
