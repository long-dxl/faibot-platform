// SPDX-License-Identifier: Apache-2.0
// Tách từ mô phỏng F012 (repo web, commit 3cb1bf1, src/components/sim/sim-core.ts; không đổi tới 32ce0d2).
// Giữ nguyên thuật toán và hằng số; chỉ tách file, sửa import, thêm khẳng định kiểu cho chế độ strict.
// Lớp Sim: bước mô phỏng, điều khiển tay, Tự xếp, đo xuyên (sim-core.ts dòng 579–1174).
import {
  DMath,
  add,
  bestPitch,
  clampJoint,
  compose,
  CONTACT,
  CUBE,
  DEG,
  EX,
  exactAt,
  FIXED_JAW,
  fk,
  GRIP_ATTACH_PCT,
  GRIPPER_BODY,
  guardStep,
  HOLD_PCT,
  IK_MAX_STEP,
  ikFrame,
  inverse,
  J_GRIP,
  J_ROLL,
  JOINTS,
  len,
  minZ,
  MOVING_JAW,
  NJ,
  PAN_AXIS,
  pctOf,
  PUSH_EPS,
  qaxis,
  qmul,
  qrot,
  RCOL,
  robotBoxes,
  sat,
  scale,
  SELF_PAIRS,
  SLOP,
  sub,
  TABLE_EXEMPT,
  tcpOf,
  wrapPi,
  type Pose,
  type Q,
  type V3,
} from '@faibotic/kinematics';
import {
  AUTO_OPEN,
  BOX,
  BOX_PARTS,
  cubeObb,
  cubeYaw,
  footOverlap,
  halfExtYaw,
  inBox,
  layoutCubes,
  MIN_Z,
  SLOTS,
  snapRel,
  TRAVEL_Z,
  upright,
  type Cube,
} from './scene.ts';

// ---------- Mô phỏng ----------
export interface Input {
  move?: V3; // hướng di chuyển tâm gắp (thế giới, mỗi trục -1..1)
  pitch?: number; // -1..1
  roll?: number; // -1..1
  drag?: V3 | null; // điểm kéo tới (thế giới)
}

type Wp =
  | { kind: 'move'; p: V3; pitch: number; roll?: number | 'align'; cube?: number; pass?: boolean }
  | { kind: 'grip'; pct: number };

export const SPEED = {
  move: 0.15,
  auto: 0.16,
  pitch: 70 * DEG,
  roll: 120 * DEG,
  grip: 140,
  joint: 180 * DEG,
  slow: 0.3,
};
// Tư thế ban đầu: cánh tay dựng lên, gripper chúc về phía bàn (tính bằng IK để rõ ràng, không phải tư thế 0 gập)
export const HOME_TCP: V3 = [0.2, 0, 0.17];
export const HOME = (() => {
  const q = exactAt([0, -40 * DEG, 40 * DEG, 60 * DEG, 0, 0], HOME_TCP, 55 * DEG, 5 * DEG) ?? [
    0,
    -100 * DEG,
    85 * DEG,
    70 * DEG,
    0,
    0,
  ];
  q[4] = 0;
  q[5] = pctToQ(60);
  return q;
})();
function pctToQ(p: number) {
  return JOINTS[J_GRIP]!.lo! + (p / 100) * (JOINTS[J_GRIP]!.hi! - JOINTS[J_GRIP]!.lo!);
}

export class Sim {
  q: number[] = HOME.slice();
  target: V3 = [0, 0, 0];
  pitchTarget = 0;
  rollTarget: number | null = null;
  jointTarget: (number | null)[] = new Array<number | null>(NJ).fill(null);
  gripCmd = 60;
  cubes: Cube[] = [];
  held: Cube | null = null;
  slow = false;
  seed = 1;
  auto: {
    queue: Wp[];
    cube: number | null;
    t: number;
    skipped: Set<number>;
    stall: number;
    lastPct: number;
  } | null = null;
  time = 0;
  private prevPct = 60;
  holdPct = HOLD_PCT;
  private lastTcp: V3 = [0, 0, 0];

