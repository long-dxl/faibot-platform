// SPDX-License-Identifier: Apache-2.0
// Action đủ chiều cho phiên `record` khi bảng ghép chỉ lái một phần khớp của follower (Faibot M1, ADR ghi dataset M1,
// LOG-GD0 22/11): `action` luôn có đủ `names` của dataset (13 khớp với M1).
// - Khớp được lái theo bảng ghép: goal đã kẹp gửi tới servo (goal cuối của lớp an toàn), như trước.
// - Khớp không được lái và không khoá (ngoài bảng ghép, hoặc bị lớp an toàn chặn vì thiếu biên): goal đang giữ. Lúc vào
//   phiên `configure()` ghi Goal = Present cho mọi servo được bật torque, rồi runtime không gửi gì thêm tới khớp này, nên
//   goal đang giữ là vị trí đọc ngay sau `configure` (điểm tựa của phiên). C4 không có hàm đọc Goal_Position, nên giá
//   trị lấy từ lần đọc đó, không đọc thanh ghi Goal; trên bus ảo hai số trùng nhau từng bit.
// - Khớp khoá (`JointSpec.locked`, lift của M1): không bật torque, không có goal; action = vị trí đọc được ở tick đó.
//   Tick mất số đọc thì bỏ khoá này để bên ghi dùng action trước và đặt bit `held`.
// - Trục đế (khớp vận tốc, bản gọn): lệnh vận tốc đã gửi (sau kẹp trần, dốc, watchdog); đế khoá hay không được lái thì
//   0 (tài liệu bản gọn mục 5). Không bao giờ dùng vận tốc đọc làm action.
// Mọi khoá là khoá đầy đủ của khớp (`JointSpec.key`, vắng là `<khớp>.pos`), nên action luôn đủ `names` của dataset.
// Với bảng ghép đủ khớp (SO-101) mọi tập rỗng và action đúng bằng goal như cũ.
import type { JointSpec } from '@faibotic/contracts';
import { keyOfJoint } from '../safety/bounds.ts';

/** Cách lấy action cho các khớp follower runtime không ra lệnh trong phiên. */
export interface RecordActionFill {
  /** Goal đang giữ (`<khớp>.pos` → giá trị) của khớp không được lái, không khoá. */
  readonly hold: Readonly<Record<string, number>>;
  /** Khoá `<khớp>.pos` của khớp khoá: action = vị trí đọc ở tick. */
  readonly read: readonly string[];
  /** Khoá trục đế: action = 0 khi tick không có lệnh đế đã gửi. Vắng: không có. */
  readonly zero?: readonly string[];
}

/**
 * Dựng cách lấy action lúc vào phiên. `commanded`: khoá runtime ra lệnh (bảng ghép); `rejected`: khoá lớp an toàn chặn
 * (không bao giờ có goal); `anchor`: vị trí follower đọc ngay sau `configure`. Khớp không được lái mà `anchor` thiếu
 * hoặc không hữu hạn thì không có giá trị giữ (bên ghi báo `no_reading`, không bịa số).
 */
export function recordActionFill(
  joints: readonly Pick<JointSpec, 'name' | 'locked' | 'key' | 'command'>[],
  commanded: readonly string[],
  rejected: readonly string[],
  anchor: Readonly<Record<string, number>>,
): RecordActionFill {
  const sent = new Set(commanded.filter((k) => !rejected.includes(k)));
  const hold: Record<string, number> = {};
  const read: string[] = [];
  const zero: string[] = [];
  for (const j of joints) {
    const k = keyOfJoint(j);
    if (j.command === 'velocity') {
      zero.push(k);
      continue;
    }
    if (j.locked === true) {
      read.push(k);
      continue;
    }
    if (sent.has(k)) continue;
    const v = anchor[k];
    if (v !== undefined && Number.isFinite(v)) hold[k] = v;
  }
  return zero.length > 0 ? { hold, read, zero } : { hold, read };
}

/** Action của một tick: goal giữ, rồi vị trí đọc của khớp khoá, rồi goal thật (goal thật thắng nếu trùng khoá). */
export function recordAction(
  fill: RecordActionFill,
  goal: Readonly<Record<string, number>>,
  present: Readonly<Record<string, number>> | null,
): Readonly<Record<string, number>> {
  const zero = fill.zero ?? [];
  if (fill.read.length === 0 && zero.length === 0 && Object.keys(fill.hold).length === 0)
    return goal;
  const out: Record<string, number> = { ...fill.hold };
  for (const k of zero) out[k] = 0;
  if (present) {
    for (const k of fill.read) {
      const v = present[k];
      if (v !== undefined && Number.isFinite(v)) out[k] = v;
    }
  }
  return Object.assign(out, goal);
}
