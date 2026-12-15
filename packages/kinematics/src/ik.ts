// SPDX-License-Identifier: Apache-2.0
// Tách từ mô phỏng F012 (repo web, commit 3cb1bf1, src/components/sim/sim-core.ts; không đổi tới 32ce0d2).
// Giữ nguyên thuật toán và hằng số; chỉ tách file, sửa import, thêm khẳng định kiểu cho chế độ strict.
// IK: DLS và giải tích (sim-core.ts dòng 198–421).
import { BODIES } from './model.gen.ts';
import { DEG, len, sub, wrapPi, type Pose, type V3 } from './math.ts';
import { BI, fk, J_ROLL, JOINTS } from './fk.ts';
import { tcpOf, tipsMinZ, type Tcp } from './tcp.ts';
import { clampJoint } from './collide.ts';
import { DMath } from './detmath.ts';

// ---------- IK (damped least squares, 4 khớp: vị trí + góc chúc) ----------
export const IK_MAX_STEP = 6 * DEG; // mỗi khung, mỗi khớp
export const TCP_MAX_JUMP = 0.02; // mỗi khung
const PITCH_W = 0.08;
const LAMBDA = 0.004;

function solve4(A: number[][], b: number[]): number[] {
  const n = 4;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    [M[c], M[p]] = [M[p]!, M[c]!];
    const d = M[c]![c] || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / d;
      for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  return M.map((r, i) => r[n]! / (r[i] || 1e-12));
}

const taskErr = (t: Tcp, target: V3, pitch: number) => [
  target[0] - t.p[0],
  target[1] - t.p[1],
  target[2] - t.p[2],
  PITCH_W * wrapPi(pitch - t.pitch),
];

// ---------- IK giải tích cho chuỗi phẳng (pan + 3 khớp song song), rồi tinh chỉnh bằng DLS ----------
export const PAN_AXIS: V3 = [BODIES[BI.shoulder!]!.pos[0]!, BODIES[BI.shoulder!]!.pos[1]!, 0];
// Không dùng trong mã F012; giữ nguyên để không đổi mã khi tách.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const toPlane = (p: V3, pan: number): V3 => {
  // về khung "pan = 0": quay quanh trục pan một góc -pan*PAN_SIGN
  const a = -pan * PAN_SIGN;
  const x = p[0] - PAN_AXIS[0];
  const y = p[1] - PAN_AXIS[1];
  return [x * DMath.cos(a) - y * DMath.sin(a), x * DMath.sin(a) + y * DMath.cos(a), p[2]];
};
let PAN_SIGN = 1;
let ROT_SIGN = 1;
// quay vector phẳng (r, z) một góc a theo chiều tăng khớp
const rot2 = (v: [number, number], a: number): [number, number] => {
  const c = DMath.cos(a * ROT_SIGN);
  const s = DMath.sin(a * ROT_SIGN);
  return [v[0] * c - v[1] * s, v[0] * s + v[1] * c];
};
const ang2 = (v: [number, number]) => DMath.atan2(v[1], v[0]) * ROT_SIGN;
{
  const q = [0, 0, 0, 0, 0, 0];
  const t0 = tcpOf(q).p;
  const q1 = [0.2, 0, 0, 0, 0, 0];
  const t1 = tcpOf(q1).p;
  const a0 = DMath.atan2(t0[1] - PAN_AXIS[1], t0[0] - PAN_AXIS[0]);
  const a1 = DMath.atan2(t1[1] - PAN_AXIS[1], t1[0] - PAN_AXIS[0]);
  PAN_SIGN = Math.sign(wrapPi(a1 - a0)) || 1;
  const P = fk(q);
  const S = P[BI.upper_arm!]!.p;
  const E0 = P[BI.lower_arm!]!.p;
  const E1 = fk([0, 0.3, 0, 0, 0, 0])[BI.lower_arm!]!.p;
  const v0: [number, number] = [E0[0] - S[0], E0[2] - S[2]];
  const v1: [number, number] = [E1[0] - S[0], E1[2] - S[2]];
  ROT_SIGN = 1;
  const guess = rot2(v0, 0.3);
  ROT_SIGN = Math.hypot(guess[0] - v1[0], guess[1] - v1[1]) < 1e-6 ? 1 : -1;
}
/** Nghiệm giải tích (2 nhánh khuỷu) cho tâm gắp tại target, góc chúc pitch, giữ cổ tay xoay roll */
export function analytic(target: V3, pitch: number, roll: number): number[][] {
  const z = [0, 0, 0, 0, roll, 0];
  const P = fk(z);
  const S = P[BI.upper_arm!]!.p;
  const E = P[BI.lower_arm!]!.p;
  const W = P[BI.wrist!]!.p;
  const T0 = tcpOf(z, P);
  const a1: [number, number] = [E[0] - S[0], E[2] - S[2]];
  const a2: [number, number] = [W[0] - E[0], W[2] - E[2]];
  const a3: [number, number] = [T0.p[0] - W[0], T0.p[2] - W[2]];
  const d = T0.p[1] - PAN_AXIS[1]; // lệch ngang của tâm gắp so với mặt phẳng cánh tay
  const rho = Math.hypot(target[0] - PAN_AXIS[0], target[1] - PAN_AXIS[1]);
  const r = Math.sqrt(Math.max(1e-8, rho * rho - d * d));
  const pan =
    (DMath.atan2(target[1] - PAN_AXIS[1], target[0] - PAN_AXIS[0]) - DMath.atan2(d, r)) * PAN_SIGN;
  const pitch0 = T0.pitch; // góc chúc khi 3 khớp = 0
  const sum = (pitch - pitch0) * 1; // dpitch/dq = +1 với cả 3 khớp
  const Tp: [number, number] = [r + PAN_AXIS[0] - S[0], target[2] - S[2]];
  const a3r = rot2(a3, sum);
  const Wt: [number, number] = [Tp[0] - a3r[0], Tp[1] - a3r[1]];
  const L1 = Math.hypot(...a1);
  const L2 = Math.hypot(...a2);
  const D = Math.min(L1 + L2 - 1e-6, Math.max(Math.abs(L1 - L2) + 1e-6, Math.hypot(...Wt)));
  const c = (D * D - L1 * L1 - L2 * L2) / (2 * L1 * L2);
  const out: number[][] = [];
  for (const sgn of [1, -1]) {
    const rel = sgn * DMath.acos(Math.max(-1, Math.min(1, c))); // góc giữa a1 và a2 sau quay
    const k1 = L1 + L2 * DMath.cos(rel);
    const k2 = L2 * DMath.sin(rel);
    const A1 = ang2(Wt) - DMath.atan2(k2, k1) * ROT_SIGN * ROT_SIGN;
    const th1 = A1 - ang2(a1);
    const th2 = A1 + rel - ang2(a2) - th1;
    const th12 = wrapPi(th1) + wrapPi(th2);
    out.push([wrapPi(pan), wrapPi(th1), wrapPi(th2), sum - th12]);
  }
  void pitch0;
  return out;
}