  constructor(seed = 1) {
    this.reset(seed);
  }
  reset(seed = this.seed) {
    this.seed = seed;
    this.q = HOME.slice();
    this.cubes = layoutCubes(seed);
    this.held = null;
    this.holdPct = HOLD_PCT;
    this.auto = null;
    this.gripCmd = pctOf(HOME[J_GRIP]!);
    this.prevPct = this.gripCmd;
    this.jointTarget.fill(null);
    this.rollTarget = null;
    this.syncTarget();
  }
  syncTarget() {
    const t = tcpOf(this.q);
    this.target = t.p.slice() as V3;
    this.pitchTarget = t.pitch;
    this.lastTcp = t.p.slice() as V3;
  }
  get pct() {
    return pctOf(this.q[J_GRIP]!);
  }
  get inBoxCount() {
    return this.cubes.filter(inBox).length;
  }
  tcp() {
    return tcpOf(this.q);
  }
  /** Đặt khớp trực tiếp (thanh trượt). i = 0..4 radian, 5 = % gripper */
  setJoint(i: number, v: number) {
    this.auto = null;
    if (i === J_GRIP) this.gripCmd = Math.min(100, Math.max(0, v));
    else this.jointTarget[i] = clampJoint(i, v);
  }
  setGrip(pct: number) {
    this.gripCmd = Math.min(100, Math.max(0, pct));
  }
  stopAuto() {
    this.auto = null;
    this.syncTarget();
  }
  startAuto() {
    this.jointTarget.fill(null);
    this.syncTarget();
    this.auto = { queue: [], cube: null, t: 0, skipped: new Set(), stall: 0, lastPct: -1 };
  }
  get autoDone() {
    return !this.auto;
  }

