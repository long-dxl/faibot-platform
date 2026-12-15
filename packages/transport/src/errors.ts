// SPDX-License-Identifier: Apache-2.0
// Lỗi của lớp transport, mang mã `bus.*` (C7).

/** Mã lỗi transport có thể ném. */
export type TransportErrorCode = 'bus.port_closed' | 'bus.disconnected';

/** Lỗi có mã, ném khi cổng chưa mở hoặc thiết bị bị rút. */
export class TransportError extends Error {
  readonly code: TransportErrorCode;
  constructor(code: TransportErrorCode, message: string) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
  }
}