function dls(cur: number[], target: V3, pitch: number, iters: number): number[] {
  for (let it = 0; it < iters; it++) {
    const t = tcpOf(cur);
    const e = taskErr(t, target, pitch);
    if (Math.hypot(e[0]!, e[1]!, e[2]!) < 2e-5 && Math.abs(e[3]!) < PITCH_W * 0.0005) break;
    const J: number[][] = [[], [], [], []];
    const eps = 1e-5;
    for (let j = 0; j < 4; j++) {
      const qq = cur.slice();
      qq[j]! += eps;
      const t2 = tcpOf(qq);
      const d = [
        t2.p[0] - t.p[0],
        t2.p[1] - t.p[1],
        t2.p[2] - t.p[2],
        PITCH_W * wrapPi(t2.pitch - t.pitch),
      ];
      for (let r = 0; r < 4; r++) J[r]![j] = d[r]! / eps;
    }
    const A = [0, 1, 2, 3].map((r) =>
      [0, 1, 2, 3].map(
        (c) =>
          J[r]!.reduce((s, _, k) => s + J[r]![k]! * J[c]![k]!, 0) + (r === c ? LAMBDA * LAMBDA : 0),
      ),
    );
    const y = solve4(A, e);
    const next = cur.slice();
    for (let j = 0; j < 4; j++)
      next[j] = clampJoint(j, cur[j]! + J.reduce((s, row, r) => s + row[j]! * y[r]!, 0));
    cur = next;
  }
  return cur;
}

/** Góc chúc lớn nhất (≤ 90°) mà tư thế còn trong giới hạn khớp tại điểm target */
export function bestPitch(target: V3): number {
  const m = 4 * DEG; // chừa biên cho cổ tay xoay ±45°
  for (let p = 90; p >= 30; p -= 2) {
    const pr = p * DEG;
    const ok = [-Math.PI / 4, 0, Math.PI / 4].every((roll) =>
      analytic(target, pr, roll).some(
        (b) =>
          b.every((v, j) => v >= JOINTS[j]!.lo! + m && v <= JOINTS[j]!.hi! - m) &&
          len(sub(tcpOf([...b, roll, 0]).p, target)) < 5e-4,
      ),
    );
    if (ok) return pr;
  }
  return 60 * DEG;
}

