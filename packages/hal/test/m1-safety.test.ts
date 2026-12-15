// SPDX-License-Identifier: Apache-2.0
// Quy tắc an toàn của plugin Faibot M1 trên bus ảo (PLAN 3.15, TM.4, TM.6, TM.7): bật torque, tắt torque, dừng khẩn,
// lỗi cặp và `clearFault`, chênh tải cặp, lift khoá, bánh xe không bao giờ bật. Kiểm theo gói thật trên bus ảo.
import type { SerialTransport } from '@faibotic/contracts';
import { VirtualM1, type VirtualServo } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import {
  createM1Plugin,
  defaultM1Calibration,
  M1_PA_PAIRS,
  M1_WHEELS,
  type M1PairFault,
} from '../src/plugins/m1/index.ts';
import {
  ADDR,
  ALL_IDS,
  BROADCAST,
  M1_SERVOS,
  PA,
  byteAt,
  INST,
  packetsTo,
  RAD,
  setup,
  START,
  torqueOffIds,
  torqueOnWrites,
  writesOf,
  writesTo,
} from './m1-setup.test.ts';

const WHEEL_IDS = M1_WHEELS.map((w) => w.id);
const LIFT_ID = 16;
const NEVER_ON = [...WHEEL_IDS, LIFT_ID];
const steps = (deg: number) => Math.round((deg * 4096) / 360);

