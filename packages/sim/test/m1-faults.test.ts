// SPDX-License-Identifier: Apache-2.0
// TM.8 (PLAN §3.15 mục E): năm lỗi giả của M1 ảo bật tắt được (lệch cặp dần, một servo của cặp im lặng, servo báo
// quá tải, bánh xe đang bật torque lúc kết nối, tay ngoài giới hạn mềm lúc bật torque), cộng servo bỏ lỡ một
// SYNC_WRITE và lỗi đường truyền của VirtualStsBus đi qua tuỳ chọn `bus`.
import { describe, expect, it } from 'vitest';
import {
  BROADCAST_ID,
  buildPacket,
  decodeSignMagnitude,
  INST,
  m1SimServos,
  M1_TREE_JOINTS,
  ManualClock,
  VirtualM1,
} from '../src/index.ts';
import { syncRead, syncWrite, transact, u16 } from './m1-helpers.ts';

/** Bản ghép đôi P-A trên một bus `main` (đường mã lịch sử, `paired`); P-L ba bus như robot v0.5: m1-v05.test.ts. */
const PA = { paired: true, buses: 'bench' } as const;
const PA_SERVOS = m1SimServos(true);

const STEPS_PER_DEG = 4096 / 360;
const ADDR = { torque: 40, goal: 42, present: 56, load: 60 } as const;
const JOINT_IDS = PA_SERVOS.filter((s) => s.role !== 'wheel').map((s) => s.id);
const OVERLOAD = 32;

/** Lệch cặp (độ, theo khung khớp) giữa servo chính `a` và servo B `b` đọc qua bus. */
async function pairDiffDeg(m1: VirtualM1, a: number, b: number): Promise<number> {
  const r = await syncRead(m1.bus('main'), ADDR.present, 2, [a, b]);
  const pa = u16(r.get(a)!.data) - 2048;
  const pb = -(u16(r.get(b)!.data) - 2048);
  return Math.abs(pa - pb) / STEPS_PER_DEG;
}