/** Nghiệm mục tiêu (chưa giới hạn tốc độ): chọn nhánh gần tư thế hiện tại, trong giới hạn khớp */
/** Nghiệm đúng vị trí và góc chúc, mọi khớp trong giới hạn (chừa margin), gần tư thế q nhất; không có thì null */
export function exactAt(q: number[], target: V3, pitch: number, margin = 0): number[] | null {
  let best: number[] | null = null;
  let bestMove = Infinity;
  for (const s of analytic(target, pitch, q[J_ROLL]!)) {
    const sol = q.slice();
    let ok = true;
    for (let j = 0; j < 4; j++) {
      let v = s[j]!;
      while (v - q[j]! > Math.PI) v -= 2 * Math.PI;
      while (v - q[j]! < -Math.PI) v += 2 * Math.PI;
      if (v < JOINTS[j]!.lo! + margin || v > JOINTS[j]!.hi! - margin) ok = false;
      sol[j] = v;
    }
    if (!ok || len(sub(tcpOf(sol).p, target)) > 5e-4) continue;
    const move = sol.slice(0, 4).reduce((m, v, j) => m + Math.abs(v - q[j]!), 0);
    if (move < bestMove) {
      bestMove = move;
      best = sol;
    }
  }
  return best;
}

/**
 * Nghiệm mục tiêu (chưa giới hạn tốc độ). Ưu tiên giữ đúng vị trí tâm gắp: nếu góc chúc yêu cầu không đạt được
 * trong giới hạn khớp thì lấy góc chúc gần nhất còn đạt (tâm gắp không trôi ngang khi hạ/nâng). Ngoài tầm với thì DLS dừng ở biên.
 */
export function ikGoal(q: number[], target: V3, pitch: number): number[] {
  for (let d = 0; d <= 70; d += 2) {
    for (const sgn of d === 0 ? [1] : [1, -1]) {
      const p = pitch + sgn * d * DEG;
      const s = exactAt(q, target, p);
      if (s) return dls(s, target, p, 2);
    }
  }
  let best: number[] | null = null;
  let bestCost = Infinity;
  for (const s of analytic(target, pitch, q[J_ROLL]!)) {
    const seed = q.slice();
    for (let j = 0; j < 4; j++) {
      let v = s[j]!;
      while (v - q[j]! > Math.PI) v -= 2 * Math.PI;
      while (v - q[j]! < -Math.PI) v += 2 * Math.PI;
      seed[j] = clampJoint(j, v);
    }
    const sol = dls(seed, target, pitch, 6);
    const e = taskErr(tcpOf(sol), target, pitch);
    const cost =
      (Math.hypot(e[0]!, e[1]!, e[2]!) + Math.abs(e[3]!) * 0.5) * 20 +
      sol.slice(0, 4).reduce((m, v, j) => m + Math.abs(v - q[j]!), 0) * 0.01;
    if (cost < bestCost) {
      bestCost = cost;
      best = sol;
    }
  }
  const local = dls(q.slice(), target, pitch, 10);
  const el = taskErr(tcpOf(local), target, pitch);
  const lc =
    (Math.hypot(el[0]!, el[1]!, el[2]!) + Math.abs(el[3]!) * 0.5) * 20 +
    local.slice(0, 4).reduce((m, v, j) => m + Math.abs(v - q[j]!), 0) * 0.01;
  return lc < bestCost ? local : best!;
}

/**
 * Một khung IK: đưa tâm vùng gắp tới target và góc chúc tới pitch.
 * Bảo đảm: không vượt giới hạn khớp, mỗi khớp đổi ≤ 6°, tâm gắp dịch ≤ 20 mm, đầu ngàm không xuống dưới mặt bàn.
 * heldLow: điểm thấp nhất của vật đang cầm (để không kéo khối xuyên bàn).
 */
export function ikFrame(
  q: number[],
  target: V3,
  pitch: number,
  heldLow?: (poses: Pose[]) => number,
): number[] {
  const q0 = q.slice();
  const goal = ikGoal(q0, target, pitch);
  const next = q0.slice();
  for (let j = 0; j < 4; j++)
    next[j] = clampJoint(
      j,
      q0[j]! + Math.max(-IK_MAX_STEP, Math.min(IK_MAX_STEP, goal[j]! - q0[j]!)),
    );
  return guardStep(q0, next, tcpOf(q0), heldLow);
}

/** Cắt bước nếu tâm gắp nhảy > 20 mm hoặc ngàm/khối xuống dưới mặt bàn */
export function guardStep(
  q0: number[],
  q1: number[],
  t0: Tcp,
  heldLow?: (poses: Pose[]) => number,
): number[] {
  let s = 1;
  for (let k = 0; k < 12; k++) {
    const q = q0.map((v, i) => clampJoint(i, v + (q1[i]! - v) * s));
    const poses = fk(q);
    const t = tcpOf(q, poses);
    const low = Math.min(tipsMinZ(poses), heldLow ? heldLow(poses) : Infinity);
    const lowOk =
      low >= 0.0005 ||
      low >= Math.min(tipsMinZ(fk(q0)), heldLow ? heldLow(fk(q0)) : Infinity) - 1e-6;
    if (len(sub(t.p, t0.p)) <= TCP_MAX_JUMP * 0.95 && lowOk) return q;
    s *= 0.5;
  }
  return q0.slice();
}
