// SPDX-License-Identifier: Apache-2.0
// T0.9: bộ test khung bus ảo (vbus.*) và camera giả (fakecam.frames), PLAN GĐ0 §8.
// Đọc phía host bằng một bộ đọc tối thiểu cài cùng cấu trúc với FakeSerialTransport
// (sim không import @faibotic/transport theo chiều phụ thuộc).
import { describe, expect, it } from 'vitest';
import signmag from '../../../../tools/compat/bus/fixtures/signmag.json';
import tables from '../../../../tools/compat/bus/fixtures/sts3215-tables.json';
import packets from '../../../../tools/compat/bus/fixtures/packets.json';
import {
  buildPacket,
  decodeFrameIndex,
  encodeSignMagnitude,
  FakeCamera,
  INST,
  ManualClock,
  PacketParser,
  VBUS_ERRBIT_ACCESS,
  VirtualStsBus,
  VSTS_TABLE,
  type ParsedPacket,
  type VirtualStsBusOptions,
} from '../../src/index.ts';

/** Đọc một gói trạng thái như rxPacket của SDK: đọc từng mẩu tới khi đủ gói hoặc hết giờ. */
async function readPacket(bus: VirtualStsBus, timeoutMs = 10) {
  const parser = new PacketParser();
  const deadline = bus.now() + timeoutMs;
  let reads = 0;
  for (;;) {
    const b = bus.hostRead(64);
    if (b.length > 0) {
      reads++;
      const got = parser.push(b);
      if (got.length > 0) return { pkt: got[0] as ParsedPacket, reads };
      continue;
    }
    const rem = deadline - bus.now();
    if (rem <= 0) return { pkt: null, reads };
    await bus.waitReadable(rem);
  }
}
const send = (bus: VirtualStsBus, id: number, instr: number, params: number[] = []) =>
  bus.hostWrite(buildPacket(id, instr, params));
const reg = (name: keyof typeof VSTS_TABLE) => VSTS_TABLE[name];