describe('VirtualM1: lỗi giả', () => {
  it('m1.fault.pair_drift: lệch cặp tăng dần theo thời gian (1°/s), dừng ở maxDeg; clear thì về 0', async () => {
    const clock = new ManualClock();
    const m1 = new VirtualM1({ ...PA, clock, pose: 'ready' });
    expect(await pairDiffDeg(m1, 2, 17)).toBeLessThan(0.1);
    const h = m1.inject({ kind: 'pair_drift', joint: 'left_shoulder', degPerS: 1, maxDeg: 6 });
    clock.advance(2000);
    const d2 = await pairDiffDeg(m1, 2, 17);
    clock.advance(2000);
    const d4 = await pairDiffDeg(m1, 2, 17);
    expect(d2).toBeCloseTo(2, 0);
    expect(d4).toBeCloseTo(4, 0);
    clock.advance(10_000);
    expect(await pairDiffDeg(m1, 2, 17)).toBeCloseTo(6, 0);
    // cặp khác không lệch
    expect(await pairDiffDeg(m1, 8, 18)).toBeLessThan(0.1);
    expect(m1.activeFaults).toHaveLength(1);
    h.clear();
    expect(h.active).toBe(false);
    expect(m1.activeFaults).toHaveLength(0);
    expect(await pairDiffDeg(m1, 2, 17)).toBeLessThan(0.1);
  });

  it('m1.fault.pair_drift.torque: cả hai servo giữ lực thì trượt 6° thành hai servo kéo ngược nhau: lệch đọc > 3° và tải trái chiều', async () => {
    const clock = new ManualClock();
    const m1 = new VirtualM1({ ...PA, clock, pose: 'ready' });
    const r = await syncRead(m1.bus('main'), ADDR.present, 2, [3, 19]);
    syncWrite(m1.bus('main'), ADDR.goal, 2, { 3: u16(r.get(3)!.data), 19: u16(r.get(19)!.data) });
    syncWrite(m1.bus('main'), ADDR.torque, 1, { 3: 1, 19: 1 });
    m1.inject({ kind: 'pair_drift', joint: 'left_elbow', degPerS: 2 });
    for (let i = 0; i < 30; i++) {
      clock.advance(100);
      await syncRead(m1.bus('main'), ADDR.present, 2, [3, 19]);
    }
    // trượt 6°: mỗi servo sai 3° so với goal của nó, tải ±300 ‰, xoắn ±0,6° (mặc định 2°/1000 ‰) => lệch ≈ 4,8°
    const diff = await pairDiffDeg(m1, 3, 19);
    expect(diff).toBeGreaterThan(3);
    expect(diff).toBeLessThan(6);
    const l = await syncRead(m1.bus('main'), ADDR.present, 6, [3, 19]);
    const la = decodeSignMagnitude(u16(l.get(3)!.data, 4), 10);
    const lb = decodeSignMagnitude(u16(l.get(19)!.data, 4), 10);
    // servo B quay ngược chiều khớp: cùng dấu theo chiều servo nghĩa là kéo khớp ngược nhau
    expect(Math.sign(la)).toBe(Math.sign(lb));
    expect(Math.abs(la)).toBeGreaterThan(200);
    expect(Math.abs(lb)).toBeGreaterThan(200);
  });

  it('m1.fault.silent: servo B im lặng với SYNC_READ, READ, PING và không nhận SYNC_WRITE; clear thì trả lời lại', async () => {
    const m1 = new VirtualM1(PA);
    const h = m1.inject({ kind: 'silent', servo: 'left_shoulder_b' });
    const r = await syncRead(m1.bus('main'), ADDR.present, 2, JOINT_IDS);
    expect(r.size).toBe(18);
    expect(r.has(17)).toBe(false);
    expect((await transact(m1.bus('main'), buildPacket(17, INST.PING), 1)).size).toBe(0);
    syncWrite(m1.bus('main'), ADDR.torque, 1, { 2: 1, 17: 1 });
    expect(m1.servo('left_shoulder').getRaw('Torque_Enable')).toBe(1);
    expect(m1.servo('left_shoulder_b').getRaw('Torque_Enable')).toBe(0);
    expect(m1.writesTo('left_shoulder_b')).toHaveLength(0);
    h.clear();
    expect((await syncRead(m1.bus('main'), ADDR.present, 2, JOINT_IDS)).size).toBe(19);
    expect(m1.bus('main').servos.map((s) => s.id)).toEqual(PA_SERVOS.map((s) => s.id));
  });

  it('m1.fault.silent.estop: servo im lặng không nhận cả WRITE quảng bá tắt torque (dừng khẩn), giữ nguyên torque', async () => {
    const m1 = new VirtualM1(PA);
    syncWrite(m1.bus('main'), ADDR.torque, 1, Object.fromEntries(JOINT_IDS.map((id) => [id, 1])));
    m1.inject({ kind: 'silent', servo: 'right_elbow_b' });
    m1.bus('main').hostWrite(buildPacket(BROADCAST_ID, INST.WRITE, [ADDR.torque, 0]));
    const t = await syncRead(m1.bus('main'), ADDR.torque, 1, JOINT_IDS);
    expect(t.size).toBe(18);
    expect([...t.values()].every((x) => x.data[0] === 0)).toBe(true);
    expect(m1.servo('right_elbow_b').getRaw('Torque_Enable')).toBe(1);
    expect(m1.writesTo('right_elbow_b').some((w) => w.instruction === INST.WRITE)).toBe(false);
  });

  it('m1.fault.overload: bit OVERLOAD trong byte lỗi và Present_Load cao ở đúng servo; errorBit false chỉ có tải; clear thì hết', async () => {
    const m1 = new VirtualM1(PA);
    const h = m1.inject({ kind: 'overload', servo: 'right_elbow_b', loadPermille: 800 });
    let r = await syncRead(m1.bus('main'), ADDR.present, 6, JOINT_IDS);
    for (const [id, x] of r) {
      expect(x.error, `ID ${id}`).toBe(id === 20 ? OVERLOAD : 0);
      expect(decodeSignMagnitude(u16(x.data, 4), 10), `ID ${id}`).toBe(id === 20 ? 800 : 0);
    }
    h.clear();
    r = await syncRead(m1.bus('main'), ADDR.present, 6, [20]);
    expect(r.get(20)!.error).toBe(0);
    expect(u16(r.get(20)!.data, 4)).toBe(0);
    const h2 = m1.inject({
      kind: 'overload',
      servo: 'right_elbow',
      loadPermille: 500,
      errorBit: false,
    });
    r = await syncRead(m1.bus('main'), ADDR.present, 6, [9, 20]);
    expect(r.get(9)!.error).toBe(0);
    expect(u16(r.get(9)!.data, 4)).toBe(500);
    h2.clear();
  });

  it('m1.fault.overload.powercycle: tắt bật nguồn vẫn giữ lỗi đang bật', async () => {
    const m1 = new VirtualM1(PA);
    m1.inject({ kind: 'overload', servo: 'left_elbow' });
    m1.bus('main').powerCycle();
    const r = await syncRead(m1.bus('main'), ADDR.present, 6, [3]);
    expect(r.get(3)!.error).toBe(OVERLOAD);
    expect(u16(r.get(3)!.data, 4)).toBe(900);
  });

  it('m1.fault.wheel_torque_on: bánh xe đang bật torque ngay lúc kết nối; clear thì tắt; chọn được từng bánh', async () => {
    const m1 = new VirtualM1({ ...PA, faults: [{ kind: 'wheel_torque_on' }] });
    let t = await syncRead(m1.bus('main'), ADDR.torque, 1, [13, 14, 15, 1]);
    expect([13, 14, 15, 1].map((id) => t.get(id)!.data[0])).toEqual([1, 1, 1, 0]);
    m1.clearFaults();
    t = await syncRead(m1.bus('main'), ADDR.torque, 1, [13, 14, 15]);
    expect([13, 14, 15].map((id) => t.get(id)!.data[0])).toEqual([0, 0, 0]);
    m1.inject({ kind: 'wheel_torque_on', wheels: ['wheel_1'] });
    t = await syncRead(m1.bus('main'), ADDR.torque, 1, [13, 14, 15]);
    expect([13, 14, 15].map((id) => t.get(id)!.data[0])).toEqual([0, 1, 0]);
    expect(() => m1.inject({ kind: 'wheel_torque_on', wheels: ['lift'] })).toThrow(RangeError);
  });

  it('m1.fault.outside_soft_limits: khớp nằm ngoài giới hạn mềm (mặc định biên dưới − 10°, cả hai servo của cặp); clear thì về biên', async () => {
    const m1 = new VirtualM1({ ...PA, pose: 'ready' });
    const lim = M1_TREE_JOINTS.find((j) => j.name === 'left_elbow')!.limitSoft;
    const h = m1.inject({ kind: 'outside_soft_limits', joint: 'left_elbow' });
    const q = m1.joints()['left_elbow']!;
    expect(q).toBeCloseTo(lim[0] - (10 * Math.PI) / 180, 3);
    const r = await syncRead(m1.bus('main'), ADDR.present, 2, [3, 19]);
    const qa = (u16(r.get(3)!.data) - 2048) / (4096 / (2 * Math.PI));
    const qb = -(u16(r.get(19)!.data) - 2048) / (4096 / (2 * Math.PI));
    expect(qa).toBeLessThan(lim[0]);
    expect(qb).toBeLessThan(lim[0]);
    h.clear();
    expect(m1.joints()['left_elbow']).toBeCloseTo(lim[0], 3);
    // giá trị cho trước, lift
    m1.inject({ kind: 'outside_soft_limits', joint: 'right_wrist_roll', value: 3 });
    expect(m1.joints()['right_wrist_roll']).toBeCloseTo(3, 3);
  });

  it('m1.fault.sync_write_skip: servo bỏ lỡ đúng một SYNC_WRITE bật torque (ghi hỏng giữa chừng), gói sau nhận bình thường', async () => {
    const m1 = new VirtualM1(PA);
    const h = m1.inject({ kind: 'sync_write_skip', servo: 'left_elbow_b', address: ADDR.torque });
    // gói ghi địa chỉ khác không tính lượt
    syncWrite(m1.bus('main'), 46, 2, { 19: 0 });
    expect(h.active).toBe(true);
    syncWrite(m1.bus('main'), ADDR.torque, 1, Object.fromEntries(JOINT_IDS.map((id) => [id, 1])));
    expect(h.active).toBe(false);
    let t = await syncRead(m1.bus('main'), ADDR.torque, 1, JOINT_IDS);
    expect(t.size).toBe(19);
    for (const [id, x] of t) expect(x.data[0], `ID ${id}`).toBe(id === 19 ? 0 : 1);
    syncWrite(m1.bus('main'), ADDR.torque, 1, { 19: 1 });
    t = await syncRead(m1.bus('main'), ADDR.torque, 1, [19]);
    expect(t.get(19)!.data[0]).toBe(1);
    // count 2: bỏ lỡ hai gói liên tiếp, gói thứ ba nhận
    const h2 = m1.inject({ kind: 'sync_write_skip', servo: 'left_pan', count: 2 });
    syncWrite(m1.bus('main'), ADDR.goal, 2, { 1: 1000 });
    syncWrite(m1.bus('main'), ADDR.goal, 2, { 1: 1100 });
    expect(h2.active).toBe(false);
    expect(m1.servo('left_pan').get('Goal_Position')).not.toBe(1100);
    syncWrite(m1.bus('main'), ADDR.goal, 2, { 1: 1200 });
    expect(m1.servo('left_pan').get('Goal_Position')).toBe(1200);
  });

  it('m1.fault.bus: lỗi đường truyền của VirtualStsBus (mất gói trả lời của một servo) đi qua tuỳ chọn bus', async () => {
    const m1 = new VirtualM1({
      ...PA,
      bus: { faults: [{ kind: 'drop', id: 5, instruction: INST.SYNC_READ, nth: [1] }] },
    });
    expect((await syncRead(m1.bus('main'), ADDR.present, 2, JOINT_IDS)).has(5)).toBe(false);
    expect((await syncRead(m1.bus('main'), ADDR.present, 2, JOINT_IDS)).has(5)).toBe(true);
    expect(m1.bus('main').faultLog).toHaveLength(1);
  });

  it('m1.fault.validate: lỗi sai tên servo, khớp không ghép đôi bị từ chối', () => {
    const m1 = new VirtualM1(PA);
    expect(() => m1.inject({ kind: 'silent', servo: 'khong_co' })).toThrow(RangeError);
    expect(() => m1.inject({ kind: 'pair_drift', joint: 'left_pan', degPerS: 1 })).toThrow(
      RangeError,
    );
    expect(() => m1.inject({ kind: 'outside_soft_limits', joint: 'x' })).toThrow(RangeError);
    expect(() => new VirtualM1({ ...PA, zeros: { wheel_0: 2000 } })).toThrow(RangeError);
    expect(m1.activeFaults).toHaveLength(0);
  });

  it('m1.zeros: độ lệch lắp ráp đổi raw của đúng servo đó', async () => {
    const m1 = new VirtualM1({ ...PA, pose: 'straight', zeros: { right_shoulder_b: 2048 + 200 } });
    const r = await syncRead(m1.bus('main'), ADDR.present, 2, [8, 18]);
    expect(u16(r.get(8)!.data)).toBe(2048);
    expect(u16(r.get(18)!.data)).toBe(2248);
  });

  it('m1.determinism: cùng seed và cùng kịch bản cho cùng nhật ký byte', async () => {
    const run = async () => {
      const clock = new ManualClock();
      const m1 = new VirtualM1({
        ...PA,
        clock,
        seed: 7,
        bus: { chunking: true, faults: [{ kind: 'drop', probability: 0.2 }] },
      });
      m1.inject({ kind: 'pair_drift', joint: 'right_elbow', degPerS: 3 });
      for (let i = 0; i < 10; i++) {
        clock.advance(33);
        await syncRead(m1.bus('main'), ADDR.present, 2, JOINT_IDS);
      }
      m1.bus('main').hostWrite(buildPacket(BROADCAST_ID, INST.WRITE, [ADDR.torque, 0]));
      return JSON.stringify(m1.bus('main').wire);
    };
    expect(await run()).toBe(await run());
  });
});