  /** Độ vi phạm va chạm tại tư thế q: [tay-bàn, tay-hộp, tay-tay, tay-khối]; khối bị tay chạm thì thử đẩy trượt trên mặt bàn */
  evalQ(q: number[]): { viol: number[]; pushes: (Pose | null)[] } {
    const poses = fk(q);
    const R = robotBoxes(poses);
    let table = 0;
    let wall = 0;
    let self = 0;
    let hit = 0;
    for (let i = 0; i < R.length; i++) {
      if (!TABLE_EXEMPT.has(RCOL[i]!.body)) table = Math.max(table, -minZ(R[i]!));
      for (const w of BOX_PARTS) wall = Math.max(wall, sat(R[i]!, w).depth);
    }
    for (const [i, j] of SELF_PAIRS) self = Math.max(self, sat(R[i]!, R[j]!).depth);
    const solid = R.slice();
    if (this.held?.rel) {
      const w = compose(poses[GRIPPER_BODY!]!, this.held.rel);
      const hb = cubeObb(w.p, w.q);
      table = Math.max(table, -minZ(hb));
      for (const p of BOX_PARTS) wall = Math.max(wall, sat(hb, p).depth);
      solid.push(hb);
    }
    const cur = this.cubes.map((c) => ({ p: c.p, q: c.q }));
    const pushes: (Pose | null)[] = this.cubes.map(() => null);
    const worstAt = (p: V3, qc: Q) => {
      const cb = cubeObb(p, qc);
      let w = { depth: -Infinity, n: [0, 0, 1] as V3, c: p };
      for (const b of solid) {
        const r = sat(b, cb);
        if (r.depth > w.depth) w = { ...r, c: b.c };
      }
      return w;
    };
    // đẩy trượt trên mặt bàn theo hướng thoát nhanh nhất
    const slide = (p0: V3, qc: Q) => {
      let p = p0;
      let w = worstAt(p, qc);
      for (let it = 0; it < 8 && w.depth > PUSH_EPS; it++) {
        const hl = Math.hypot(w.n[0], w.n[1]);
        if (hl < 0.25) {
          // chạm từ trên xuống (thường là mép/góc khối): thử trượt ngang ra xa tâm tay, tối đa 12 mm; đè giữa mặt thì chặn
          const away: V3 = [p[0] - w.c[0], p[1] - w.c[1], 0];
          const al = Math.hypot(away[0], away[1]);
          if (al < 1e-4) break;
          let found = false;
          for (let d = 0.001; d <= 0.012 + 1e-9; d += 0.001) {
            const p2: V3 = [p[0] + (away[0] / al) * d, p[1] + (away[1] / al) * d, p[2]];
            const w2 = worstAt(p2, qc);
            if (w2.depth <= PUSH_EPS) {
              p = p2;
              w = w2;
              found = true;
              break;
            }
          }
          if (!found) break;
          continue;
        }
        const d = Math.min(0.01, (w.depth + 0.0003) / hl);
        p = [p[0] + (w.n[0] / hl) * d, p[1] + (w.n[1] / hl) * d, p[2]];
        w = worstAt(p, qc);
      }
      return { p, depth: w.depth };
    };
    // hướng khép ngàm (trục x gripper) chiếu lên mặt bàn: khối kẹt giữa hai ngàm thì xoay nhẹ cho mặt song song ngàm
    const gx = qrot(poses[GRIPPER_BODY!]!.q, EX);
    const beta = DMath.atan2(gx[1], gx[0]);
    this.cubes.forEach((c, ci) => {
      if (c.held) return;
      const w0 = worstAt(c.p, c.q);
      if (w0.depth <= PUSH_EPS) return;
      let res = slide(c.p, c.q);
      let qc = c.q;
      if (res.depth > SLOP && Math.hypot(gx[0], gx[1]) > 0.5) {
        let dyaw = wrapPi(beta - cubeYaw(c));
        dyaw -= (Math.PI / 2) * Math.round(dyaw / (Math.PI / 2));
        for (const step of [4, 8, 12]) {
          if (Math.abs(dyaw) < 0.2 * DEG) break;
          const a = Math.sign(dyaw) * Math.min(Math.abs(dyaw), step * DEG);
          const q2 = qmul(qaxis([0, 0, 1], a), c.q);
          const r2 = slide(c.p, q2);
          if (r2.depth <= SLOP) {
            res = r2;
            qc = q2;
            break;
          }
        }
      }
      let ok = res.depth <= SLOP;
      if (ok) {
        const cb = cubeObb(res.p, qc);
        if (BOX_PARTS.some((b) => sat(b, cb).depth > SLOP * 0.5)) ok = false;
        else if (
          this.cubes.some(
            (o, oi) =>
              oi !== ci &&
              !o.held &&
              sat(cubeObb((pushes[oi] ?? cur[oi])!.p, (pushes[oi] ?? cur[oi])!.q), cb).depth >
                SLOP * 0.5,
          )
        )
          ok = false;
      }
      if (ok) pushes[ci] = { p: res.p, q: qc };
      else hit = Math.max(hit, w0.depth);
    });
    return { viol: [table, wall, self, hit], pushes };
  }
  /** Đi tới tư thế q1 nếu không làm va chạm nặng thêm; không được thì thử nửa bước, cuối cùng đứng yên */
  commit(q1: number[]): boolean {
    const q0 = this.q;
    const base = this.evalQ(q0).viol;
    for (const s of [1, 0.5, 0.25, 0.125]) {
      const q = q0.map((v, i) => v + (q1[i]! - v) * s);
      const e = this.evalQ(q);
      if (e.viol.every((v, i) => v <= Math.max(SLOP, base[i]! + 1e-6))) {
        e.pushes.forEach((p, i) => {
          if (p) {
            this.cubes[i]!.p = p.p;
            this.cubes[i]!.q = p.q;
          }
        });
        this.q = q;
        return s === 1;
      }
    }
    return false;
  }

  private heldLow = (poses: Pose[]) => {
    if (!this.held || !this.held.rel) return Infinity;
    const w = compose(poses[GRIPPER_BODY!]!, this.held.rel);
    let m = Infinity;
    for (const sx of [-1, 1])
      for (const sy of [-1, 1])
        for (const sz of [-1, 1])
          m = Math.min(
            m,
            add(w.p, qrot(w.q, [(sx * CUBE) / 2, (sy * CUBE) / 2, (sz * CUBE) / 2]))[2],
          );
    return m;
  };