describe('TM.4 bốn Minor QC2 của spike', () => {
  it('TM.4a forceAllOff dự phòng: bật hỏng giữa chừng, tắt từng servo không ăn thì đi đường dừng khẩn, cả 20 tắt', async () => {
    let armed = false;
    const { dev, vbus, servo, id } = await setup({
      bus: {
        // left_wrist_roll lỡ gói SYNC_WRITE Torque_Enable = 1 (đặt lại 0 khi gói Lock tới)
        onRequest: (req, bus) => {
          if (
            armed &&
            req.id === BROADCAST &&
            req.instruction === INST.SYNC_WRITE &&
            req.params[0] === ADDR.Lock
          )
            bus.servo(5)!.setRaw('Torque_Enable', 0);
        },
      },
    });
    // left_pan bỏ qua lệnh tắt torque theo ID (chỉ nghe gói quảng bá)
    vbus.after = (r, bus) => {
      if (
        armed &&
        r.instruction === INST.WRITE &&
        r.id === id('left_pan') &&
        r.params[0] === ADDR.Torque_Enable
      )
        bus.servo(id('left_pan'))!.setRaw('Torque_Enable', 1);
    };
    armed = true;
    const from = vbus.received.length;
    await expect(dev.setTorque(true)).rejects.toMatchObject({ code: 'hal.torque_enable_failed' });
    // gói quảng bá Torque_Enable = 0 của đường khẩn đã ra dây
    expect(
      writesOf(vbus.received, from).some(
        (w) =>
          w.id === BROADCAST && w.instruction === INST.WRITE && byteAt(w, ADDR.Torque_Enable) === 0,
      ),
    ).toBe(true);
    expect(vbus.servos.map((s) => s.getRaw('Torque_Enable'))).toEqual(Array(22).fill(0));
    expect(servo('left_pan').getRaw('Torque_Enable')).toBe(0);
    // bus còn chốt dừng khẩn tới resume
    await expect(dev.sendAction({ 'left_pan.pos': 0 })).rejects.toMatchObject({
      code: 'bus.halted',
    });
  });

  it('TM.4b Goal = Present trước khi bật: Goal cũ khác vị trí thì không giật, gói Goal đi trước gói Torque_Enable', async () => {
    const { dev, vbus, servo } = await setup();
    for (const s of M1_SERVOS) {
      if (s.role === 'wheel') continue;
      const v = vbus.servo(s.id)!;
      v.set('Goal_Position', v.get('Present_Position') + 300);
    }
    const before = Object.fromEntries(
      M1_SERVOS.map((s) => [s.name, vbus.servo(s.id)!.get('Present_Position')]),
    );
    const from = vbus.received.length;
    await dev.setTorque(true);
    const w = writesOf(vbus.received, from);
    const goal = w.filter((x) => x.address === ADDR.Goal_Position);
    const on = w.filter((x) => byteAt(x, ADDR.Torque_Enable) === 1);
    expect(goal.length).toBeGreaterThan(0);
    expect(on.length).toBeGreaterThan(0);
    expect(Math.max(...goal.map((x) => x.index))).toBeLessThan(Math.min(...on.map((x) => x.index)));
    for (const s of M1_SERVOS) {
      if (s.role === 'wheel' || s.name === 'lift') continue;
      expect(servo(s.name).get('Goal_Position'), s.name).toBe(before[s.name]);
    }
    await vbus.clock.sleep(500);
    for (const s of M1_SERVOS) {
      expect(
        Math.abs(servo(s.name).get('Present_Position') - before[s.name]!),
        s.name,
      ).toBeLessThanOrEqual(1);
    }
  });

  it('TM.4c sendAction kiểm chốt lỗi sau lần đọc gốc: servo cặp báo lỗi trong lần đọc thì không ghi Goal nào', async () => {
    const { dev, vbus } = await setup();
    vbus.setCondition(19, 'overheat');
    const from = vbus.received.length;
    await expect(dev.sendAction({ 'left_pan.pos': 10 })).rejects.toMatchObject({
      code: 'hal.pair_mismatch',
      detail: { reason: 'status', joint: 'left_elbow' },
    });
    expect(writesOf(vbus.received, from).filter((w) => w.address === ADDR.Goal_Position)).toEqual(
      [],
    );
  });

  it('TM.4c lần dừng cặp đến giữa lúc đọc gốc (song song) thì sendAction không ghi Goal', async () => {
    const injected: M1PairFault = {
      joints: ['right_shoulder'],
      reason: 'position',
      diffDeg: 9,
      confirmed: true,
      message: 'chèn từ test',
    };
    let target: { fault: M1PairFault | null } | null = null;
    const { dev, vbus } = await setup({
      bus: {
        onRequest: (req) => {
          if (
            target &&
            req.instruction === INST.SYNC_READ &&
            req.params[0] === ADDR.Present_Position
          )
            target.fault = injected;
        },
      },
    });
    target = dev;
    const from = vbus.received.length;
    await expect(dev.sendAction({ 'left_pan.pos': 10 })).rejects.toMatchObject({
      code: 'hal.pair_mismatch',
      detail: { joint: 'right_shoulder' },
    });
    expect(writesOf(vbus.received, from).filter((w) => w.address === ADDR.Goal_Position)).toEqual(
      [],
    );
  });

  it('TM.4d configure() với lift khoá không gửi gói nào tới ID 16', async () => {
    const { dev, vbus } = await setup();
    const from = vbus.received.length;
    await dev.configure();
    expect(writesTo(vbus.received, LIFT_ID, from)).toEqual([]);
    expect(
      writesOf(vbus.received, from).filter(
        (w) => w.id === BROADCAST && w.instruction === INST.WRITE,
      ),
    ).toEqual([]);
    // chỉ đọc (vị trí, Torque_Enable, Lock) có ID 16
    for (const r of packetsTo(vbus.received, LIFT_ID, from))
      expect(r.instruction).toBe(INST.SYNC_READ);
    expect(writesOf(vbus.received, from).length).toBeGreaterThan(0);
    // follower: configure kết thúc bằng bật torque soft start, lift khoá không bật, bánh xe không bật
    expect(await dev.readTorque()).toBe(true);
    expect(vbus.servo(LIFT_ID)!.getRaw('Torque_Enable')).toBe(0);
    expect(torqueOnWrites(vbus.received, NEVER_ON)).toEqual([]);
  });

  it('TM.4e đọc lại Lock: servo không giữ Lock = 1 thì hal.config_mismatch, tắt cả 20 servo', async () => {
    const { dev, vbus, id } = await setup();
    vbus.after = (r, bus) => {
      if (r.instruction === INST.SYNC_WRITE && r.params[0] === ADDR.Lock)
        bus.servo(id('right_elbow_b'))!.setRaw('Lock', 0);
    };
    await expect(dev.setTorque(true)).rejects.toMatchObject({
      code: 'hal.config_mismatch',
      detail: { motor: 'right_elbow_b', reg: 'Lock' },
    });
    expect(vbus.servos.map((s) => s.getRaw('Torque_Enable'))).toEqual(Array(22).fill(0));
  });

  it('TM.4e đọc lại Torque_Limit trong configure(): lệch thì hal.config_mismatch', async () => {
    const { dev, vbus, id } = await setup();
    vbus.after = (r, bus) => {
      if (r.instruction === INST.SYNC_WRITE && r.params[0] === ADDR.Torque_Limit)
        bus.servo(id('left_shoulder_b'))!.setRaw('Torque_Limit', 1000);
    };
    for (const s of vbus.servos) s.setRaw('Torque_Enable', 1);
    await expect(dev.configure()).rejects.toMatchObject({
      code: 'hal.config_mismatch',
      detail: { motor: 'left_shoulder_b' },
    });
    // lỗi cấu hình: tắt cả 20 servo, không bật lại
    expect(vbus.servos.map((s) => s.getRaw('Torque_Enable'))).toEqual(Array(22).fill(0));
  });
});

