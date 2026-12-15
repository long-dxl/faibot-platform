// SPDX-License-Identifier: Apache-2.0
// T1.2: mọi lỗi giả của VirtualStsBus kết thúc trong thời hạn, retry ≤ 3; sync read/write đúng giá trị;
// số đo một chu kỳ đọc 6 + ghi 6 servo trên bus ảo.
import { VirtualStsBus, type FaultRule, type VirtualStsBusOptions } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import { FEETECH_INSTRUCTION } from '@faibotic/contracts';
import { BusError, MAX_RETRIES, StsBus, type StsBusOptions } from '../src/index.ts';

const IDS = [1, 2, 3, 4, 5, 6];
const SR = FEETECH_INSTRUCTION.SYNC_READ;

async function setup(o: VirtualStsBusOptions = {}, b: Omit<StsBusOptions, 'now'> = {}) {
  const vbus = new VirtualStsBus(o);
  const t = new FakeSerialTransport(vbus);
  await t.open({ baudRate: 1_000_000 });
  return { vbus, t, bus: new StsBus(t, { ...b, now: () => vbus.now() }) };
}

/** Thời hạn tối đa của một lệnh: (retries + 1) × thời hạn một lần thử (LeRobot: byte × (n + 3) + 50 ms). */
const bound = (replyBytes: number, retries: number) =>
  (retries + 1) * (0.01 * (replyBytes + 3) + 50) + 1e-6;

describe('T1.2 sync read/write', () => {
  it('sync.rw: syncWrite Goal_Position rồi syncRead ra đúng giá trị; một gói mỗi chiều', async () => {
    const { vbus, bus } = await setup();
    const goals = new Map(IDS.map((id) => [id, 1000 + id * 300]));
    await bus.syncWrite('Goal_Position', goals);
    const back = await bus.syncRead('Goal_Position', IDS);
    expect(back).toEqual(goals);
    expect(vbus.wire.filter((w) => w.dir === 'host->bus')).toHaveLength(2);
    await bus.syncWrite('Torque_Enable', new Map(IDS.map((id) => [id, 1])));
    await vbus.clock.sleep(1000);
    const pos = await bus.syncRead('Present_Position', IDS);
    for (const id of IDS) expect(Math.abs(pos.get(id)! - goals.get(id)!)).toBeLessThanOrEqual(1);
  });

  it('sync.errors: tham số sai, giá trị vượt biên, thanh ghi chỉ-đọc ra mã bus.* trước khi gửi', async () => {
    const { vbus, bus } = await setup();
    await expect(bus.syncRead('Present_Position', [])).rejects.toMatchObject({
      code: 'bus.invalid_argument',
    });
    await expect(bus.syncRead('Present_Position', [1, 1])).rejects.toMatchObject({
      code: 'bus.invalid_argument',
    });
    await expect(bus.read('Present_Position', 300)).rejects.toMatchObject({
      code: 'bus.invalid_argument',
    });
    await expect(bus.syncWrite('Goal_Position', new Map([[1, 40000]]))).rejects.toMatchObject({
      code: 'bus.value_out_of_range',
    });
    await expect(bus.write('Torque_Enable', 1, 256)).rejects.toMatchObject({
      code: 'bus.value_out_of_range',
    });
    await expect(bus.write('Homing_Offset', 1, Number.NaN)).rejects.toMatchObject({
      code: 'bus.value_out_of_range',
    });
    await expect(bus.syncWrite('Present_Position', new Map([[1, 1]]))).rejects.toMatchObject({
      code: 'bus.register_read_only',
    });
    expect(vbus.wire).toHaveLength(0);
  });
});

