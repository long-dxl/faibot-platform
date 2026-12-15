// SPDX-License-Identifier: Apache-2.0
// Tách từ mô phỏng F012 (repo web, commit 3cb1bf1, src/components/sim/sim-core.ts; không đổi tới 32ce0d2).
// Giữ nguyên thuật toán và hằng số; chỉ tách file, sửa import, thêm khẳng định kiểu cho chế độ strict.
// Cảnh bàn: hộp, khối, bố trí theo seed (sim-core.ts dòng 423–577).
import {
  DMath,
  CUBE,
  cross,
  DEG,
  dot,
  exactAt,
  EX,
  EY,
  J_ROLL,
  obb,
  qaxis,
  qrot,
  type OBB,
  type Pose,
  type Q,
  type V3,
} from '@faibotic/kinematics';

// ---------- cảnh ----------
export const BOX = {
  c: [0.2, 0.13] as [number, number],
  inner: 0.045,
  wall: 0.004,
  h: 0.035,
  floor: 0.004,
};
/** 5 tấm của hộp (đáy + 4 thành) */
export const BOX_PARTS: OBB[] = (() => {
  const o = BOX.inner + BOX.wall;
  const I: Pose = { p: [BOX.c[0], BOX.c[1], 0], q: [1, 0, 0, 0] };
  return [
    obb(I, [0, 0, BOX.floor / 2], [o, o, BOX.floor / 2]),
    obb(I, [o - BOX.wall / 2, 0, BOX.h / 2], [BOX.wall / 2, o, BOX.h / 2]),
    obb(I, [-o + BOX.wall / 2, 0, BOX.h / 2], [BOX.wall / 2, o, BOX.h / 2]),
    obb(I, [0, o - BOX.wall / 2, BOX.h / 2], [o, BOX.wall / 2, BOX.h / 2]),
    obb(I, [0, -o + BOX.wall / 2, BOX.h / 2], [o, BOX.wall / 2, BOX.h / 2]),
  ];
})();
export const BOX_WALLS = BOX_PARTS.slice(1);
export const cubeObb = (p: V3, q: Q): OBB =>
  obb({ p, q }, [0, 0, 0], [CUBE / 2, CUBE / 2, CUBE / 2]);
/** Hai hình vuông (chiếu đáy khối) có chồng lên nhau không, có xét góc xoay */
export function footOverlap(a: Cube, b: Cube, shrink = 0.0005) {
  const ax = [qrot(a.q, EX), qrot(a.q, EY)].map((v) => [v[0], v[1]]);
  const bx = [qrot(b.q, EX), qrot(b.q, EY)].map((v) => [v[0], v[1]]);
  const T = [b.p[0] - a.p[0], b.p[1] - a.p[1]];
  const h = CUBE / 2 - shrink;
  for (const L0 of [...ax, ...bx]) {
    const l = Math.hypot(L0[0]!, L0[1]!);
    if (l < 1e-6) continue;
    const L = [L0[0]! / l, L0[1]! / l];
    const proj = (us: number[][]) =>
      h * us.reduce((s2, u) => s2 + Math.abs(u[0]! * L[0]! + u[1]! * L[1]!), 0);
    if (Math.abs(T[0]! * L[0]! + T[1]! * L[1]!) >= proj(ax) + proj(bx)) return false;
  }
  return true;
}
export const halfExtYaw = (q: Q) => {
  const x = qrot(q, EX);
  return (CUBE / 2) * (Math.abs(x[0]) + Math.abs(x[1]));
};
export const SLOTS: [number, number][] = [
  [-0.0215, -0.0215],
  [0.0215, -0.0215],
  [-0.0215, 0.0215],
  [0.0215, 0.0215],
].map(([dx, dy]) => [BOX.c[0] + dx!, BOX.c[1] + dy!]);
export const TRAVEL_Z = 0.07;
/** Độ mở gripper khi Tự xếp hạ xuống khối (đủ ôm khối 3 cm, không quệt khối bên cạnh) */
export const AUTO_OPEN = 36;
/** Độ mở của nút Mở gripper (phím Space): đủ ôm khối 3 cm, ngàm không vung ra quá xa đè lên khối bên cạnh */
export const OPEN_PCT = 45;
/** Tâm gắp không xuống thấp hơn: ngang tâm khối 3 cm trừ 3 mm (khỏi chìm khi giữ Q) */
export const MIN_Z = 0.018;
export const CUBE_COLORS = ['red', 'green', 'blue', 'yellow'] as const;