describe('TM.6 cặp ghép đôi: clearFault, bật torque khi cặp lệch, chênh tải', () => {
  /** Đẩy servo B của khớp lệch `deg` độ (vị trí cơ học và Goal). */
  const slip = (v: VirtualServo, deg: number) => {
    const p = v.get('Present_Position') + steps(deg);
    v.set('Goal_Position', p);
    v.setActual(p);
  };

  it('TM.6a bật torque khi cặp đang lệch (chưa lần đọc nào) bị từ chối: không gói bật torque nào, chốt lỗi', async () => {
    const { dev, vbus, servo } = await setup();
    slip(servo('right_elbow_b'), 5);
    const from = vbus.received.length;
    await expect(dev.setTorque(true)).rejects.toMatchObject({
      code: 'hal.pair_mismatch',
      detail: { joint: 'right_elbow', reason: 'position' },
    });
    expect(torqueOnWrites(vbus.received, ALL_IDS, from)).toEqual([]);
    expect(vbus.servos.every((s) => s.getRaw('Torque_Enable') === 0)).toBe(true);
    expect(dev.fault!.joints).toEqual(['right_elbow']);
    expect(dev.fault!.diffDeg).toBeGreaterThan(4.5);
  });

  it('TM.6b clearFault chỉ xoá chốt: cặp còn lệch thì setTorque(true) ném lại, không bật servo nào; hết lệch mới bật', async () => {
    const { dev, vbus, servo } = await setup({ plugin: { pairFaultCycles: 1 } });
    await dev.setTorque(true);
    slip(servo('left_shoulder_b'), 5);
    await expect(dev.readState()).rejects.toMatchObject({ code: 'hal.pair_mismatch' });
    expect(servo('left_shoulder').getRaw('Torque_Enable')).toBe(0);
    // còn chốt (chưa clearFault): setTorque(true) từ chối trước mọi gói
    const latched = vbus.received.length;
    await expect(dev.setTorque(true)).rejects.toMatchObject({ code: 'hal.pair_mismatch' });
    expect(vbus.received.length).toBe(latched);
    // các cặp khác vẫn giữ lực; tắt hết như runtime khi vào lỗi
    await dev.setTorque(false);
    dev.clearFault();
    expect(dev.fault).toBeNull();
    const from = vbus.received.length;
    await expect(dev.setTorque(true)).rejects.toMatchObject({
      code: 'hal.pair_mismatch',
      detail: { joint: 'left_shoulder' },
    });
    expect(torqueOnWrites(vbus.received, ALL_IDS, from)).toEqual([]);
    expect(dev.fault).not.toBeNull();
    // khi lỗi chốt: lệnh và bật torque bị chặn
    await expect(dev.sendAction({ 'left_pan.pos': 0 })).rejects.toMatchObject({
      code: 'hal.pair_mismatch',
    });
    // sửa cơ khí rồi gỡ chốt: bật được
    const a = servo('left_shoulder');
    servo('left_shoulder_b').setActual(4096 - a.actualPosition);
    dev.clearFault();
    await dev.setTorque(true);
    expect(servo('left_shoulder_b').getRaw('Torque_Enable')).toBe(1);
  });

  it('TM.6c bật torque khi servo của cặp im lặng hoặc báo lỗi: hal.pair_mismatch, không bật servo nào', async () => {
    const silent = await setup({ bus: { faults: [{ kind: 'drop', id: 20 }] } });
    const f1 = silent.vbus.received.length;
    await expect(silent.dev.setTorque(true)).rejects.toMatchObject({
      code: 'hal.pair_mismatch',
      detail: { reason: 'silent' },
    });
    expect(torqueOnWrites(silent.vbus.received, ALL_IDS, f1)).toEqual([]);
    const err = await setup();
    err.vbus.setCondition(18, 'overheat');
    const f2 = err.vbus.received.length;
    await expect(err.dev.setTorque(true)).rejects.toMatchObject({
      code: 'hal.pair_mismatch',
      detail: { joint: 'right_shoulder', reason: 'status' },
    });
    expect(torqueOnWrites(err.vbus.received, ALL_IDS, f2)).toEqual([]);
  });

  it('TM.6d lệch dưới ngưỡng lúc bật (2°) thì bật bình thường', async () => {
    const { dev, servo } = await setup();
    slip(servo('right_elbow_b'), 2);
    await dev.setTorque(true);
    expect(servo('right_elbow').getRaw('Torque_Enable')).toBe(1);
  });

  it('TM.6e chênh tải > 20 % ba lần đọc liên tiếp thì dừng cặp; một lần đọc tốt thì đếm lại', async () => {
    const { dev, vbus, servo } = await setup();
    await dev.setTorque(true);
    const fight = () => {
      // hai servo kéo ngược nhau: cùng dấu thô, servo B lắp đối xứng nên trong khung khớp ngược dấu
      servo('right_shoulder').set('Present_Load', 400);
      servo('right_shoulder_b').set('Present_Load', 400);
    };
    const share = () => {
      servo('right_shoulder').set('Present_Load', 400);
      servo('right_shoulder_b').set('Present_Load', -380);
    };
    fight();
    await dev.readState();
    await dev.readState();
    share();
    await dev.readState();
    expect(dev.pairLoadRatio['right_shoulder']).toBeCloseTo(20 / 390, 12);
    fight();
    await dev.readState();
    await dev.readState();
    const from = vbus.received.length;
    await expect(dev.readState()).rejects.toMatchObject({
      code: 'hal.pair_mismatch',
      detail: { joint: 'right_shoulder', reason: 'load' },
    });
    expect(servo('right_shoulder').getRaw('Torque_Enable')).toBe(0);
    expect(servo('right_shoulder_b').getRaw('Torque_Enable')).toBe(0);
    expect(servo('left_shoulder').getRaw('Torque_Enable')).toBe(1);
    // tải đọc bằng một SYNC_READ Present_Load của đúng 8 servo cặp
    const loadReads = vbus.received
      .slice(from)
      .filter((r) => r.instruction === INST.SYNC_READ && r.params[0] === ADDR.Present_Load);
    expect(loadReads).toHaveLength(1);
    expect([...loadReads[0]!.params.slice(2)].sort((a, b) => a - b)).toEqual([
      2, 3, 8, 9, 17, 18, 19, 20,
    ]);
  });

  it('TM.6f công thức chênh tải SDK |La−Lb|/max(½(|La|+|Lb|), 100‰): 0/99 và 200/160 dừng; 60/60, đúng 20 % không', async () => {
    const run = async (la: number, lbJoint: number) => {
      const { dev, servo } = await setup();
      servo('left_elbow').set('Present_Load', la);
      // servo B lắp đối xứng: tải trong khung khớp ngược dấu với tải thô
      servo('left_elbow_b').set('Present_Load', -lbJoint);
      await dev.readState();
      await dev.readState();
      const r = await dev.readState().then(
        () => 'ok',
        (e: { code: string; detail: Record<string, unknown> }) =>
          `${e.code}:${String(e.detail['reason'])}`,
      );
      return { r, ratio: dev.pairLoadRatio['left_elbow']! };
    };
    const zero = await run(0, 99);
    expect(zero.ratio).toBeCloseTo(0.99, 12);
    expect(zero.r).toBe('hal.pair_mismatch:load');
    const small = await run(200, 160);
    expect(small.ratio).toBeCloseTo(40 / 180, 12);
    expect(small.r).toBe('hal.pair_mismatch:load');
    const quiet = await run(60, 60);
    expect(quiet.ratio).toBe(0);
    expect(quiet.r).toBe('ok');
    const edge = await run(550, 450);
    expect(edge.ratio).toBeCloseTo(0.2, 12);
    expect(edge.r).toBe('ok');
    // dưới sàn: mẫu số là 100 ‰ (|20 − 0| / 100 = 20 %, không vượt)
    const floor = await run(20, 0);
    expect(floor.ratio).toBeCloseTo(0.2, 12);
    expect(floor.r).toBe('ok');
  });

  it('TM.6h lệch góc và chênh tải dùng chung một bộ đếm như _pair_bad: xen kẽ góc, tải, góc trong 3 lần đọc thì dừng', async () => {
    const { dev, servo } = await setup();
    const a = servo('right_elbow');
    const b = servo('right_elbow_b');
    const aligned = b.actualPosition;
    const slipB = () => b.setActual(aligned - steps(5));
    const alignB = () => b.setActual(aligned);
    const fight = () => {
      a.set('Present_Load', 400);
      b.set('Present_Load', 400);
    };
    const calm = () => {
      a.set('Present_Load', 0);
      b.set('Present_Load', 0);
    };
    slipB();
    await dev.readState();
    alignB();
    fight();
    await dev.readState();
    calm();
    slipB();
    await expect(dev.readState()).rejects.toMatchObject({
      code: 'hal.pair_mismatch',
      detail: { joint: 'right_elbow', reason: 'position' },
    });
  });

  it('TM.6i clearFault đặt lại bộ đếm: 2 lần xấu, clearFault, 2 lần xấu nữa thì chưa dừng', async () => {
    const { dev, servo } = await setup();
    servo('left_shoulder').set('Present_Load', 400);
    servo('left_shoulder_b').set('Present_Load', 400);
    await dev.readState();
    await dev.readState();
    dev.clearFault();
    await dev.readState();
    await dev.readState();
    expect(dev.fault).toBeNull();
    await expect(dev.readState()).rejects.toMatchObject({ code: 'hal.pair_mismatch' });
  });

  it('TM.6j vòng nóng: rớt một gói đọc vị trí thì đọc lại ngay trong tick, không chốt; rớt hai gói liên tiếp thì chốt', async () => {
    let drops = 0;
    const { dev } = await setup({
      bus: {
        dropRequest: (req) =>
          drops > 0 && req.instruction === INST.SYNC_READ && req.params[0] === ADDR.Present_Position
            ? (drops--, true)
            : false,
      },
    });
    drops = 1;
    const s = await dev.readState();
    expect(Object.keys(s)).toHaveLength(15);
    expect(dev.fault).toBeNull();
    drops = 2;
    await expect(dev.readState()).rejects.toMatchObject({
      code: 'hal.pair_mismatch',
      detail: { reason: 'silent' },
    });
  });

  it('TM.6g lỗi cặp ném hal.pair_mismatch với detail joint, diffDeg, reason như C7', async () => {
    const { dev, servo } = await setup({ plugin: { pairFaultCycles: 1 } });
    slip(servo('left_elbow_b'), 6);
    const e = (await dev.readState().catch((x: unknown) => x)) as {
      code: string;
      detail: Record<string, unknown>;
    };
    expect(e.code).toBe('hal.pair_mismatch');
    expect(e.detail['joint']).toBe('left_elbow');
    expect(e.detail['reason']).toBe('position');
    expect(e.detail['diffDeg'] as number).toBeCloseTo(6, 0);
  });
});

