// SPDX-License-Identifier: Apache-2.0
// TM.8 (PLAN §3.15 mục E): VirtualM1 trên một bus ảo 20 ID; tư thế `home`, `ready` của tree.gen.ts đọc lại qua bus
// đúng tới 1 bước; cặp ghép đôi gắn cùng góc khớp (servo B đối xứng); động học bậc 1; lift chỉ đọc khi không bật
// torque; VirtualRig.arm(role, 'faibot_m1').
import { describe, expect, it } from 'vitest';
import {
  BROADCAST_ID,
  buildPacket,
  decodeSignMagnitude,
  INST,
  M1_SIM_PA_PAIRS,
  m1SimServos,
  M1_TREE_JOINTS,
  M1_TREE_POSES,
  ManualClock,
  STS3095_MODEL_NUMBER_SIM,
  VirtualArm,
  VirtualM1,
  VirtualRig,
} from '../src/index.ts';
import { syncRead, syncWrite, transact, u16 } from './m1-helpers.ts';

/** Bản ghép đôi P-A trên một bus `main` (đường mã lịch sử, `paired`); P-L ba bus như robot v0.5: m1-v05.test.ts. */
const PA = { paired: true, buses: 'bench' } as const;
const PA_SERVOS = m1SimServos(true);

const ALL_IDS = PA_SERVOS.map((s) => s.id);
const STEPS_PER_RAD = 4096 / (2 * Math.PI);
const ADDR = { model: 3, mode: 33, torque: 40, goal: 42, present: 56, load: 60 } as const;
const enc15 = (v: number) => (v < 0 ? 0x8000 | -v : v);

/** Raw mong đợi theo `default_calibration(mirror=True)` của SDK M1, viết lại tay (không dùng hàm của sim). */
function expectedRaw(name: string, q: Readonly<Record<string, number>>): number {
  if (name === 'lift') return q['lift']! * 43460;
  if (name.endsWith('_gripper')) return 2048 + (852 * q[name]!) / 100;
  if (name.endsWith('_b')) return 2048 - q[name.slice(0, -2)]! * STEPS_PER_RAD;
  return 2048 + q[name]! * STEPS_PER_RAD;
}

async function readPositions(m1: VirtualM1, ids = ALL_IDS): Promise<Map<number, number>> {
  const r = await syncRead(m1.bus('main'), ADDR.present, 2, ids);
  return new Map([...r].map(([id, x]) => [id, decodeSignMagnitude(u16(x.data), 15)]));
}

describe('VirtualM1: bảng servo', () => {
  it('m1.ids (P-A): 22 ID không trùng; 15 khớp, 4 servo B, 3 bánh xe 13–15, lift 16; cặp vai, khuỷu hai bên', () => {
    expect(new Set(ALL_IDS).size).toBe(22);
    expect([...ALL_IDS].sort((a, b) => a - b)).toEqual(Array.from({ length: 22 }, (_, i) => i + 1));
    const by = (role: string) => PA_SERVOS.filter((s) => s.role === role).map((s) => s.id);
    expect(by('wheel')).toEqual([13, 14, 15]);
    expect(by('pair_b')).toEqual([17, 18, 19, 20]);
    expect(by('joint')).toHaveLength(15);
    expect(Object.keys(M1_SIM_PA_PAIRS).sort()).toEqual([
      'left_elbow',
      'left_shoulder',
      'right_elbow',
      'right_shoulder',
    ]);
    // 15 khớp có servo trùng đúng 15 khớp của tree.gen.ts
    const joints = new Set(PA_SERVOS.filter((s) => s.role === 'joint').map((s) => s.joint));
    expect([...joints].sort()).toEqual(M1_TREE_JOINTS.map((j) => j.name).sort());
    const m1 = new VirtualM1(PA);
    expect(m1.bus('main').servos.map((s) => s.id)).toEqual(ALL_IDS);
  });

  it('m1.ping: 22 servo trả lời PING quảng bá; model STS3095 ở pan, vai, khuỷu, lift; bánh xe MODE_WHEEL, torque tắt', async () => {
    const m1 = new VirtualM1(PA);
    const ping = await transact(m1.bus('main'), buildPacket(BROADCAST_ID, INST.PING), 22);
    expect([...ping.keys()].sort((a, b) => a - b)).toEqual([...ALL_IDS].sort((a, b) => a - b));
    const model = await syncRead(m1.bus('main'), ADDR.model, 2, ALL_IDS);
    for (const s of PA_SERVOS) {
      expect(u16(model.get(s.id)!.data), s.name).toBe(
        s.model === 'sts3095' ? STS3095_MODEL_NUMBER_SIM : 777,
      );
    }
    const mode = await syncRead(m1.bus('main'), ADDR.mode, 1, ALL_IDS);
    const torque = await syncRead(m1.bus('main'), ADDR.torque, 1, ALL_IDS);
    for (const s of PA_SERVOS) {
      expect(mode.get(s.id)!.data[0], s.name).toBe(s.role === 'wheel' ? 1 : 0);
      expect(torque.get(s.id)!.data[0], s.name).toBe(0);
    }
  });
});

