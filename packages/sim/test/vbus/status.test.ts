// SPDX-License-Identifier: Apache-2.0
// Gói trạng thái có bit lỗi từ VirtualStsBus; byte phải trùng fixture mà test của feetech dùng để kiểm mã lỗi.
import { describe, expect, it } from 'vitest';
import fixture from '../../../../tools/compat/bus/fixtures/vbus-status.json';
import { buildPacket, INST, PacketParser, VirtualStsBus } from '../../src/index.ts';

async function ping(bus: VirtualStsBus, id: number): Promise<number[]> {
  bus.hostWrite(buildPacket(id, INST.PING));
  await bus.waitReadable(10);
  const p = new PacketParser().push(bus.hostRead(64))[0]!;
  return [...p.raw];
}

describe('vbus.status', () => {
  it('vbus.status-bits: bit lỗi của servo ảo có trong byte lỗi của gói trạng thái', async () => {
    const bus = new VirtualStsBus();
    for (const c of fixture.cases) {
      bus.servo(c.id)!.statusBits = c.bits;
      expect(await ping(bus, c.id), c.name).toEqual(c.packet);
    }
  });
});