describe('TM.7 tắt torque, dừng khẩn đủ 20 ID; không gói nào bật torque ID 13–16', () => {
  it('TM.7a setTorque(false) và disconnect gửi Torque_Enable = 0 tới đủ 20 ID', async () => {
    const { dev, vbus } = await setup();
    for (const s of vbus.servos) s.setRaw('Torque_Enable', 1);
    let from = vbus.received.length;
    await dev.setTorque(false);
    expect([...torqueOffIds(vbus.received, from)].sort((a, b) => a - b)).toEqual(ALL_IDS);
    expect(vbus.servos.every((s) => s.getRaw('Torque_Enable') === 0)).toBe(true);
    for (const s of vbus.servos) s.setRaw('Torque_Enable', 1);
    from = vbus.received.length;
    await dev.disconnect();
    expect([...torqueOffIds(vbus.received, from)].sort((a, b) => a - b)).toEqual(ALL_IDS);
    expect(vbus.servos.every((s) => s.getRaw('Torque_Enable') === 0)).toBe(true);
  });

  it('TM.7b dừng khẩn: gói quảng bá + đọc lại đủ 20 ID; dừng cặp không xác nhận được cũng đi đường này', async () => {
    const { dev, vbus } = await setup();
    for (const s of vbus.servos) s.setRaw('Torque_Enable', 1);
    const from = vbus.received.length;
    const r = await dev.emergencyTorqueOff();
    expect(r).toEqual({ sent: true, confirmed: true, unconfirmed: [] });
    expect(vbus.servos.every((s) => s.getRaw('Torque_Enable') === 0)).toBe(true);
    const readBack = vbus.received
      .slice(from)
      .filter((x) => x.instruction === INST.SYNC_READ && x.params[0] === ADDR.Torque_Enable);
    expect([...readBack[0]!.params.slice(2)].sort((a, b) => a - b)).toEqual(ALL_IDS);
  });

  it('TM.7c bánh xe đang bật torque lúc kết nối thì setTorque(true) tắt bánh, không bao giờ bật', async () => {
    const { dev, vbus } = await setup();
    for (const id of WHEEL_IDS) vbus.servo(id)!.setRaw('Torque_Enable', 1);
    await dev.setTorque(true);
    for (const id of WHEEL_IDS) expect(vbus.servo(id)!.getRaw('Torque_Enable')).toBe(0);
  });

  it('TM.7d cả phiên (bật, lệnh, lỗi cặp, gỡ chốt, bật lại, hỏng giữa chừng, dừng khẩn, ngắt): không gói nào bật torque ID 13–16, không Goal nào tới 13–16', async () => {
    let dropK = 0;
    let n = 0;
    const { dev, vbus, servo } = await setup({
      bus: { dropRequest: () => dropK > 0 && ++n === dropK },
      plugin: { pairFaultCycles: 1 },
    });
    await dev.configure();
    await dev.setTorque(true);
    await dev.sendAction({ 'lift.pos': 80, 'left_pan.pos': 10, 'right_gripper.pos': 50 });
    expect(dev.lastRejected()).toEqual(['lift.pos']);
    await dev.sendAction({ 'lift.pos': Number.NaN, 'left_elbow.pos': 80 });
    await expect(dev.sendAction({ 'wheel_0.pos': 10 })).rejects.toMatchObject({
      code: 'hal.motor_missing',
    });
    await dev.readState();
    const b = servo('left_elbow_b');
    b.setActual(b.actualPosition + steps(6));
    await expect(dev.readState()).rejects.toMatchObject({ code: 'hal.pair_mismatch' });
    b.setActual(4096 - servo('left_elbow').actualPosition);
    dev.clearFault();
    await dev.setTorque(true);
    for (let k = 1; k <= 12; k++) {
      dropK = k;
      n = 0;
      await dev.setTorque(true).catch(() => undefined);
      dev.resume();
      dev.clearFault();
    }
    dropK = 0;
    await dev.emergencyTorqueOff();
    dev.resume();
    await dev.setTorque(true);
    await dev.disconnect();
    expect(torqueOnWrites(vbus.received, NEVER_ON)).toEqual([]);
    for (const id of NEVER_ON) {
      expect(
        writesTo(vbus.received, id).filter((w) => byteAt(w, ADDR.Goal_Position) !== undefined),
      ).toEqual([]);
    }
    // mọi gói bật torque đều đi theo SYNC_WRITE có danh sách ID, không có gói quảng bá bật torque
    expect(torqueOnWrites(vbus.received, ALL_IDS).every((w) => w.id !== BROADCAST)).toBe(true);
    expect(torqueOnWrites(vbus.received, ALL_IDS).length).toBeGreaterThan(0);
  });

  it('TM.7e liftVerified mở lift nhưng bánh xe vẫn không bao giờ được bật', async () => {
    const { dev, vbus } = await setup({ plugin: { liftVerified: true } });
    await dev.setTorque(true);
    await dev.sendAction({ 'lift.pos': 60 });
    expect(vbus.servo(LIFT_ID)!.getRaw('Torque_Enable')).toBe(1);
    expect(torqueOnWrites(vbus.received, WHEEL_IDS)).toEqual([]);
  });

  it('TM.7f lift khoá: setTorque(true) không bật lift, lệnh lift bị bỏ (lastRejected), vẫn đọc được vị trí', async () => {
    const { dev, servo, vbus } = await setup();
    await dev.setTorque(true);
    expect(servo('lift').getRaw('Torque_Enable')).toBe(0);
    const from = vbus.received.length;
    await dev.sendAction({ 'lift.pos': 90 });
    expect(dev.lastRejected()).toEqual(['lift.pos']);
    expect(writesOf(vbus.received, from)).toEqual([]);
    expect((await dev.readState())['lift.pos']).toBeCloseTo((START['lift']! / 0.45) * 100, 1);
  });
});