describe('VirtualM1: TM.8 tư thế đọc lại qua bus', () => {
  for (const pose of ['home', 'ready'] as const) {
    it(`m1.pose.${pose}: 19 servo khớp đọc đúng raw của tree.gen.ts tới 1 bước (tạo sẵn và setPose)`, async () => {
      const q = M1_TREE_POSES[pose]!;
      for (const m1 of [
        new VirtualM1({ ...PA, pose }),
        (() => {
          const m = new VirtualM1({ ...PA, pose: 'straight' });
          m.setPose(pose);
          return m;
        })(),
      ]) {
        const got = await readPositions(m1);
        for (const s of PA_SERVOS) {
          if (s.role === 'wheel') continue;
          expect(Math.abs(got.get(s.id)! - expectedRaw(s.name, q)), s.name).toBeLessThanOrEqual(1);
        }
        // quy về khớp như SDK (servo chính): lệch không quá 1 bước
        const j = m1.joints();
        for (const jt of M1_TREE_JOINTS) {
          const step =
            jt.name === 'lift' ? 1 / 43460 : jt.unit === 'pct' ? 100 / 852 : 1 / STEPS_PER_RAD;
          expect(Math.abs(j[jt.name]! - q[jt.name]!), jt.name).toBeLessThanOrEqual(step);
        }
      }
    });
  }

  it('m1.pose.lift: lift đọc số bước từ đáy (home 0 m = 0, rest 0,45 m = 19.557, 43.460 bước/m)', async () => {
    const m1 = new VirtualM1({ ...PA, pose: 'home' });
    expect((await readPositions(m1, [16])).get(16)).toBe(0);
    m1.setPose('rest');
    expect((await readPositions(m1, [16])).get(16)).toBe(19557);
    const raw = await syncRead(m1.bus('main'), ADDR.present, 2, [16]);
    expect(u16(raw.get(16)!.data)).toBe(19557);
  });
});

