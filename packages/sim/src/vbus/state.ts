// SPDX-License-Identifier: Apache-2.0
// Trạng thái thanh ghi của bus ảo: đặt trạng thái đầu (như servo đã có sẵn giá trị trong EEPROM) và chụp toàn
// bộ bộ nhớ, để so vết bus giữa LeRobot Python (qua pty) và Faibotic (T1.8).
import type { VirtualStsBus } from './bus.ts';
import type { VRegName } from './table.ts';

/** Giá trị thô theo tên thanh ghi, theo ID servo. */
export type RegisterInit = Readonly<Record<string, Readonly<Partial<Record<VRegName, number>>>>>;

/** Ảnh chụp bộ nhớ của một servo: toàn bộ bảng thanh ghi và bản lưu EEPROM. */
export interface ServoSnapshot {
  readonly mem: readonly number[];
  readonly flash: readonly number[];
}

/** Đặt giá trị thô vào thanh ghi (bỏ qua chỉ-đọc), ghi cả vào bản lưu EEPROM như giá trị có sẵn từ trước. */
export function applyRegisters(bus: VirtualStsBus, init: RegisterInit): void {
  for (const [id, regs] of Object.entries(init)) {
    const s = bus.servo(Number(id));
    if (!s) throw new RangeError(`không có servo ${id}`);
    for (const [name, v] of Object.entries(regs)) s.setRaw(name as VRegName, v);
    s.flash.set(s.mem.subarray(0, s.flash.length));
    s.refresh();
  }
}

/** Chụp bộ nhớ mọi servo, khoá là ID. */
export function snapshotRegisters(bus: VirtualStsBus): Record<string, ServoSnapshot> {
  const out: Record<string, ServoSnapshot> = {};
  for (const s of bus.servos) {
    s.update(bus.now());
    out[String(s.id)] = { mem: [...s.mem], flash: [...s.flash] };
  }
  return out;
}