export interface Cube {
  id: number;
  color: (typeof CUBE_COLORS)[number];
  p: V3;
  q: Q;
  vz: number;
  held: boolean;
  rel: Pose | null;
}

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Gắp từ trên xuống (chúc 90°) được ở điểm p với mọi góc xoay cổ tay ±45°, mỗi khớp còn dư ≥ 10° tới giới hạn */
export function comfortable(p: V3): boolean {
  const base = [0, -60 * DEG, 60 * DEG, 60 * DEG, 0, 0];
  return [-Math.PI / 4, 0, Math.PI / 4].every((roll) => {
    const q = base.slice();
    q[J_ROLL] = roll;
    return exactAt(q, p, 90 * DEG, 10 * DEG) !== null;
  });
}

/** Vị trí khối theo seed: trong tầm với, cách nhau ≥ 5 cm, cách hộp ≥ 2 cm */
export function layoutCubes(seed: number): Cube[] {
  const rnd = mulberry32(seed);
  const cubes: Cube[] = [];
  const boxHalf = BOX.inner + BOX.wall + CUBE / 2 + 0.02;
  let guard = 0;
  while (cubes.length < 4 && guard++ < 10000) {
    const r = 0.12 + rnd() * 0.18;
    const ang = (-70 + rnd() * 85) * DEG;
    const x = 0.0388 + r * DMath.cos(ang);
    const y = r * DMath.sin(ang);
    if (Math.abs(x - BOX.c[0]) < boxHalf && Math.abs(y - BOX.c[1]) < boxHalf) continue;
    if (cubes.some((c) => Math.hypot(c.p[0] - x, c.p[1] - y) < 0.05)) continue;
    if (!comfortable([x, y, CUBE / 2]) || !comfortable([x, y, TRAVEL_Z])) continue;
    const yaw = (rnd() - 0.5) * 90 * DEG;
    cubes.push({
      id: cubes.length,
      color: CUBE_COLORS[cubes.length]!,
      p: [x, y, CUBE / 2],
      q: qaxis([0, 0, 1], yaw),
      vz: 0,
      held: false,
      rel: null,
    });
  }
  return cubes;
}

export const inBox = (c: Cube) =>
  !c.held &&
  Math.abs(c.p[0] - BOX.c[0]) <= BOX.inner &&
  Math.abs(c.p[1] - BOX.c[1]) <= BOX.inner &&
  c.p[2] < BOX.h + CUBE;

// làm tròn quay về dạng "mặt khối song song trục" so với khung ref
export function snapRel(qrel: Q): Q {
  // ma trận cột của qrel
  const cols = (
    [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ] as V3[]
  ).map((e) => qrot(qrel, e));
  const pick = (v: V3): V3 => {
    const i = [0, 1, 2].reduce((m, k) => (Math.abs(v[k]!) > Math.abs(v[m]!) ? k : m), 0);
    const o: V3 = [0, 0, 0];
    o[i] = Math.sign(v[i]!) || 1;
    return o;
  };
  const X = pick(cols[0]!);
  let Y = pick(cols[1]!);
  if (Math.abs(dot(X, Y)) > 0.5) Y = pick(cross(cols[2]!, cols[0]!));
  const Z = cross(X, Y);
  return matToQ(X, Y, Z);
}
export function matToQ(X: V3, Y: V3, Z: V3): Q {
  const m00 = X[0],
    m10 = X[1],
    m20 = X[2],
    m01 = Y[0],
    m11 = Y[1],
    m21 = Y[2],
    m02 = Z[0],
    m12 = Z[1],
    m22 = Z[2];
  const tr = m00 + m11 + m22;
  let q: Q;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    q = [0.25 * s, (m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s];
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = [(m21 - m12) / s, 0.25 * s, (m01 + m10) / s, (m02 + m20) / s];
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = [(m02 - m20) / s, (m01 + m10) / s, 0.25 * s, (m12 + m21) / s];
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = [(m10 - m01) / s, (m02 + m20) / s, (m12 + m21) / s, 0.25 * s];
  }
  const n = Math.hypot(...q);
  return q.map((v) => v / n) as Q;
}
/** Giữ góc xoay quanh trục đứng, đặt khối nằm phẳng */
export function upright(q: Q): Q {
  const s = snapRel(q);
  // tìm trục khối gần trục z thế giới nhất rồi quay phần dư về 0: dùng góc yaw của trục x hoặc y nằm ngang
  const axes = (
    [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ] as V3[]
  ).map((e) => qrot(q, e));
  const horiz = axes.find((a) => Math.abs(a[2]) < 0.7) ?? axes[0];
  const yaw = DMath.atan2(horiz![1], horiz![0]);
  void s;
  return qaxis([0, 0, 1], yaw);
}
export const cubeYaw = (c: Cube) => {
  const x = qrot(c.q, [1, 0, 0]);
  const y = qrot(c.q, [0, 1, 0]);
  const h = Math.abs(x[2]) < Math.abs(y[2]) ? x : y;
  return DMath.atan2(h[1], h[0]);
};