  step(dt: number, input: Input = {}) {
    this.time += dt;
    const k = this.slow ? SPEED.slow : 1;
    const user = !!(input.drag || (input.move && len(input.move) > 0) || input.pitch || input.roll);
    if (user && this.auto) this.stopAuto();
    if (this.auto) this.runAuto(dt, k);

    // khớp đặt trực tiếp (thanh trượt): tiến dần tới đích
    const direct = this.jointTarget.some((v) => v !== null);
    if (direct && !user) {
      const q0 = this.q.slice();
      for (let i = 0; i < 5; i++) {
        const t = this.jointTarget[i];
        if (t === null) continue;
        const d = Math.max(-SPEED.joint * k * dt, Math.min(SPEED.joint * k * dt, t! - this.q[i]!));
        this.q[i] = clampJoint(i, this.q[i]! + Math.max(-IK_MAX_STEP, Math.min(IK_MAX_STEP, d)));
        if (Math.abs(t! - this.q[i]!) < 1e-6) this.jointTarget[i] = null;
      }
      const g = guardStep(q0, this.q, tcpOf(q0), this.heldLow);
      this.q = q0;
      this.commit(g);
      this.syncTarget();
    } else {
      if (user) this.jointTarget.fill(null);
      if (input.move) this.target = add(this.target, scale(input.move, SPEED.move * k * dt));
      if (input.drag) {
        const d = sub(input.drag, this.target);
        const m = 0.6 * k * dt;
        this.target =
          len(d) > m ? add(this.target, scale(d, m / len(d))) : (input.drag.slice() as V3);
      }
      if (input.pitch) {
        // góc chúc mong muốn có thể đang cao hơn góc đạt được (bị nới do giới hạn khớp): bắt đầu từ góc thật để phím phản hồi ngay
        const actual = tcpOf(this.q).pitch;
        if (
          Math.sign(input.pitch) !== Math.sign(this.pitchTarget - actual) &&
          Math.abs(this.pitchTarget - actual) > 2 * DEG
        )
          this.pitchTarget = actual;
        this.pitchTarget = Math.max(
          -20 * DEG,
          Math.min(90 * DEG, this.pitchTarget + input.pitch * SPEED.pitch * k * dt),
        );
      }
      this.target[2] = Math.max(MIN_Z, Math.min(0.42, this.target[2]));
      const r = Math.hypot(this.target[0], this.target[1]);
      if (r > 0.5)
        this.target = [(this.target[0] * 0.5) / r, (this.target[1] * 0.5) / r, this.target[2]];
      const before = tcpOf(this.q);
      const moving =
        len(sub(this.target, before.p)) > 1e-5 ||
        Math.abs(wrapPi(this.pitchTarget - before.pitch)) > 1e-4;
      if (moving) this.commit(ikFrame(this.q, this.target, this.pitchTarget, this.heldLow));
      // ngoài tầm với: kéo đích về sát biên để không "dồn" lệnh
      const t = tcpOf(this.q);
      const e = sub(this.target, t.p);
      const el = len(e);
      if (el > 0.004) this.target = add(t.p, scale(e, 0.004 / el));
      // góc chúc mong muốn KHÔNG bị kéo về góc đạt được: IK tự lấy góc gần nhất còn đạt, rồi trở lại khi về vùng thoải mái
    }
    // xoay cổ tay
    if (input.roll) this.rollTarget = null;
    const qr = this.q.slice();
    if (input.roll) qr[J_ROLL] = clampJoint(J_ROLL, qr[J_ROLL]! + input.roll * SPEED.roll * k * dt);
    else if (this.rollTarget !== null) {
      const d = this.rollTarget - qr[J_ROLL]!;
      const m = SPEED.roll * k * dt;
      qr[J_ROLL] = clampJoint(J_ROLL, qr[J_ROLL]! + Math.max(-m, Math.min(m, d)));
    }
    if (qr[J_ROLL] !== this.q[J_ROLL]) this.commit(qr);
    // gripper: khép tới khi ngàm chạm mặt khối thì dừng (commit chặn), mở thì thả
    const cur = this.pct;
    const m = SPEED.grip * k * dt;
    let next = cur + Math.max(-m, Math.min(m, this.gripCmd - cur));
    if (this.held && next < this.holdPct) next = this.holdPct;
    if (Math.abs(next - cur) > 1e-9) {
      const qg = this.q.slice();
      qg[J_GRIP] = clampJoint(J_GRIP, pctToQ(next));
      this.commit(qg);
    }
    this.updateGrasp();
    this.updateCubes(dt);
    this.lastTcp = tcpOf(this.q).p;
  }