describe('VirtualM1: cơ khí', () => {
  it('m1.dyn: động học bậc 1, bật torque và ghi goal đối xứng cho cặp vai trái: chưa tới sau 20 ms, tới sau 1 s', async () => {
    const clock = new ManualClock();
    const m1 = new VirtualM1({ ...PA, clock, pose: 'ready' });
    const q0 = m1.joints()['left_shoulder']!;
    const q1 = q0 + 0.3;
    syncWrite(m1.bus('main'), ADDR.goal, 2, {
      2: Math.round(2048 + q1 * STEPS_PER_RAD),
      17: Math.round(2048 - q1 * STEPS_PER_RAD),
    });
    syncWrite(m1.bus('main'), ADDR.torque, 1, { 2: 1, 17: 1 });
    clock.advance(20);
    const mid = m1.joints()['left_shoulder']!;
    expect(mid).toBeGreaterThan(q0 + 0.01);
    expect(mid).toBeLessThan(q1 - 0.01);
    clock.advance(1000);
    const got = await readPositions(m1, [2, 17]);
    expect(Math.abs(got.get(2)! - (2048 + q1 * STEPS_PER_RAD))).toBeLessThanOrEqual(1);
    expect(Math.abs(got.get(17)! - (2048 - q1 * STEPS_PER_RAD))).toBeLessThanOrEqual(1);
  });

  it('m1.pair: chỉ servo chính bật torque thì servo B quay theo (đối xứng); chỉ servo B bật thì servo chính theo B', async () => {
    const clock = new ManualClock();
    const m1 = new VirtualM1({ ...PA, clock, pose: 'ready' });
    const q1 = 1.5;
    syncWrite(m1.bus('main'), ADDR.goal, 2, { 3: Math.round(2048 + q1 * STEPS_PER_RAD) });
    syncWrite(m1.bus('main'), ADDR.torque, 1, { 3: 1 });
    clock.advance(1000);
    let got = await readPositions(m1, [3, 19]);
    expect(Math.abs(got.get(3)! - (2048 + q1 * STEPS_PER_RAD))).toBeLessThanOrEqual(1);
    expect(Math.abs(got.get(19)! - (2048 - q1 * STEPS_PER_RAD))).toBeLessThanOrEqual(1);
    // đổi: chỉ servo B của khuỷu phải giữ lực
    const q2 = 0.5;
    syncWrite(m1.bus('main'), ADDR.goal, 2, { 20: Math.round(2048 - q2 * STEPS_PER_RAD) });
    syncWrite(m1.bus('main'), ADDR.torque, 1, { 20: 1 });
    clock.advance(1000);
    got = await readPositions(m1, [9, 20]);
    expect(Math.abs(got.get(9)! - (2048 + q2 * STEPS_PER_RAD))).toBeLessThanOrEqual(1);
    expect(Math.abs(m1.joints()['right_elbow']! - q2)).toBeLessThan(2 / STEPS_PER_RAD);
  });

  it('m1.pair.fight: cả hai giữ lực, goal servo B sai dấu (quên đảo): lệch > 3° và tải trái chiều bão hoà; goal đúng thì không lệch, tải bằng nhau', async () => {
    const clock = new ManualClock();
    const q1 = 0.5;
    const loads = async (m: VirtualM1) => {
      const r = await syncRead(m.bus('main'), ADDR.present, 6, [9, 20]);
      const pos = (id: number) => u16(r.get(id)!.data);
      const load = (id: number) => decodeSignMagnitude(u16(r.get(id)!.data, 4), 10);
      // khung khớp: servo B đảo chiều
      return {
        diffDeg: Math.abs(pos(9) - 2048 + (pos(20) - 2048)) / (4096 / 360),
        la: load(9),
        lbJoint: -load(20),
      };
    };
    const bad = new VirtualM1({ ...PA, clock, pose: 'straight' });
    syncWrite(bad.bus('main'), ADDR.goal, 2, {
      9: Math.round(2048 + q1 * STEPS_PER_RAD),
      20: Math.round(2048 + q1 * STEPS_PER_RAD), // sai: đáng ra 2048 − q1·S
    });
    syncWrite(bad.bus('main'), ADDR.torque, 1, { 9: 1, 20: 1 });
    for (let i = 0; i < 30; i++) {
      clock.advance(33);
      await syncRead(bad.bus('main'), ADDR.present, 2, [9, 20]);
    }
    const b = await loads(bad);
    expect(b.diffDeg).toBeGreaterThan(3);
    expect(b.la).toBe(1000);
    expect(b.lbJoint).toBe(-1000);
    // khớp dừng giữa hai goal (q1 và −q1), không chạy theo servo chính
    expect(Math.abs(bad.joints()['right_elbow']!)).toBeLessThan(0.05);

    const good = new VirtualM1({ ...PA, clock, pose: 'straight' });
    syncWrite(good.bus('main'), ADDR.goal, 2, {
      9: Math.round(2048 + q1 * STEPS_PER_RAD),
      20: Math.round(2048 - q1 * STEPS_PER_RAD),
    });
    syncWrite(good.bus('main'), ADDR.torque, 1, { 9: 1, 20: 1 });
    clock.advance(20);
    const mid = await loads(good);
    expect(mid.la).toBeGreaterThan(100); // đang chạy: cả hai cùng kéo
    expect(Math.abs(mid.la - mid.lbJoint)).toBeLessThanOrEqual(1);
    expect(mid.diffDeg).toBeLessThan(0.2);
    for (let i = 0; i < 30; i++) {
      clock.advance(33);
      await syncRead(good.bus('main'), ADDR.present, 2, [9, 20]);
    }
    const g = await loads(good);
    expect(g.diffDeg).toBeLessThan(0.2);
    expect(Math.abs(g.la)).toBeLessThanOrEqual(5);
    expect(Math.abs(g.lbJoint)).toBeLessThanOrEqual(5);
  });

  it('m1.pair.mean: hai goal nhất quán chiều nhưng khác nhau 0,2 rad thì khớp dừng ở trung bình, không theo servo chính', async () => {
    const clock = new ManualClock();
    const m1 = new VirtualM1({ ...PA, clock, pose: 'straight' });
    syncWrite(m1.bus('main'), ADDR.goal, 2, {
      2: Math.round(2048 + -0.2 * STEPS_PER_RAD),
      17: Math.round(2048 - -0.4 * STEPS_PER_RAD),
    });
    syncWrite(m1.bus('main'), ADDR.torque, 1, { 2: 1, 17: 1 });
    for (let i = 0; i < 30; i++) {
      clock.advance(33);
      await syncRead(m1.bus('main'), ADDR.present, 2, [2, 17]);
    }
    // joints() theo encoder servo chính, gồm xoắn đàn hồi nhỏ (≈ 0,02 rad)
    expect(m1.joints()['left_shoulder']).toBeCloseTo(-0.3, 1);
  });

  it('m1.lift: không bật torque thì lift không di chuyển dù nhận Goal; mọi gói ghi tới lift được ghi lại', async () => {
    const clock = new ManualClock();
    const m1 = new VirtualM1({ ...PA, clock, pose: 'ready' });
    const before = (await readPositions(m1, [16])).get(16)!;
    expect(before).toBe(8692);
    syncWrite(m1.bus('main'), ADDR.goal, 2, { 16: enc15(10000) });
    clock.advance(5000);
    expect((await readPositions(m1, [16])).get(16)).toBe(before);
    expect(m1.joints()['lift']).toBeCloseTo(0.2, 9);
    const w = m1.writesTo('lift');
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ instruction: INST.SYNC_WRITE, address: ADDR.goal });
    // servo khác không nhận gói này
    expect(m1.writesTo('left_pan')).toHaveLength(0);
  });

  it('m1.lift.torque: nếu có ai bật torque lift, lift chạy về goal với trần tốc độ của SDK (≈ 0,0145 m/s)', () => {
    const clock = new ManualClock();
    const m1 = new VirtualM1({ ...PA, clock, pose: 'ready' });
    syncWrite(m1.bus('main'), ADDR.goal, 2, { 16: enc15(19557) });
    syncWrite(m1.bus('main'), ADDR.torque, 1, { 16: 1 });
    clock.advance(1000);
    const after1s = m1.joints()['lift']!;
    expect(after1s - 0.2).toBeGreaterThan(0.0145 * 0.9);
    expect(after1s - 0.2).toBeLessThanOrEqual(0.0145 + 1e-9);
    expect(m1.writesTo('lift').map((r) => r.address)).toEqual([ADDR.goal, ADDR.torque]);
  });

  it('m1.lift.stop: chặn cứng ở 0,45 m: goal vượt chặn thì dừng ở 19.557, tải 1000 ‰ và bit OVERLOAD; goal về trong hành trình thì hết', async () => {
    const clock = new ManualClock();
    const m1 = new VirtualM1({ ...PA, clock, pose: 'rest' });
    m1.setPose({ lift: 0.44 });
    syncWrite(m1.bus('main'), ADDR.goal, 2, { 16: enc15(32767) });
    syncWrite(m1.bus('main'), ADDR.torque, 1, { 16: 1 });
    clock.advance(3000);
    let r = await syncRead(m1.bus('main'), ADDR.present, 6, [16]);
    expect(decodeSignMagnitude(u16(r.get(16)!.data), 15)).toBe(19557);
    expect(decodeSignMagnitude(u16(r.get(16)!.data, 4), 10)).toBe(1000);
    expect(r.get(16)!.error & 32).toBe(32);
    syncWrite(m1.bus('main'), ADDR.goal, 2, { 16: enc15(19000) });
    clock.advance(3000);
    r = await syncRead(m1.bus('main'), ADDR.present, 6, [16]);
    expect(decodeSignMagnitude(u16(r.get(16)!.data), 15)).toBe(19000);
    expect(r.get(16)!.error).toBe(0);
    expect(u16(r.get(16)!.data, 4)).toBe(0);
    // đặt tay cũng không qua chặn
    m1.setPose({ lift: -0.1 });
    expect(m1.joints()['lift']).toBeCloseTo(0, 9);
  });

  it('m1.estop: WRITE quảng bá Torque_Enable 0 tới đủ 22 servo, ghi lại ở cả 22', async () => {
    const m1 = new VirtualM1({ ...PA, faults: [{ kind: 'wheel_torque_on' }] });
    m1.bus('main').hostWrite(buildPacket(BROADCAST_ID, INST.WRITE, [ADDR.torque, 0]));
    const t = await syncRead(m1.bus('main'), ADDR.torque, 1, ALL_IDS);
    expect([...t.values()].every((r) => r.data[0] === 0)).toBe(true);
    for (const s of PA_SERVOS) expect(m1.writesTo(s.name), s.name).toHaveLength(1);
  });

  it('m1.load: Present_Load đọc được bằng một SYNC_READ 6 byte từ địa chỉ 56 cho 19 servo', async () => {
    const m1 = new VirtualM1(PA);
    const ids = PA_SERVOS.filter((s) => s.role !== 'wheel').map((s) => s.id);
    const r = await syncRead(m1.bus('main'), ADDR.present, 6, ids);
    expect(r.size).toBe(19);
    for (const x of r.values()) expect(x.data).toHaveLength(6);
  });
});

describe('VirtualRig.arm(role, type)', () => {
  it("m1.rig: 'faibot_m1' trả VirtualM1 (giữ qua các lần gọi, chung đồng hồ); không type hoặc so101_* vẫn là SO-101; loại lạ ném", () => {
    const clock = new ManualClock();
    const rig = new VirtualRig({ clock, m1: { follower: { pose: 'ready' } } });
    const m = rig.arm('follower', 'faibot_m1');
    expect(m).toBeInstanceOf(VirtualM1);
    expect(rig.arm('follower', 'faibot_m1')).toBe(m);
    expect(m.clock).toBe(clock);
    expect(m.joints()['lift']).toBeCloseTo(0.2, 9);
    expect(rig.arm('follower')).toBeInstanceOf(VirtualArm);
    expect(rig.arm('leader', 'so101_leader')).toBeInstanceOf(VirtualArm);
    expect(rig.arm('follower', 'so101_follower')).toBe(rig.arm('follower'));
    expect(rig.created).toHaveLength(2);
    expect(rig.createdM1).toEqual([m]);
    expect(() => rig.arm('follower', 'fake7_follower')).toThrow(RangeError);
  });
});
