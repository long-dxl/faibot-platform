// SPDX-License-Identifier: Apache-2.0
// FK của Faibot M1 theo cây node sinh từ joints.json (`tree.gen.ts`), không giả định gốc node chỉ nằm trên trục x:
// mỗi node dời đúng `originRelM` (x, y, z) trong hệ node cha rồi quay quanh trục khớp. TCP lấy `M1_TCP_BY_SIDE_M`
// trong hệ node `*_wrist_roll`, nên lệch (y, z) của tâm kẹp khỏi trục cuộn quay theo góc cuộn như
// `kinematics._tcp_offset` của SDK. Hệ kết quả: hệ CAD của robot (gốc tâm đế, x trước, y trái, z lên), m.
import { M1_NODES, M1_TCP_BY_SIDE_M, M1_TREE_JOINTS, type M1TreeJointGen } from './tree.gen.ts';

export type M1Side = 'left' | 'right';
export type Vec3 = readonly [number, number, number];

/** Ma trận biến đổi cứng: R (3x3, theo hàng) và t. */
export interface M1Frame {
  readonly r: readonly number[];
  readonly t: Vec3;
}

const IDENT: M1Frame = { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] };

const mulR = (a: readonly number[], b: readonly number[]): number[] => {
  const o: number[] = [];
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      o.push(
        (a[i * 3] ?? 0) * (b[j] ?? 0) +
          (a[i * 3 + 1] ?? 0) * (b[3 + j] ?? 0) +
          (a[i * 3 + 2] ?? 0) * (b[6 + j] ?? 0),
      );
  return o;
};

const apply = (f: M1Frame, v: Vec3): Vec3 => {
  const r = f.r;
  return [
    (r[0] ?? 0) * v[0] + (r[1] ?? 0) * v[1] + (r[2] ?? 0) * v[2] + f.t[0],
    (r[3] ?? 0) * v[0] + (r[4] ?? 0) * v[1] + (r[5] ?? 0) * v[2] + f.t[1],
    (r[6] ?? 0) * v[0] + (r[7] ?? 0) * v[1] + (r[8] ?? 0) * v[2] + f.t[2],
  ];
};

/** Ma trận quay Rodrigues quanh trục đơn vị `a` một góc `q` (rad). */
const axisAngle = (a: Vec3, q: number): number[] => {
  const n = Math.hypot(a[0], a[1], a[2]);
  const [x, y, z] = [a[0] / n, a[1] / n, a[2] / n];
  const c = Math.cos(q);
  const s = Math.sin(q);
  const k = 1 - c;
  return [
    c + x * x * k,
    x * y * k - z * s,
    x * z * k + y * s,
    y * x * k + z * s,
    c + y * y * k,
    y * z * k - x * s,
    z * x * k - y * s,
    z * y * k + x * s,
    c + z * z * k,
  ];
};

const NODE = new Map(M1_NODES.map((n) => [n.name, n]));
const JOINT_OF_NODE = new Map<string, M1TreeJointGen>(M1_TREE_JOINTS.map((j) => [j.node, j]));

/**
 * Hệ của node `name` trong hệ robot (node `m1` lấy là hệ CAD, không quay sang glTF). Khớp quay: quay quanh `axis`
 * theo rad; kẹp (%) quay `% / 100 · openRad` quanh `axis` khi có `openRad` (hàm động AM-ARM200), không thì trượt
 * `travelM`; khớp tịnh tiến (lift, m) dời dọc `axis`. Khớp thiếu trong `q` lấy 0.
 */
export function m1NodeFrame(name: string, q: Readonly<Record<string, number>>): M1Frame {
  const chain: string[] = [];
  for (let n: string | null = name; n !== null;) {
    const node = NODE.get(n);
    if (!node) throw new Error(`m1 fk: không có node "${n}"`);
    chain.unshift(n);
    n = node.parent;
  }
  let f = IDENT;
  for (const n of chain) {
    const node = NODE.get(n);
    if (!node || node.parent === null) continue;
    let t = apply(f, node.originRelM);
    let r = f.r;
    const j = JOINT_OF_NODE.get(n);
    if (j) {
      const v = q[j.name] ?? 0;
      if (j.unit === 'rad') r = mulR(f.r, axisAngle(j.axis, v));
      else if (j.unit === 'pct' && j.openRad !== undefined)
        r = mulR(f.r, axisAngle(j.axis, (v / 100) * j.openRad));
      else {
        const d = j.unit === 'pct' ? (v / 100) * (j.travelM ?? 0) : v;
        const o = node.originRelM;
        t = apply(f, [o[0] + j.axis[0] * d, o[1] + j.axis[1] * d, o[2] + j.axis[2] * d]);
      }
    }
    f = { r, t };
  }
  return f;
}

/**
 * Tâm kẹp (TCP) của một tay trong hệ robot (m): `M1_TCP_BY_SIDE_M[side]` đặt trong hệ node `${side}_wrist_roll`.
 * Trùng `kinematics.arm_mount(side, lift) + kinematics.arm_fk(q, side)[0]` của SDK cùng commit (test so mẫu SDK).
 */
export function m1TcpFk(q: Readonly<Record<string, number>>, side: M1Side): Vec3 {
  return apply(m1NodeFrame(`${side}_wrist_roll`, q), M1_TCP_BY_SIDE_M[side]);
}