  private updateGrasp() {
    const pct = this.pct;
    const poses = fk(this.q);
    const g = poses[GRIPPER_BODY!];
    if (this.held && pct > GRIP_ATTACH_PCT + 0.01) this.release(g!);
    else if (!this.held && pct <= GRIP_ATTACH_PCT && this.gripCmd < pct - 0.5) {
      // chỉ gắp khi hai ngàm cùng chạm khối (hai mặt đối diện), đang khép và gripper ≤ 30%
      const R = robotBoxes(poses);
      const gi = inverse(g!);
      for (const c of this.cubes) {
        if (c.vz !== 0) continue;
        const cb = cubeObb(c.p, c.q);
        const touch = (ids: number[]) => ids.some((i) => sat(R[i]!, cb).depth > -CONTACT);
        if (!touch(FIXED_JAW) || !touch(MOVING_JAW)) continue;
        const rel = compose(gi, { p: c.p, q: c.q });
        const snapped = snapRel(rel.q);
        const ang =
          2 *
          DMath.acos(
            Math.min(
              1,
              Math.abs(
                snapped[0] * rel.q[0] +
                  snapped[1] * rel.q[1] +
                  snapped[2] * rel.q[2] +
                  snapped[3] * rel.q[3],
              ),
            ),
          );
        c.held = true;
        c.vz = 0;
        c.rel = { p: rel.p, q: ang < 12 * DEG ? snapped : rel.q };
        this.held = c;
        this.holdPct = pct;
        break;
      }
    }
    this.prevPct = pct;
  }
  private release(g: Pose) {
    const c = this.held!;
    const w = compose(g, c.rel!);
    c.p = w.p;
    // giữ hướng lúc thả trong khi rơi (không xoay giật vào ngàm), chạm đáy mới đặt phẳng
    c.q = w.q;
    c.held = false;
    c.rel = null;
    c.vz = 0;
    this.held = null;
  }
  /** Khối đang rơi xuống ngang mép thành hộp: tâm gần lòng hộp thì trượt vào trong, không thì ra ngoài (làm khi khối đã rời ngàm) */
  private resolveWalls(c: Cube) {
    const dx = c.p[0] - BOX.c[0];
    const dy = c.p[1] - BOX.c[1];
    const he = halfExtYaw(upright(c.q));
    const outer = BOX.inner + BOX.wall + he;
    if (Math.abs(dx) >= outer || Math.abs(dy) >= outer) return;
    const fit = BOX.inner - he - 0.0005;
    if (Math.abs(dx) <= BOX.inner + BOX.wall / 2 && Math.abs(dy) <= BOX.inner + BOX.wall / 2) {
      c.p[0] = BOX.c[0] + Math.max(-fit, Math.min(fit, dx));
      c.p[1] = BOX.c[1] + Math.max(-fit, Math.min(fit, dy));
    } else if (Math.abs(dx) > Math.abs(dy)) c.p[0] = BOX.c[0] + Math.sign(dx) * (outer + 0.001);
    else c.p[1] = BOX.c[1] + Math.sign(dy) * (outer + 0.001);
  }
  /** Độ cao tâm khối khi nằm yên tại (x,y) */
  supportZ(c: Cube) {
    const inside =
      Math.abs(c.p[0] - BOX.c[0]) <= BOX.inner && Math.abs(c.p[1] - BOX.c[1]) <= BOX.inner;
    let z = (inside ? BOX.floor : 0) + CUBE / 2;
    for (const o of this.cubes) {
      if (o === c || o.held || o.p[2] >= c.p[2] - 1e-4) continue;
      if (footOverlap(o, c)) z = Math.max(z, o.p[2] + CUBE);
    }
    return z;
  }
  private updateCubes(dt: number) {
    const poses = fk(this.q);
    const g = poses[GRIPPER_BODY!];
    const order = [...this.cubes].sort((a, b) => a.p[2] - b.p[2]);
    for (const c of order) {
      if (c.held) {
        const w = compose(g!, c.rel!);
        c.p = w.p;
        c.q = w.q;
        continue;
      }
      const s = this.supportZ(c);
      // khối đang nghiêng (vừa thả) chạm đáy khi góc thấp nhất chạm mặt đỡ
      const hz = c.p[2] - minZ(cubeObb(c.p, c.q));
      if (c.p[2] - hz > s - CUBE / 2 + 1e-5) {
        c.vz -= 9.81 * dt;
        const nz = c.p[2] + c.vz * dt;
        if (nz - hz < BOX.h + 0.002) this.resolveWalls(c);
        const s2 = this.supportZ(c);
        if (nz - hz <= s2 - CUBE / 2) {
          c.p[2] = s2;
          c.vz = 0;
          c.q = upright(c.q);
        } else c.p[2] = nz;
      } else {
        if (Math.abs(hz - CUBE / 2) > 1e-4) c.q = upright(c.q);
        c.p[2] = s;
        c.vz = 0;
      }
    }
  }

