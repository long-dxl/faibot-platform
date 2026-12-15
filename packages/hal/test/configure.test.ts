// SPDX-License-Identifier: Apache-2.0
// T1.8 (WP-108): `configure()` của HAL khớp `SOFollower.configure()`/`SOLeader.configure()` LeRobot 0.6.1.
// Vết bus Python lấy qua pty trên VirtualStsBus (tools/compat/bus/tests/test_configure_pty.py) ghi trong
// configure-lerobot.json; ở đây TS chạy trên bus ảo cùng trạng thái đầu và phải trùng: (a) chuỗi lệnh ghi,
// trừ một SYNC_WRITE Goal_Position soft start đã khai; (b) ảnh chụp bộ nhớ (cả bản lưu EEPROM) từng byte;
// (c) lỗi giả giữa bước 3 thì follower vẫn bật lại torque, lỗi có mã `bus.*`; (d) leader để tắt torque.
import {
  applyRegisters,
  snapshotRegisters,
  VirtualStsBus,
  type VirtualStsBusOptions,
  type WireRecord,
} from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import init from '../../../tools/compat/bus/fixtures/configure-init.json';
import expected from '../../../tools/compat/bus/fixtures/configure-lerobot.json';
import { createSo101Plugin } from '../src/index.ts';

interface Write {
  inst: string;
  id: number;
  addr: number;
  data: number[];
}

const GOAL_POSITION = 42;
const INSTR: Record<number, string> = { 0x03: 'WRITE', 0x04: 'REG_WRITE', 0x83: 'SYNC_WRITE' };

/** Như `writes_of` của test Python: lệnh ghi theo thứ tự trên dây, SYNC_WRITE tách theo ID. */
function writesOf(wire: readonly WireRecord[]): Write[] {
  const host = wire.filter((w) => w.dir === 'host->bus').flatMap((w) => w.bytes);
  const out: Write[] = [];
  let i = 0;
  while (i + 4 <= host.length) {
    if (host[i] !== 0xff || host[i + 1] !== 0xff) {
      i++;
      continue;
    }
    const n = host[i + 3]!;
    const p = host.slice(i, i + 4 + n);
    i += 4 + n;
    const [id, instr, params] = [p[2]!, p[4]!, p.slice(5, -1)];
    if (instr === 0x03 || instr === 0x04) {
      out.push({ inst: INSTR[instr]!, id, addr: params[0]!, data: params.slice(1) });
    } else if (instr === 0x83) {
      const [addr, size] = [params[0]!, params[1]!];
      for (let k = 2; k < params.length; k += size + 1) {
        out.push({
          inst: 'SYNC_WRITE',
          id: params[k]!,
          addr,
          data: params.slice(k + 1, k + 1 + size),
        });
      }
    }
  }
  return out;
}

async function setup(role: 'follower' | 'leader', o: VirtualStsBusOptions = {}) {
  const vbus = new VirtualStsBus(o);
  applyRegisters(vbus, init.servos);
  const t = new FakeSerialTransport(vbus);
  await t.open({ baudRate: 1_000_000 });
  const plugin = createSo101Plugin(role, {
    clock: { now: () => vbus.now(), sleep: (ms) => vbus.clock.sleep(ms) },
  });
  const dev = await plugin.connect({ transports: { main: t } });
  return { vbus, dev };
}

const torque = (vbus: VirtualStsBus) => vbus.servos.map((s) => s.getRaw('Torque_Enable'));
const lock = (vbus: VirtualStsBus) => vbus.servos.map((s) => s.getRaw('Lock'));

describe('T1.8 configure() như LeRobot 0.6.1', () => {
  it('t18.follower: chuỗi lệnh ghi trùng Python trừ một SYNC_WRITE soft start; bộ nhớ cuối trùng từng byte', async () => {
    const { vbus, dev } = await setup('follower');
    expect(vbus.wire).toEqual([]); // connect không ghi gì
    await dev.configure();
    await vbus.clock.sleep(300); // như Python chờ trước khi dừng bus
    const got = writesOf(vbus.wire);
    const soft = got.filter((w) => w.inst === 'SYNC_WRITE');
    expect(soft.map((w) => [w.addr, w.id])).toEqual(
      [1, 2, 3, 4, 5, 6].map((id) => [GOAL_POSITION, id]),
    );
    // soft start nằm ngay trước khối bật torque (Torque_Enable = 1 của motor đầu)
    const firstEnable = got.findIndex((w) => w.addr === 40 && w.data[0] === 1);
    expect(got.slice(firstEnable - 6, firstEnable)).toEqual(soft);
    expect(got.filter((w) => w.inst !== 'SYNC_WRITE')).toEqual(expected.follower.writes);
    expect(snapshotRegisters(vbus)).toEqual(expected.follower.registers);
    expect(torque(vbus)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(lock(vbus)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('t18.leader: chuỗi lệnh ghi và bộ nhớ cuối trùng Python; torque để tắt', async () => {
    const { vbus, dev } = await setup('leader');
    await dev.configure();
    await vbus.clock.sleep(300);
    expect(writesOf(vbus.wire)).toEqual(expected.leader.writes);
    expect(snapshotRegisters(vbus)).toEqual(expected.leader.registers);
    expect(torque(vbus)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('t18.fault: mất trả lời lệnh ghi P_Coefficient của servo 3 → không thử lại, vẫn bật lại torque, lỗi bus.timeout', async () => {
    // lệnh WRITE thứ 7 tới servo 3: Torque_Enable, Lock, Return_Delay_Time, Maximum_Acceleration,
    // Acceleration, Operating_Mode, P_Coefficient
    const { vbus, dev } = await setup('follower', {
      faults: [{ kind: 'drop', id: 3, instruction: 0x03, nth: [7] }],
    });
    await expect(dev.configure()).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(vbus.faultLog).toHaveLength(1);
    const got = writesOf(vbus.wire);
    expect(got.filter((w) => w.id === 3 && w.addr === 21)).toHaveLength(1); // EEPROM: không thử lại
    // bước 3 dừng ở servo 3; không ghi gì của servo 4–6 ở bước này
    expect(got.some((w) => w.id === 6 && w.addr === 36)).toBe(false);
    expect(torque(vbus)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(lock(vbus)).toEqual([1, 1, 1, 1, 1, 1]);
    // soft start: goal = vị trí hiện tại, servo không giật
    for (const s of vbus.servos) expect(s.get('Goal_Position')).toBe(s.get('Present_Position'));
  });

  it('t18.soft_start_fail: không đọc được vị trí thì không bật torque (tránh giật về goal cũ), lỗi bus.*', async () => {
    const { vbus, dev } = await setup('follower', {
      faults: [{ kind: 'drop', instruction: 0x82 }],
    });
    await expect(dev.configure()).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(torque(vbus)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('t18.persist: giá trị cấu hình nằm trong bản lưu EEPROM (ghi khi Lock = 0), còn sau khi tắt nguồn', async () => {
    const { vbus, dev } = await setup('follower');
    await dev.configure();
    vbus.powerCycle();
    for (const s of vbus.servos) {
      expect(s.getRaw('Return_Delay_Time')).toBe(0);
      expect(s.getRaw('P_Coefficient')).toBe(16);
      expect(s.getRaw('Phase') & 0x10).toBe(0);
    }
    expect(vbus.servo(6)!.getRaw('Max_Torque_Limit')).toBe(500);
  });
});
