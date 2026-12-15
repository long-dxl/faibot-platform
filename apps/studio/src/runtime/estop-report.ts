// SPDX-License-Identifier: Apache-2.0
// Đọc `detail` của `runtime.estop_incomplete` (PLAN 3.5 điểm 3: tay, motor, `sent`) thành danh sách tay
// chưa xác nhận tắt torque để hiện cho người dùng. `detail` của C7 chỉ chứa chuỗi, số, boolean nên danh sách
// đi dạng chuỗi phân tách bằng dấu phẩy. Runtime gửi `roles: 'leader,follower'`, `motors: 'follower.elbow_flex,…'`
// (dạng `vai.motor`) và `disconnected: 'follower'` (tay đã ngắt cổng mà chưa xác nhận tắt). Vẫn nhận dạng cũ
// `vai:motor` và `role` + `motors: 'elbow_flex,…'`.
import type { ArmRole, ContractError } from '@faibotic/contracts';

export interface UnconfirmedArm {
  readonly role: ArmRole;
  /** Motor chưa xác nhận; rỗng khi runtime chỉ báo theo tay. */
  readonly motors: readonly string[];
}

export interface EstopIncompleteInfo {
  readonly arms: readonly UnconfirmedArm[];
  /** Gói tắt torque đã ra transport ít nhất một lần; `undefined` khi runtime không báo. */
  readonly sent: boolean | undefined;
  /** Tay đã ngắt kết nối mà chưa xác nhận tắt torque (`detail.disconnected`); servo có thể vẫn giữ lực. */
  readonly disconnected: readonly ArmRole[];
}

const ROLES: readonly ArmRole[] = ['leader', 'follower'];
const isRole = (s: string): s is ArmRole => (ROLES as readonly string[]).includes(s);
const list = (v: unknown): string[] =>
  typeof v === 'string'
    ? v
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x.length > 0)
    : [];

export function estopIncompleteInfo(e: Pick<ContractError, 'detail'>): EstopIncompleteInfo {
  const d = e.detail ?? {};
  const motors = new Map<ArmRole, string[]>();
  const add = (role: ArmRole, motor?: string) => {
    const m = motors.get(role) ?? [];
    if (motor && !m.includes(motor)) m.push(motor);
    motors.set(role, m);
  };
  const single = typeof d['role'] === 'string' && isRole(d['role']) ? d['role'] : undefined;
  for (const r of [...list(d['roles']), ...(single ? [single] : [])]) if (isRole(r)) add(r);
  for (const item of list(d['motors'])) {
    // Tách ở dấu `.` hoặc `:` đầu tiên: tên motor SO-101 không chứa hai dấu này.
    const cut = item.search(/[.:]/);
    const a = cut < 0 ? item : item.slice(0, cut);
    const b = cut < 0 ? undefined : item.slice(cut + 1);
    if (b !== undefined && b.length > 0 && isRole(a)) add(a, b);
    else if (single && cut < 0) add(single, a);
  }
  const disconnected = ROLES.filter((r) => list(d['disconnected']).includes(r));
  for (const r of disconnected) if (!motors.has(r)) add(r);
  const arms = ROLES.filter((r) => motors.has(r)).map((role) => ({
    role,
    motors: motors.get(role) ?? [],
  }));
  const sent = typeof d['sent'] === 'boolean' ? d['sent'] : undefined;
  return { arms, sent, disconnected };
}
