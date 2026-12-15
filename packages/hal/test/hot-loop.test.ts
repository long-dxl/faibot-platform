// SPDX-License-Identifier: Apache-2.0
// T2.8e (WP-208, phần bus/HAL): vòng nóng dùng hạn riêng theo plugin (SO-101: 12 ms) và không thử lại; mất gói
// trả lời thì `bus.timeout` sau ≤ 12 ms, đúng 1 gói gửi đi. Các đường khác giữ hạn 50 ms và thử lại như cũ.
import { VirtualStsBus, type VirtualStsBusOptions } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { StsBus } from '@faibotic/feetech';
import { describe, expect, it } from 'vitest';
import expectedCal from '../../../tools/compat/bus/fixtures/calib-lerobot.json';
import { createSo101Plugin, SO101_HOT_IO_TIMEOUT_MS } from '../src/index.ts';

const SYNC_READ = 0x82;

async function setup(o: VirtualStsBusOptions = {}) {
  const vbus = new VirtualStsBus(o);
  const t = new FakeSerialTransport(vbus);
  await t.open({ baudRate: 1_000_000 });
  const plugin = createSo101Plugin('follower', {
    clock: { now: () => vbus.now(), sleep: (ms) => vbus.clock.sleep(ms) },
  });
  const dev = await plugin.connect({ transports: { main: t } });
  return { vbus, t, dev, plugin };
}

const syncReads = (vbus: VirtualStsBus, from = 0) =>
  vbus.received.slice(from).filter((r) => r.instruction === SYNC_READ && r.params[0] === 56);

describe('T2.8e vòng nóng: hạn theo plugin, không thử lại', () => {
  it('t28e.capability: SO-101 khai hotIoTimeoutMs = 12', async () => {
    const { plugin } = await setup();
    expect(plugin.capabilities.hotIoTimeoutMs).toBe(12);
    expect(SO101_HOT_IO_TIMEOUT_MS).toBe(12);
  });

  it('t28e.read_state: mất gói trả lời → bus.timeout sau ≤ 12 ms, đúng 1 gói SYNC_READ gửi đi', async () => {
    let drop = false;
    const { vbus, dev } = await setup({
      dropRequest: (r) => drop && r.instruction === SYNC_READ,
    });
    await dev.applyCalibration(expectedCal);
    const mark = vbus.received.length;
    drop = true;
    const t0 = vbus.now();
    await expect(dev.readState()).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(vbus.now() - t0).toBeLessThanOrEqual(12);
    expect(syncReads(vbus, mark)).toHaveLength(1);
    // tick sau đọc lại bình thường
    drop = false;
    expect(Object.keys(await dev.readState())).toHaveLength(6);
  });

  it('t28e.servo_drop: một servo không trả lời (lỗi giả trên gói trả lời) → cũng ≤ 12 ms, 1 gói', async () => {
    const { vbus, dev } = await setup({
      faults: [{ kind: 'drop', id: 4, instruction: SYNC_READ, nth: [3] }],
    });
    await dev.applyCalibration(expectedCal);
    // lần 1, 2 của luật là hai SYNC_READ Torque_Enable, Lock trong applyCalibration; lần 3 là readState
    const mark = vbus.received.length;
    const t0 = vbus.now();
    await expect(dev.readState()).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(vbus.now() - t0).toBeLessThanOrEqual(12);
    expect(syncReads(vbus, mark)).toHaveLength(1);
    expect(vbus.faultLog).toHaveLength(1);
  });

  it('t28e.default_path: đường khác (readTorque) giữ hạn mặc định và thử lại (1 + 2 lần)', async () => {
    const { vbus, dev } = await setup({ dropRequest: (r) => r.instruction === SYNC_READ });
    const t0 = vbus.now();
    await expect(dev.readTorque()).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(vbus.now() - t0).toBeGreaterThan(3 * 50);
    expect(vbus.received.filter((r) => r.instruction === SYNC_READ)).toHaveLength(3);
  });

  it('t28e.bus: StsBus nhận CallOptions.timeoutMs cho từng lệnh', async () => {
    const vbus = new VirtualStsBus({ dropRequest: () => true });
    const t = new FakeSerialTransport(vbus);
    await t.open({ baudRate: 1_000_000 });
    const bus = new StsBus(t, { now: () => vbus.now() });
    const t0 = vbus.now();
    await expect(
      bus.syncRead('Present_Position', [1, 2], { retries: 0, timeoutMs: 12 }),
    ).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(vbus.now() - t0).toBeCloseTo(12, 6);
  });
});