describe('T0.9 vbus', () => {
  it('vbus.ping: PING ID 1–6 trả gói trạng thái đúng checksum; ID 7 hết giờ', async () => {
    const bus = new VirtualStsBus();
    expect([...buildPacket(1, INST.PING)]).toEqual(packets.packets[0]!.bytes);
    for (let id = 1; id <= 6; id++) {
      send(bus, id, INST.PING);
      const { pkt } = await readPacket(bus);
      expect(pkt).toMatchObject({ id, head: 0, ok: true });
    }
    const t0 = bus.now();
    send(bus, 7, INST.PING);
    const { pkt } = await readPacket(bus, 10);
    expect(pkt).toBeNull();
    expect(bus.now() - t0).toBeCloseTo(10, 9);
    send(bus, 1, INST.READ, [reg('Model_Number').address, 2]);
    const m = (await readPacket(bus)).pkt!;
    expect(m.params[0]! | (m.params[1]! << 8)).toBe(tables.model_number);
  });

  it('vbus.rw: WRITE Goal_Position rồi READ lại đúng byte (thấp trước); chỉ-đọc từ chối ghi', async () => {
    const bus = new VirtualStsBus();
    const g = reg('Goal_Position').address;
    send(bus, 3, INST.WRITE, [g, 0x34, 0x0c]);
    expect((await readPacket(bus)).pkt).toMatchObject({ id: 3, head: 0, ok: true });
    send(bus, 3, INST.READ, [g, 2]);
    expect([...(await readPacket(bus)).pkt!.params]).toEqual([0x34, 0x0c]);
    expect(bus.servo(3)!.get('Goal_Position')).toBe(0x0c34);
    const p = reg('Present_Position').address;
    const before = bus.servo(2)!.getRaw('Present_Position');
    send(bus, 2, INST.WRITE, [p, 0, 0]);
    expect((await readPacket(bus)).pkt).toMatchObject({ head: VBUS_ERRBIT_ACCESS, ok: true });
    expect(bus.servo(2)!.getRaw('Present_Position')).toBe(before);
  });

  it('vbus.chunked: bật chia đoạn, bộ đọc phía trên vẫn ghép đúng gói', async () => {
    const bus = new VirtualStsBus({ chunking: true, seed: 5 });
    for (let id = 1; id <= 6; id++) {
      send(bus, id, INST.READ, [reg('Present_Position').address, 2]);
      const { pkt, reads } = await readPacket(bus);
      expect(pkt).toMatchObject({ id, ok: true });
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(reads).toBeLessThanOrEqual(3);
    }
  });

  it('vbus.fault: mất gói → hết giờ trả rỗng đúng hạn; sai checksum → gói bị đánh dấu hỏng', async () => {
    const bus = new VirtualStsBus({
      faults: [
        { kind: 'drop', id: 1, nth: [1] },
        { kind: 'checksum', id: 2 },
      ],
    });
    const t0 = bus.now();
    send(bus, 1, INST.PING);
    expect((await readPacket(bus, 20)).pkt).toBeNull();
    expect(bus.now() - t0).toBeCloseTo(20, 9);
    send(bus, 1, INST.PING);
    expect((await readPacket(bus)).pkt).toMatchObject({ ok: true });
    send(bus, 2, INST.PING);
    expect((await readPacket(bus)).pkt).toMatchObject({ id: 2, ok: false });
    expect(bus.faultLog.map((f) => f.kind)).toEqual(['drop', 'checksum']);
    const bad = buildPacket(3, INST.PING);
    bad[5] = bad[5]! ^ 1;
    bus.hostWrite(bad);
    expect((await readPacket(bus, 5)).pkt).toBeNull();
    expect(bus.corruptedRequests).toBe(1);
  });

  it('vbus.dynamics: sau 5τ Present cách goal dưới 1%; tắt torque thì đứng yên', () => {
    const clock = new ManualClock();
    const bus = new VirtualStsBus({ clock, dynamics: { tauMs: 60, maxSpeed: Infinity } });
    const s = bus.servo(1)!;
    s.set('Torque_Enable', 1);
    s.set('Goal_Position', 2548);
    s.refresh();
    clock.advance(300);
    const p = bus.servo(1)!.get('Present_Position');
    expect(Math.abs(2548 - p) / 500).toBeLessThan(0.01);
    s.set('Torque_Enable', 0);
    s.set('Goal_Position', 1000);
    clock.advance(500);
    expect(bus.servo(1)!.get('Present_Position')).toBe(p);
    // trần tốc độ mặc định giới hạn bước
    const capped = new VirtualStsBus({ clock });
    const c = capped.servo(1)!;
    c.set('Torque_Enable', 1);
    c.set('Goal_Position', 4000);
    clock.advance(100);
    expect(capped.servo(1)!.get('Present_Position') - 2048).toBeLessThanOrEqual(301);
  });

  it('vbus.signmag: giá trị âm ở Homing_Offset (bit 11), Goal_Position (bit 15) đúng byte như LeRobot', async () => {
    expect(signmag.lerobot).toBe('0.6.1');
    for (const c of signmag.cases) {
      expect(encodeSignMagnitude(c.value, c.sign_bit), `${c.register} ${c.value}`).toBe(c.encoded);
    }
    const bus = new VirtualStsBus();
    for (const c of signmag.cases.filter(
      (x) => x.register === 'Homing_Offset' || x.register === 'Goal_Position',
    )) {
      const a = reg(c.register as 'Homing_Offset').address;
      send(bus, 4, INST.WRITE, [a, ...c.bytes]);
      expect((await readPacket(bus)).pkt).toMatchObject({ head: 0 });
      send(bus, 4, INST.READ, [a, 2]);
      expect([...(await readPacket(bus)).pkt!.params]).toEqual(c.bytes);
      expect(bus.servo(4)!.get(c.register as 'Homing_Offset')).toBe(c.value);
    }
    const w = packets.packets.find((p) => p.name.startsWith('write id3 Goal'))!;
    const g = encodeSignMagnitude(-1234, 15);
    expect([...buildPacket(3, INST.WRITE, [42, g & 0xff, g >> 8])]).toEqual(w.bytes);
  });

  it('vbus.deterministic: cùng seed và kịch bản cho cùng chuỗi byte', async () => {
    const run = async () => {
      const o: VirtualStsBusOptions = {
        seed: 42,
        chunking: true,
        faults: [
          { kind: 'drop', probability: 0.2 },
          { kind: 'checksum', probability: 0.1 },
        ],
      };
      const bus = new VirtualStsBus(o);
      for (let i = 0; i < 60; i++) {
        const id = 1 + (i % 6);
        send(bus, id, INST.WRITE, [reg('Goal_Position').address, (i * 37) & 0xff, 0x08]);
        await readPacket(bus);
        send(bus, id, INST.READ, [reg('Present_Position').address, 2]);
        await readPacket(bus);
      }
      return JSON.stringify(bus.wire);
    };
    const a = await run();
    expect(await run()).toBe(a);
  });
});

describe('T0.9 fakecam', () => {
  it('fakecam.frames: 90 khung liên tiếp, số khung tăng đều, timestamp lệch ≤ 1 ms so với đồng hồ giả', async () => {
    const clock = new ManualClock(1000);
    const cam = new FakeCamera({ clock, fps: 30, width: 640, height: 480 });
    for (let i = 0; i < 90; i++) {
      const f = await cam.nextFrame();
      expect(f.index).toBe(i);
      expect(decodeFrameIndex(f.rgba, f.width)).toBe(i);
      expect(Math.abs(f.tCaptureMs - clock.now())).toBeLessThanOrEqual(1);
      expect(Math.abs(f.tCaptureMs - (1000 + (i * 1000) / 30))).toBeLessThanOrEqual(1);
      expect(f.rgba.length).toBe(640 * 480 * 4);
    }
  });
});