describe('hợp đồng C4 của plugin M1', () => {
  it('giới hạn chưa kiểm trên phần cứng thật: connect trên transport không phải bus ảo bị từ chối trước mọi gói', async () => {
    const calls: string[] = [];
    const real: SerialTransport = {
      kind: 'webserial',
      open: () => (calls.push('open'), Promise.resolve()),
      write: () => (calls.push('write'), Promise.resolve()),
      read: () => (calls.push('read'), Promise.resolve(new Uint8Array(0))),
      discardInput: () => (calls.push('discard'), Promise.resolve()),
      close: () => (calls.push('close'), Promise.resolve()),
    };
    const p = createM1Plugin(PA);
    await expect(p.connect({ transports: { main: real } })).rejects.toMatchObject({
      code: 'hal.config_mismatch',
      detail: { reason: 'limits_not_hardware_verified' },
    });
    expect(calls).toEqual([]);
  });

  it('M-1: setTorque(true) không qua configure() vẫn ghi và đọc lại Torque_Limit vai (VirtualM1, servo 2/17 = 316)', async () => {
    const vm = new VirtualM1({ pose: 'home', paired: true, buses: 'bench' });
    const bus = vm.bus('main');
    for (const id of [2, 8, 17, 18]) bus.servo(id)!.setRaw('Torque_Limit', 1000);
    const t = new FakeSerialTransport(bus);
    await t.open({ baudRate: 1_000_000 });
    const p = createM1Plugin({
      ...PA,
      calibration: defaultM1Calibration(true),
      clock: { now: () => vm.clock.now(), sleep: (ms) => vm.clock.sleep(ms) },
    });
    const dev = await p.connect({ transports: { main: t } });
    await dev.setTorque(true);
    for (const id of [2, 8, 17, 18])
      expect(bus.servo(id)!.getRaw('Torque_Limit'), String(id)).toBe(316);
    expect(bus.servo(16)!.getRaw('Torque_Enable')).toBe(0);
    // cấp nguồn lại (Torque_Limit SRAM về 1000) rồi bật lại: ghi lại
    await dev.setTorque(false);
    for (const id of [2, 17]) bus.servo(id)!.setRaw('Torque_Limit', 1000);
    await dev.setTorque(true);
    for (const id of [2, 17]) expect(bus.servo(id)!.getRaw('Torque_Limit')).toBe(316);
  });

  it('M-1: Torque_Limit đọc lại lệch khi bật torque thì hal.config_mismatch, không servo nào bật', async () => {
    const { dev, vbus, id } = await setup();
    vbus.after = (r, bus) => {
      if (r.instruction === INST.SYNC_WRITE && r.params[0] === ADDR.Torque_Limit)
        bus.servo(id('right_shoulder'))!.setRaw('Torque_Limit', 1000);
    };
    const from = vbus.received.length;
    await expect(dev.setTorque(true)).rejects.toMatchObject({
      code: 'hal.config_mismatch',
      detail: { motor: 'right_shoulder', reg: 'Torque_Limit' },
    });
    expect(torqueOnWrites(vbus.received, ALL_IDS, from)).toEqual([]);
    expect(vbus.servos.every((s) => s.getRaw('Torque_Enable') === 0)).toBe(true);
  });

  it('configure() khi còn chốt lỗi cặp hoặc chưa calibration: ném, không gói ghi nào', async () => {
    const { dev, vbus, servo } = await setup({ plugin: { pairFaultCycles: 1 } });
    const b = servo('left_elbow_b');
    b.setActual(b.actualPosition + steps(6));
    await expect(dev.readState()).rejects.toMatchObject({ code: 'hal.pair_mismatch' });
    const from = vbus.received.length;
    await expect(dev.configure()).rejects.toMatchObject({ code: 'hal.pair_mismatch' });
    expect(vbus.received.length).toBe(from);
    const none = await setup({ calibration: null });
    await expect(none.dev.configure()).rejects.toMatchObject({ code: 'hal.not_calibrated' });
    expect(writesOf(none.vbus.received)).toEqual([]);
  });

  it('configure() đi qua kiểm cặp của bật torque: cặp lệch thì không bật servo nào', async () => {
    const { dev, vbus, servo } = await setup();
    const b = servo('right_shoulder_b');
    b.setActual(b.actualPosition + steps(5));
    await expect(dev.configure()).rejects.toMatchObject({
      code: 'hal.pair_mismatch',
      detail: { joint: 'right_shoulder' },
    });
    expect(torqueOnWrites(vbus.received, ALL_IDS)).toEqual([]);
  });

  it('JointSpec.servos/limits/locked, auxServos: 13 khớp + 4 servo B + 3 bánh = 20 ID không trùng; lift khoá', async () => {
    const { plugin } = await setup();
    const ids: number[] = [];
    for (const j of plugin.joints) {
      expect(j.servos![0]!.motorId).toBe(j.motorId);
      expect(j.servos![0]!.name).toBe(j.name);
      ids.push(...j.servos!.map((s) => s.motorId));
      if (j.name in M1_PA_PAIRS) {
        expect(j.servos).toHaveLength(2);
        expect(j.servos![1]).toMatchObject({ name: M1_PA_PAIRS[j.name], mirrored: true });
      } else expect(j.servos).toHaveLength(1);
      expect(j.limits!.min).toBeLessThan(j.limits!.max);
      expect(j.locked ?? false).toBe(j.name === 'lift');
    }
    expect(plugin.auxServos!.map((s) => [s.name, s.motorId])).toEqual([
      ['wheel_0', 13],
      ['wheel_1', 14],
      ['wheel_2', 15],
    ]);
    ids.push(...plugin.auxServos!.map((s) => s.motorId));
    expect(ids.sort((a, b) => a - b)).toEqual(ALL_IDS);
    expect(plugin.joints.find((j) => j.name === 'left_shoulder')!.limits).toEqual({
      min: -80,
      max: 48.5,
    });
    expect(plugin.joints.find((j) => j.name === 'lift')!.limits).toEqual({ min: 0, max: 100 });
  });

  it('commandBounds: 12 khớp không khoá, nằm trong JointSpec.limits; lift khoá không có; chưa calibration: rỗng', async () => {
    const { dev, plugin } = await setup();
    const b = dev.commandBounds();
    expect(Object.keys(b).sort()).toEqual(
      plugin.joints
        .filter((j) => !j.locked)
        .map((j) => `${j.name}.pos`)
        .sort(),
    );
    expect(b['lift.pos']).toBeUndefined();
    for (const j of plugin.joints) {
      const x = b[`${j.name}.pos`];
      if (!x) continue;
      expect(x.min).toBeGreaterThanOrEqual(j.limits!.min - 1e-9);
      expect(x.max).toBeLessThanOrEqual(j.limits!.max + 1e-9);
      expect(x.min).toBeLessThan(x.max);
    }
    expect(b['left_wrist_roll.pos']!.min).toBeCloseTo(-160, 9);
    const none = await setup({ calibration: null });
    expect(none.dev.commandBounds()).toEqual({});
    const lift = await setup({ plugin: { liftVerified: true } });
    expect(lift.dev.commandBounds()['lift.pos']).toEqual({ min: 0, max: 100 });
  });

  it('chưa có calibration: readState, sendAction, setTorque(true) ném hal.not_calibrated, không ghi gì; tắt torque vẫn được', async () => {
    const { dev, vbus } = await setup({ calibration: null });
    await expect(dev.readState()).rejects.toMatchObject({ code: 'hal.not_calibrated' });
    await expect(dev.sendAction({ 'left_pan.pos': 1 })).rejects.toMatchObject({
      code: 'hal.not_calibrated',
    });
    await expect(dev.setTorque(true)).rejects.toMatchObject({ code: 'hal.not_calibrated' });
    expect(writesOf(vbus.received)).toEqual([]);
    await dev.setTorque(false);
    expect([...torqueOffIds(vbus.received)].length).toBe(22);
  });

  it('giá trị không hữu hạn bị bỏ và báo ở lastRejected, khớp khác vẫn chạy', async () => {
    const { dev, servo } = await setup();
    await dev.sendAction({ 'left_pan.pos': Number.NaN, 'right_pan.pos': 5 });
    expect(dev.lastRejected()).toEqual(['left_pan.pos']);
    expect(servo('right_pan').get('Goal_Position')).toBe(2048 + steps(5));
    // ngoài giới hạn mềm vẫn bị kẹp ở thiết bị (chốt cuối)
    await dev.sendAction({ 'right_pan.pos': 95 });
    expect(dev.commanded!['right_pan']).toBeCloseTo(70 * RAD, 12);
  });
});