describe('T1.2 lỗi giả', () => {
  const cases: { name: string; rule: FaultRule; code: string | null }[] = [
    { name: 'drop', rule: { kind: 'drop', id: 3 }, code: 'bus.timeout' },
    { name: 'checksum', rule: { kind: 'checksum', id: 3 }, code: 'bus.checksum' },
    { name: 'id_mismatch', rule: { kind: 'id_mismatch', id: 3 }, code: 'bus.id_mismatch' },
    { name: 'garbage', rule: { kind: 'garbage', id: 3, amount: 4 }, code: null },
    { name: 'truncate', rule: { kind: 'truncate', id: 3 }, code: 'bus.garbage' },
    { name: 'delay ngắn', rule: { kind: 'delay', id: 3, amount: 10 }, code: null },
    { name: 'delay quá hạn', rule: { kind: 'delay', id: 3, amount: 1e6 }, code: 'bus.timeout' },
  ];

  for (const c of cases) {
    for (const op of ['read', 'syncRead'] as const) {
      it(`fault.${c.name}.${op}: lỗi mọi lần → kết thúc trong hạn với ${c.code ?? 'thành công'}; retry ≤ 3`, async () => {
        const { vbus, bus } = await setup({ faults: [c.rule], chunking: true }, { retries: 3 });
        const t0 = vbus.now();
        const p =
          op === 'read' ? bus.read('Present_Position', 3) : bus.syncRead('Present_Position', IDS);
        if (c.code) await expect(p).rejects.toMatchObject({ code: c.code });
        else await p;
        const reply = op === 'read' ? 8 : 8 * IDS.length;
        expect(vbus.now() - t0).toBeLessThanOrEqual(bound(reply, MAX_RETRIES));
        expect(bus.stats().retries).toBeLessThanOrEqual(MAX_RETRIES);
        if (c.code) expect(bus.stats().retries).toBe(MAX_RETRIES);
      });
    }
  }

  it('fault.retry: lỗi một lần rồi hết → thử lại thành công, đếm retries', async () => {
    const { bus } = await setup(
      { faults: [{ kind: 'drop', instruction: SR, nth: [1, 2] }] },
      { retries: 2 },
    );
    const m = await bus.syncRead('Present_Position', IDS);
    expect(m.size).toBe(6);
    expect(bus.stats().retries).toBe(1);
  });

  it('fault.status: điện áp thấp, quá nhiệt, kẹt ra đúng mã khi READ; SYNC_READ vẫn trả giá trị như LeRobot', async () => {
    const { vbus, bus } = await setup();
    const want = { low_voltage: 'bus.low_voltage', overheat: 'bus.overheat', stall: 'bus.stall' };
    for (const [cond, code] of Object.entries(want)) {
      vbus.setCondition(2, cond as keyof typeof want);
      await expect(bus.read('Present_Position', 2)).rejects.toMatchObject({ code });
      const m = await bus.syncRead('Present_Position', IDS);
      expect(m.size).toBe(6);
      expect(bus.lastStatus(2)).not.toBe(0);
      vbus.setCondition(2, cond as keyof typeof want, false);
    }
    expect(bus.stats().retries).toBe(0);
  });

  it('fault.stall: servo kẹt không tiến tới goal', async () => {
    const { vbus, bus } = await setup();
    vbus.setCondition(4, 'stall');
    const before = vbus.servo(4)!.actualPosition;
    await bus.syncWrite('Goal_Position', new Map([[4, 3000]]));
    await bus.syncWrite('Torque_Enable', new Map([[4, 1]]));
    await vbus.clock.sleep(500);
    expect(vbus.servo(4)!.actualPosition).toBe(before);
  });

  it('fault.duplicate: hai servo cùng ID đè gói trên dây → lỗi đường truyền, kết thúc trong hạn', async () => {
    const { vbus, bus } = await setup({ ids: [1, 2, 3, 3, 5, 6] }, { retries: 3 });
    vbus.servos[3]!.setActual(100);
    const t0 = vbus.now();
    await expect(bus.read('Present_Position', 3)).rejects.toBeInstanceOf(BusError);
    expect(vbus.now() - t0).toBeLessThanOrEqual(bound(8, 3));
  });

  it('fault.unplug: rút USB giữa chừng ra bus.disconnected, không thử lại, không treo', async () => {
    const { vbus, bus } = await setup({}, { retries: 3 });
    await bus.syncRead('Present_Position', IDS);
    vbus.unplug();
    await expect(bus.syncRead('Present_Position', IDS)).rejects.toMatchObject({
      code: 'bus.disconnected',
    });
    await expect(bus.syncWrite('Goal_Position', new Map([[1, 1]]))).rejects.toMatchObject({
      code: 'bus.disconnected',
    });
    expect(bus.stats().retries).toBe(0);
  });

  it('fault.soak: 2.000 chu kỳ với 2% mất gói, 1% sai checksum, byte rác, trễ dao động, chia đoạn', async () => {
    const { vbus, bus } = await setup(
      {
        seed: 7,
        chunking: { minPieces: 1, maxPieces: 4 },
        faults: [
          { kind: 'drop', probability: 0.02 },
          { kind: 'checksum', probability: 0.01 },
          { kind: 'garbage', probability: 0.01 },
          { kind: 'truncate', probability: 0.005 },
          { kind: 'id_mismatch', probability: 0.005 },
          { kind: 'delay', probability: 0.2, amount: 3 },
        ],
      },
      { retries: 2 },
    );
    let ok = 0;
    let failed = 0;
    for (let i = 0; i < 2000; i++) {
      const t0 = vbus.now();
      const before = bus.stats().retries;
      try {
        await bus.syncRead('Present_Position', IDS);
        ok++;
      } catch (e) {
        expect(e).toBeInstanceOf(BusError);
        expect((e as BusError).code).toMatch(/^bus\./);
        failed++;
      }
      expect(vbus.now() - t0).toBeLessThanOrEqual(bound(48, 2));
      expect(bus.stats().retries - before).toBeLessThanOrEqual(2);
      await bus.syncWrite('Goal_Position', new Map(IDS.map((id) => [id, 2048 + (i % 100)])));
      await vbus.clock.sleep(33);
    }
    expect(ok + failed).toBe(2000);
    expect(ok).toBeGreaterThan(1950);
    expect(vbus.faultLog.length).toBeGreaterThan(100);
  });
});

describe('số đo', () => {
  it('cycle: một chu kỳ syncRead 6 + syncWrite 6 trên bus ảo', async () => {
    const { vbus, bus } = await setup();
    const N = 2000;
    const tv = vbus.now();
    const tw = performance.now();
    for (let i = 0; i < N; i++) {
      await bus.syncRead('Present_Position', IDS);
      await bus.syncWrite('Goal_Position', new Map(IDS.map((id) => [id, 2048])));
    }
    const virtualMs = (vbus.now() - tv) / N;
    const wallMs = (performance.now() - tw) / N;
    console.log(
      `[cycle] ảo ${virtualMs.toFixed(3)} ms/chu kỳ (Return_Delay_Time 250), CPU ${wallMs.toFixed(3)} ms/chu kỳ`,
    );
    expect(virtualMs).toBeLessThan(5);
    expect(wallMs).toBeLessThan(5);
  });
});
