// SPDX-License-Identifier: Apache-2.0
// Kiểm phía host trước khi gửi, và đổi byte lỗi của gói trạng thái sang mã lỗi `bus.*` (C7).
import { FEETECH_ERROR_BIT, STS3215_CONTROL_TABLE, type Reg } from '@faibotic/contracts';

/** Lỗi bus có mã, ném ra từ driver. */
export class BusError extends Error {
  readonly code: `bus.${string}`;
  readonly detail: Readonly<Record<string, number | string>>;
  constructor(
    code: `bus.${string}`,
    message: string,
    detail: Record<string, number | string> = {},
  ) {
    super(message);
    this.name = 'BusError';
    this.code = code;
    this.detail = detail;
  }
}

/** Chặn ghi thanh ghi chỉ-đọc (theo `readOnly` của C2) trước khi gửi gói. */
export function assertWritable(reg: Reg, id: number): void {
  if (STS3215_CONTROL_TABLE[reg].readOnly) {
    throw new BusError('bus.register_read_only', `${reg} chỉ đọc`, { reg, id });
  }
}

/** Đổi byte lỗi của gói trạng thái sang mã lỗi; 0 là không lỗi. Bit không có mã riêng ra `bus.servo_status`. */
export function statusErrorCode(error: number): `bus.${string}` | null {
  if (error === 0) return null;
  if (error & FEETECH_ERROR_BIT.VOLTAGE) return 'bus.low_voltage';
  if (error & FEETECH_ERROR_BIT.OVERHEAT) return 'bus.overheat';
  if (error & FEETECH_ERROR_BIT.OVERLOAD) return 'bus.stall';
  return 'bus.servo_status';
}