  // ---------- Tự xếp ----------
  private planNext() {
    const a = this.auto!;
    const free = SLOTS.filter(
      (s) =>
        !this.cubes.some((c) => inBox(c) && Math.hypot(c.p[0] - s[0], c.p[1] - s[1]) < CUBE * 0.8),
    );
    const todo = this.cubes.filter((c) => !inBox(c) && !c.held && !a.skipped.has(c.id));
    if (this.held) {
      // đang cầm sẵn: đưa vào hộp
      const s = free[0] ?? BOX.c;
      a.cube = this.held.id;
      const now = this.tcp().p;
      const up: V3 = [now[0], now[1], TRAVEL_Z];
      a.queue = [
        ...(now[2] < TRAVEL_Z - 0.003 ? [{ kind: 'move', p: up, pitch: bestPitch(up) } as Wp] : []),
        ...this.dropPlan(s, up),
      ];
      return;
    }
    if (!todo.length || !free.length) {
      this.auto = null;
      this.syncTarget();
      return;
    }
    const t = this.tcp();
    todo.sort(
      (x, y) =>
        Math.hypot(x.p[0] - t.p[0], x.p[1] - t.p[1]) - Math.hypot(y.p[0] - t.p[0], y.p[1] - t.p[1]),
    );
    const c = todo[0];
    const s = free.sort(
      (x, y) =>
        Math.hypot(x[0] - c!.p[0], x[1] - c!.p[1]) - Math.hypot(y[0] - c!.p[0], y[1] - c!.p[1]),
    )[0];
    a.cube = c!.id;
    this.rollTarget = null;
    const up = TRAVEL_Z;
    const P = (p: V3) => bestPitch(p);
    const above: V3 = [c!.p[0], c!.p[1], up];
    const at: V3 = [c!.p[0], c!.p[1], Math.max(MIN_Z, c!.p[2] + 0.004)];
    const roll = this.planRoll(c!, at, P(at), above, P(above));
    const now = this.tcp().p;
    const rise: Wp[] =
      now[2] < up - 0.003
        ? [{ kind: 'move', p: [now[0], now[1], up], pitch: P([now[0], now[1], up]) }]
        : [];
    a.queue = [
      ...rise,
      { kind: 'grip', pct: AUTO_OPEN },
      ...this.arc([now[0], now[1], up], above),
      { kind: 'move', p: above, pitch: P(above), roll, cube: c!.id },
      { kind: 'move', p: at, pitch: P(at), roll, cube: c!.id },
      { kind: 'grip', pct: 0 },
      { kind: 'move', p: above, pitch: P(above) },
      ...this.dropPlan(s!, above),
    ];
  }
  /** Đi ngang ở độ cao an toàn theo cung tròn quanh trục đế (bán kính ≥ 17 cm), không cắt sát thân robot */
  private arc(from: V3, to: V3): Wp[] {
    const ax = PAN_AXIS;
    const r0 = Math.hypot(from[0] - ax[0], from[1] - ax[1]);
    const r1 = Math.hypot(to[0] - ax[0], to[1] - ax[1]);
    const a0 = DMath.atan2(from[1] - ax[1], from[0] - ax[0]);
    const da = wrapPi(DMath.atan2(to[1] - ax[1], to[0] - ax[0]) - a0);
    const n = Math.ceil(Math.abs(da) / (20 * DEG));
    const out: Wp[] = [];
    for (let i = 1; i < n; i++) {
      const t = i / n;
      const r = Math.max(0.17, r0 + (r1 - r0) * t);
      const p: V3 = [
        ax[0] + r * DMath.cos(a0 + da * t),
        ax[1] + r * DMath.sin(a0 + da * t),
        TRAVEL_Z,
      ];
      out.push({ kind: 'move', p, pitch: bestPitch(p), pass: true });
    }
    return out;
  }
  private dropPlan(s: [number, number], from: V3): Wp[] {
    const P = (p: V3) => bestPitch(p);
    const above: V3 = [s[0], s[1], TRAVEL_Z];
    // thả khi đầu ngàm còn trên mép thành hộp (khối rơi thẳng xuống đáy)
    const drop: V3 = [s[0], s[1], BOX.h + 0.02];
    return [
      ...this.arc(from, above),
      { kind: 'move', p: above, pitch: P(above) },
      { kind: 'move', p: drop, pitch: P(drop) },
      { kind: 'grip', pct: AUTO_OPEN },
      { kind: 'move', p: above, pitch: P(above) },
    ];
  }
  /**
   * Góc xoay cổ tay để gắp khối c: hai ngàm song song mặt khối, và tư thế hạ xuống (ngàm mở) không chạm khối khác,
   * thành hộp, mặt bàn. Trong 4 góc tương đương (lệch 90°) chọn góc không va chạm, gần 0 nhất.
   */
  private planRoll(c: Cube, at: V3, pAt: number, above: V3, pAbove: number): number {
    const beta = (q: number[]) => {
      const x = qrot(fk(q)[GRIPPER_BODY!]!.q, EX);
      return DMath.atan2(x[1], x[0]);
    };
    const seed = this.q.slice();
    seed[J_ROLL] = 0;
    const q0 = exactAt(seed, at, pAt) ?? seed;
    const q1 = q0.slice();
    q1[J_ROLL]! += 0.01;
    const sgn = Math.sign(wrapPi(beta(q1) - beta(q0))) || 1;
    let d = wrapPi(cubeYaw(c) - beta(q0));
    d -= (Math.PI / 2) * Math.round(d / (Math.PI / 2));
    const cands = [-2, -1, 0, 1, 2]
      .map((k) => sgn * d + (k * Math.PI) / 2)
      .filter((r) => r >= JOINTS[J_ROLL]!.lo! && r <= JOINTS[J_ROLL]!.hi!);
    cands.sort((x, y) => Math.abs(x) - Math.abs(y));
    const others = this.cubes.filter((o) => o !== c && !o.held).map((o) => cubeObb(o.p, o.q));
    const clear = (r: number) =>
      [
        [at, pAt],
        [above, pAbove],
      ].every(([p, pitch]) => {
        const s0 = this.q.slice();
        s0[J_ROLL] = r;
        const q = exactAt(s0, p as V3, pitch as number);
        if (!q) return false;
        q[J_GRIP] = pctToQ(AUTO_OPEN);
        const R = robotBoxes(fk(q));
        return R.every(
          (b, i) =>
            others.every((o) => sat(b, o).depth < -0.002) &&
            BOX_PARTS.every((w) => sat(b, w).depth < -0.002) &&
            (TABLE_EXEMPT.has(RCOL[i]!.body) || minZ(b) > 0.0005),
        );
      });
    return cands.find(clear) ?? cands[0] ?? 0;
  }
  private alignRoll(cubeId: number) {
    const c = this.cubes[cubeId];
    // góc của trục x gripper (hướng khép ngàm) chiếu lên mặt ngang
    const beta = (q: number[]) => {
      const g = fk(q)[GRIPPER_BODY!];
      const x = qrot(g!.q, [1, 0, 0]);
      return DMath.atan2(x[1], x[0]);
    };
    const b0 = beta(this.q);
    const q2 = this.q.slice();
    q2[J_ROLL]! += 0.01;
    const sgn = Math.sign(wrapPi(beta(q2) - b0)) || 1;
    let d = wrapPi(cubeYaw(c!) - b0);
    d = d - (Math.PI / 2) * Math.round(d / (Math.PI / 2));
    // các góc tương đương lệch 90°: khối mới thì chọn gần 0 (gá camera không quay vào thân), trong cùng khối thì giữ gần đích cũ (không lật qua lại)
    const t = this.q[J_ROLL]! + sgn * d;
    const ref = this.rollTarget ?? 0;
    this.rollTarget = clampJoint(J_ROLL, t - (Math.PI / 2) * Math.round((t - ref) / (Math.PI / 2)));
  }
  private runAuto(dt: number, k: number) {
    const a = this.auto!;
    if (!a.queue.length) {
      this.planNext();
      if (!this.auto) return;
    }
    const wp = a.queue[0];
    a.t += dt;
    if (a.t > 6 / k) {
      // không tới được: bỏ khối này
      if (a.cube !== null && !this.held) a.skipped.add(a.cube);
      a.queue = [];
      a.t = 0;
      if (this.held) this.gripCmd = 65;
      return;
    }
    if (wp!.kind === 'grip') {
      this.gripCmd = wp!.pct;
      const target = this.held && wp!.pct < this.holdPct ? this.holdPct : wp!.pct;
      a.stall = Math.abs(this.pct - a.lastPct) < 0.01 ? a.stall + 1 : 0;
      a.lastPct = this.pct;
      if (Math.abs(this.pct - target) < 0.5 || a.stall > 12) {
        a.stall = 0;
        a.queue.shift();
        a.t = 0;
        if (wp!.pct === 0 && !this.held && a.cube !== null) {
          // trượt: thử lại khối này một lần nữa từ đầu
          a.skipped.add(a.cube);
          a.queue = [];
        }
      }
      return;
    }
    if (wp!.roll === 'align' && wp!.cube !== undefined) this.alignRoll(wp!.cube);
    else if (typeof wp!.roll === 'number') this.rollTarget = wp!.roll;
    const d = sub(wp!.p, this.target);
    const m = SPEED.auto * k * dt;
    this.target = len(d) > m ? add(this.target, scale(d, m / len(d))) : (wp!.p.slice() as V3);
    const pm = SPEED.pitch * 1.5 * k * dt;
    this.pitchTarget += Math.max(-pm, Math.min(pm, wrapPi(wp!.pitch - this.pitchTarget)));
    const t = this.tcp();
    const rollOk =
      this.rollTarget === null || Math.abs(this.rollTarget - this.q[J_ROLL]!) < 2 * DEG;
    if (
      len(sub(t.p, wp!.p)) < (wp!.pass ? 0.006 : 0.0015) &&
      Math.abs(wrapPi(t.pitch - wp!.pitch)) < (wp!.pass ? 6 : 2) * DEG &&
      rollOk
    ) {
      a.queue.shift();
      a.t = 0;
      if (wp!.roll !== undefined && a.queue[0]?.kind !== 'move') this.rollTarget = null;
    }
  }
  /** Bước động có hoạt ảnh: để UI biết có cần vẽ lại */
  get busy() {
    return (
      !!this.auto ||
      this.jointTarget.some((v) => v !== null) ||
      (Math.abs(this.gripCmd - this.pct) > 0.5 &&
        !(this.held && this.gripCmd < HOLD_PCT && Math.abs(this.pct - HOLD_PCT) < 0.5)) ||
      this.cubes.some((c) => c.vz !== 0)
    );
  }
}

