// SPDX-License-Identifier: Apache-2.0
// Đầu-cuối feetech ↔ VirtualStsBus qua FakeSerialTransport: chặn ghi chỉ-đọc, mã lỗi trạng thái, đọc/ghi vị trí.
import { VirtualStsBus } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import fixture from '../../../tools/compat/bus/fixtures/vbus-status.json';
import type { SerialTransport } from '@faibotic/contracts';
import { StsBus } from '../src/index.ts';

/** Transport kịch bản: trả lần lượt các mẩu byte cho mỗi lần đọc, hết thì trả rỗng. */
function scripted(chunks: number[][]): SerialTransport {
  return {
    kind: 'fake',
    open: () => Promise.resolve(),
    write: () => Promise.resolve(),
    read: () => Promise.resolve(Uint8Array.from(chunks.shift() ?? [])),
    discardInput: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
}
const withChk = (b: number[]) => [0xff, 0xff, ...b, ~b.reduce((a, x) => a + x, 0) & 0xff];

async function setup() {
  const vbus = new VirtualStsBus();
  const t = new FakeSerialTransport(vbus);
  await t.open({ baudRate: 1_000_000 });
  return { vbus, bus: new StsBus(t, { timeoutMs: 50, retries: 0, now: () => vbus.now() }) };
}

describe('feetech ↔ VirtualStsBus', () => {
  it('e2e.read_only: ghi thanh ghi chỉ-đọc ra bus.register_read_only, không gói nào lên dây', async () => {
    const { vbus, bus } = await setup();
    await expect(bus.write('Present_Position', 1, 100)).rejects.toMatchObject({
      code: 'bus.register_read_only',
    });
    expect(vbus.wire).toHaveLength(0);
    expect(bus.stats().txPackets).toBe(0);
  });

  it('e2e.servo_status: statusBits của servo ảo ra đúng mã lỗi', async () => {
    const { vbus, bus } = await setup();
    for (const c of fixture.cases) {
      vbus.servo(c.id)!.statusBits = c.bits;
      await expect(bus.read('Present_Position', c.id), c.name).rejects.toMatchObject({
        code: c.code,
      });
      vbus.servo(c.id)!.statusBits = 0;
    }
    expect(await bus.ping(7)).toBeNull();
    expect(await bus.ping(1)).toEqual({ model: 777 });
  });

  it('e2e.position: ghi Goal_Position (cả giá trị âm của Homing_Offset), đọc lại; servo tiến tới goal', async () => {
    const { vbus, bus } = await setup();
    await bus.write('Homing_Offset', 2, -1234);
    expect(await bus.read('Homing_Offset', 2)).toBe(-1234);
    await bus.write('Homing_Offset', 2, 0);
    await bus.write('Goal_Position', 2, 2500);
    expect(await bus.read('Goal_Position', 2)).toBe(2500);
    await bus.write('Torque_Enable', 2, 1);
    await vbus.clock.sleep(1000);
    expect(Math.abs((await bus.read('Present_Position', 2)) - 2500)).toBeLessThanOrEqual(1);
    expect(bus.stats().rxErrors).toBe(0);
  });

  it('e2e.checksum: gói trả lời sai checksum ra bus.checksum', async () => {
    const vbus = new VirtualStsBus({ faults: [{ kind: 'checksum', id: 3 }] });
    const t = new FakeSerialTransport(vbus);
    await t.open({ baudRate: 1_000_000 });
    const bus = new StsBus(t, { timeoutMs: 50, retries: 0, now: () => vbus.now() });
    await expect(bus.read('Present_Position', 3)).rejects.toMatchObject({ code: 'bus.checksum' });
    expect(bus.stats().rxErrors).toBe(1);
  });

  it('e2e.garbage: gói trả lời thiếu byte dữ liệu ra bus.garbage', async () => {
    // READ Present_Position (2 byte) nhưng servo trả 1 byte, đúng checksum; có rác trước header
    const bus = new StsBus(scripted([[0x12, 0x34], withChk([1, 3, 0, 0x10])]), {
      timeoutMs: 50,
      retries: 0,
    });
    await expect(bus.read('Present_Position', 1)).rejects.toMatchObject({ code: 'bus.garbage' });
  });

  it('e2e.timeout: không có phản hồi ra bus.timeout đúng hạn', async () => {
    const { vbus, bus } = await setup();
    const t0 = vbus.now();
    await expect(bus.read('Present_Position', 9)).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(vbus.now() - t0).toBeCloseTo(50, 6);
  });

  it('e2e.port_closed: đóng transport giữa chừng ra bus.port_closed, không treo', async () => {
    const vbus = new VirtualStsBus();
    const t = new FakeSerialTransport(vbus);
    await t.open({ baudRate: 1_000_000 });
    const bus = new StsBus(t, 50, () => vbus.now());
    const pending = bus.read('Present_Position', 1);
    void t.close();
    await expect(pending).rejects.toMatchObject({ code: 'bus.port_closed' });
    await expect(bus.write('Goal_Position', 1, 2000)).rejects.toMatchObject({
      code: 'bus.port_closed',
    });
  });
});
