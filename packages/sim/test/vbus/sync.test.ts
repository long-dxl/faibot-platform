// SPDX-License-Identifier: Apache-2.0
// Bus ảo GĐ1: SYNC_READ, SYNC_WRITE, REG_WRITE/ACTION, tình trạng servo, rút USB, trùng ID, onRequest.
import { describe, expect, it } from 'vitest';
import {
  buildPacket,
  INST,
  PacketParser,
  PeerDisconnectedError,
  VirtualStsBus,
  type ParsedPacket,
} from '../../src/index.ts';

async function drain(bus: VirtualStsBus, ms = 20): Promise<ParsedPacket[]> {
  await bus.clock.sleep(ms);
  return new PacketParser().push(bus.hostRead(4096));
}

describe('vbus GĐ1', () => {
  it('vbus.sync_read: mỗi servo trong danh sách trả một gói, đúng thứ tự, nối tiếp trên dây', async () => {
    const bus = new VirtualStsBus();
    bus.servos.forEach((s, i) => s.setActual(1000 + i));
    bus.hostWrite(buildPacket(0xfe, INST.SYNC_READ, [56, 2, 3, 1, 6]));
    const got = await drain(bus);
    expect(got.map((p) => p.id)).toEqual([3, 1, 6]);
    expect(got.map((p) => p.params[0]! | (p.params[1]! << 8))).toEqual([1002, 1000, 1005]);
  });

  it('vbus.sync_write: ghi từng servo, không trả lời', async () => {
    const bus = new VirtualStsBus();
    bus.hostWrite(buildPacket(0xfe, INST.SYNC_WRITE, [42, 2, 1, 0x10, 0x01, 2, 0x20, 0x02]));
    expect(await drain(bus)).toHaveLength(0);
    expect(bus.servo(1)!.get('Goal_Position')).toBe(0x110);
    expect(bus.servo(2)!.get('Goal_Position')).toBe(0x220);
  });

  it('vbus.reg_write: REG_WRITE chỉ có hiệu lực sau ACTION', async () => {
    const bus = new VirtualStsBus();
    bus.hostWrite(buildPacket(1, INST.REG_WRITE, [42, 0x34, 0x02]));
    await drain(bus);
    expect(bus.servo(1)!.get('Goal_Position')).not.toBe(0x234);
    bus.hostWrite(buildPacket(0xfe, INST.ACTION));
    expect(bus.servo(1)!.get('Goal_Position')).toBe(0x234);
  });

  it('vbus.conditions: điện áp thấp, quá nhiệt, kẹt đặt bit lỗi và thanh ghi đo', async () => {
    const bus = new VirtualStsBus();
    bus.setCondition(2, 'low_voltage');
    bus.setCondition(2, 'overheat');
    expect(bus.servo(2)!.getRaw('Present_Voltage')).toBe(45);
    expect(bus.servo(2)!.getRaw('Present_Temperature')).toBe(80);
    bus.hostWrite(buildPacket(2, INST.PING));
    expect((await drain(bus))[0]!.head).toBe(1 | 4);
    bus.setCondition(2, 'low_voltage', false);
    bus.setCondition(2, 'overheat', false);
    expect(bus.servo(2)!.statusBits).toBe(0);
  });

  it('vbus.unplug: mọi lệnh SerialPeer ném lỗi bus.disconnected', async () => {
    const bus = new VirtualStsBus();
    bus.unplug();
    expect(() => bus.hostWrite(buildPacket(1, INST.PING))).toThrow(PeerDisconnectedError);
    expect(() => bus.hostRead(10)).toThrowError(
      expect.objectContaining({ code: 'bus.disconnected' }),
    );
    await expect(bus.waitReadable(1)).rejects.toBeInstanceOf(PeerDisconnectedError);
    bus.replug();
    bus.hostWrite(buildPacket(1, INST.PING));
    expect(await drain(bus)).toHaveLength(1);
  });

  it('vbus.duplicate: hai servo cùng ID trả lời đè nhau, gói hỏng', async () => {
    const bus = new VirtualStsBus({ ids: [1, 1] });
    bus.servos[1]!.setActual(10);
    bus.hostWrite(buildPacket(1, INST.READ, [56, 2]));
    const got = await drain(bus);
    expect(got.every((p) => !p.ok) || got.length === 0).toBe(true);
  });

  it('vbus.onRequest: gọi trước khi xử lý, sửa được trạng thái servo', async () => {
    const seen: number[] = [];
    const bus = new VirtualStsBus({
      onRequest: (r, b) => {
        seen.push(r.instruction);
        if (r.instruction === INST.READ) b.servo(1)!.setActual(777);
      },
    });
    bus.hostWrite(buildPacket(1, INST.READ, [56, 2]));
    const [p] = await drain(bus);
    expect(p!.params[0]! | (p!.params[1]! << 8)).toBe(777);
    expect(seen).toEqual([INST.READ]);
  });
});