/** Độ xuyên lớn nhất (m) theo từng cặp, để kiểm: tay-khối, tay-hộp, tay-bàn, khối-khối, khối-hộp, tay-tay */
export function penetrations(sim: Sim) {
  const poses = fk(sim.q);
  const R = robotBoxes(poses);
  const out = {
    linkCube: 0,
    linkBox: 0,
    linkTable: 0,
    cubeCube: 0,
    cubeBox: 0,
    self: 0,
    heldJaw: 0,
  };
  const free = sim.cubes.filter((c) => !c.held);
  const solid = R.slice();
  if (sim.held?.rel) {
    const w = compose(poses[GRIPPER_BODY!]!, sim.held.rel);
    const hb = cubeObb(w.p, w.q);
    solid.push(hb);
    // khối đang cầm với hai ngàm: ôm, không cắm vào
    for (const i of [...FIXED_JAW, ...MOVING_JAW])
      out.heldJaw = Math.max(out.heldJaw, sat(R[i]!, hb).depth);
  }
  solid.forEach((b, i) => {
    if (i >= R.length || !TABLE_EXEMPT.has(RCOL[i]!.body))
      out.linkTable = Math.max(out.linkTable, -minZ(b));
    for (const p of BOX_PARTS) out.linkBox = Math.max(out.linkBox, sat(b, p).depth);
    for (const c of free) out.linkCube = Math.max(out.linkCube, sat(b, cubeObb(c.p, c.q)).depth);
  });
  for (const [i, j] of SELF_PAIRS) out.self = Math.max(out.self, sat(R[i]!, R[j]!).depth);
  for (let i = 0; i < free.length; i++) {
    const a = cubeObb(free[i]!.p, free[i]!.q);
    out.cubeBox = Math.max(out.cubeBox, ...BOX_PARTS.map((p) => sat(a, p).depth), -minZ(a));
    for (let j = i + 1; j < free.length; j++)
      out.cubeCube = Math.max(out.cubeCube, sat(a, cubeObb(free[j]!.p, free[j]!.q)).depth);
  }
  return out;
}
