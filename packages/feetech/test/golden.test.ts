// SPDX-License-Identifier: Apache-2.0
// T1.1: byte do StsBus gửi lên dây trùng 100% byte do FeetechMotorsBus / scservo_sdk (LeRobot 0.6.1) gửi
// cho cùng thao tác. Fixture sinh bằng tools/compat/bus/gen_fixtures.py.
import { VirtualStsBus } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import ops from '../../../tools/compat/bus/fixtures/ops.json';
import packets from '../../../tools/compat/bus/fixtures/packets.json';
import signmag from '../../../tools/compat/bus/fixtures/signmag.json';
import { FEETECH_INSTRUCTION, type Reg } from '@faibotic/contracts';
import { decodeValue, encodeInstruction, encodeValue, StsBus } from '../src/index.ts';

type Call =
  | { fn: 'ping'; id: number }
  | { fn: 'read'; reg: string; id: number }
  | { fn: 'write'; reg: string; id: number; value: number }
  | { fn: 'syncRead'; reg: string; ids: number[] }
  | { fn: 'syncWrite'; reg: string; values: [number, number][] }
  | { fn: string };

/** Bus ảo có vị trí hiện tại giống cổng giả của fixture, để kết quả đọc cũng so được. */
async function setup() {
  const vbus = new VirtualStsBus();
  const present: Record<string, number> = { 1: 2100, 2: 1890, 3: 3000, 4: 1024, 5: 2047, 6: 2600 };
  for (const s of vbus.servos) s.setActual(present[s.id]!);
  const t = new FakeSerialTransport(vbus);
  await t.open({ baudRate: 1_000_000 });
  return { vbus, bus: new StsBus(t, 50, () => vbus.now()) };
}

/** Chạy một thao tác mức bus; trả `undefined` nếu thao tác thuộc mức tay (HAL kiểm ở WP-105). */
async function run(bus: StsBus, c: Call): Promise<{ result: unknown } | undefined> {
  switch (c.fn) {
    case 'ping': {
      const r = await bus.ping((c as { id: number }).id);
      return { result: r?.model };
    }
    case 'read': {
      const x = c as { reg: Reg; id: number };
      return { result: await bus.read(x.reg, x.id) };
    }
    case 'write': {
      const x = c as { reg: Reg; id: number; value: number };
      await bus.write(x.reg, x.id, x.value);
      return { result: undefined };
    }
    case 'syncRead': {
      const x = c as { reg: Reg; ids: number[] };
      const m = await bus.syncRead(x.reg, x.ids);
      return { result: Object.fromEntries([...m].map(([k, v]) => [String(k), v])) };
    }
    case 'syncWrite': {
      const x = c as { reg: Reg; values: [number, number][] };
      await bus.syncWrite(x.reg, new Map(x.values));
      return { result: undefined };
    }
    default:
      return undefined;
  }
}

const BUS_LEVEL = new Set(['ping', 'read', 'write', 'syncRead', 'syncWrite']);

describe('T1.1 golden', () => {
  it('golden.packets: encodeInstruction trùng gói tin txPacket của SDK', () => {
    const I = FEETECH_INSTRUCTION;
    const built = [
      encodeInstruction(1, I.PING, []),
      encodeInstruction(1, I.READ, [56, 2]),
      encodeInstruction(6, I.READ, [3, 2]),
      encodeInstruction(3, I.WRITE, [42, ...encodeValue('Goal_Position', -1234)]),
      encodeInstruction(2, I.WRITE, [40, ...encodeValue('Torque_Enable', 1)]),
    ];
    expect(built.map((b) => [...b])).toEqual(packets.packets.map((p) => p.bytes));
  });

  it('golden.signmag: encodeValue/decodeValue trùng encode_sign_magnitude và SCS_LOBYTE/HIBYTE', () => {
    for (const c of signmag.cases) {
      const reg = c.register as Reg;
      expect(encodeValue(reg, c.value), `${reg} ${c.value}`).toEqual(c.bytes);
      expect(decodeValue(reg, c.bytes)).toBe(c.value);
    }
  });

  it('golden.ops: mọi thao tác mức bus của FeetechMotorsBus ra cùng byte trên dây, cùng kết quả đọc', async () => {
    let checked = 0;
    for (const o of ops.ops) {
      const call = o.call as Call;
      if (!BUS_LEVEL.has(call.fn)) continue;
      const { vbus, bus } = await setup();
      const out = await run(bus, call);
      const sent = vbus.wire.filter((w) => w.dir === 'host->bus').map((w) => w.bytes);
      expect(sent, o.name).toEqual(o.packets);
      if ('result' in o) expect(out?.result, o.name).toEqual(o.result);
      checked++;
    }
    expect(checked).toBe(ops.ops.filter((o) => BUS_LEVEL.has(o.call.fn)).length);
    expect(checked).toBeGreaterThanOrEqual(21);
  });
});
