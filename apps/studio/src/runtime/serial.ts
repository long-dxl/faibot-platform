// SPDX-License-Identifier: Apache-2.0
// Xin quyền một cổng WebSerial cho runtime (chỉ cấp quyền theo origin, không mở cổng, không gửi byte).
// Runtime mở cổng theo chỉ số trong `getPorts()` (C5 `ArmConnectRequest.buses[].portIndex`).

interface SerialLike {
  requestPort(): Promise<unknown>;
  getPorts(): Promise<unknown[]>;
}

function serial(): SerialLike | null {
  const s = (navigator as Navigator & { serial?: SerialLike }).serial;
  return s ?? null;
}

export function hasWebSerial(): boolean {
  return serial() !== null;
}

/** Người dùng chọn một cổng; trả chỉ số của cổng đó trong `getPorts()`, `null` nếu huỷ chọn. */
export async function pickSerialPort(): Promise<number | null> {
  const s = serial();
  if (s === null) return null;
  let port: unknown;
  try {
    port = await s.requestPort();
  } catch {
    return null;
  }
  const ports = await s.getPorts();
  const i = ports.indexOf(port);
  return i < 0 ? null : i;
}
