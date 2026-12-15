// SPDX-License-Identifier: Apache-2.0
// Độ phân giải theo model, chép từ `MODEL_RESOLUTION` trong
// lerobot v0.6.1 `src/lerobot/motors/feetech/tables.py`. `_normalize` dùng giá trị này trừ 1.

/** Số bước mỗi vòng của từng model Feetech (LeRobot 0.6.1). */
export const FEETECH_MODEL_RESOLUTION: Readonly<Record<string, number>> = {
  sts_series: 4096,
  sms_series: 4096,
  scs_series: 1024,
  sts3215: 4096,
  sts3250: 4096,
  sm8512bl: 4096,
  scs0009: 1024,
};

/** `FeetechMotorsBus.apply_drive_mode` ở LeRobot 0.6.1. */
export const FEETECH_APPLY_DRIVE_MODE = true;

/** `DEFAULT_PROTOCOL_VERSION` của `feetech.py` (STS3215 dùng protocol 0). */
export const FEETECH_PROTOCOL_VERSION = 0;

/** Địa chỉ và cỡ (byte) của ba thanh ghi `write_calibration` chạm tới, theo `STS_SMS_SERIES_CONTROL_TABLE`. */
export const FEETECH_CALIBRATION_REGISTERS = {
  Homing_Offset: [31, 2],
  Min_Position_Limit: [9, 2],
  Max_Position_Limit: [11, 2],
} as const satisfies Readonly<Record<string, readonly [number, number]>>;

/** Bit dấu sign-magnitude theo `STS_SMS_SERIES_ENCODINGS_TABLE` (chỉ phần calibration dùng). */
export const FEETECH_ENCODING_SIGN_BIT: Readonly<Partial<Record<string, number>>> = {
  Homing_Offset: 11,
};
