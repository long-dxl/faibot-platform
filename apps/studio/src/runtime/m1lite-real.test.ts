// SPDX-License-Identifier: Apache-2.0
// ML.10.real (unit): Platform nối runtime thật của Faibot M1 bản gọn. Dựng đúng `control.worker.ts` của bản build thường
// trong Node (runtime thật, plugin `faibot_m1_lite`, VirtualM1Lite trên hai bus ảo), tên worker bật cấu hình test như
// e2e; gọi qua RPC như Platform:
// - bus gửi theo `connectBuses` (hai bus `left`, `right`) được runtime nhận;
// - bước calibrate có khoá `calibrate.m1lite.*`, mỗi khoá có câu tiếng Việt riêng;
// - `runtime.motion` tới được Studio (`emitMotion` đã nối);
// - lỗi giả riêng (`simM1LiteFault`) qua control-host ra đúng mã lỗi;
// - leader thứ hai: calibration theo vai trò leader, nối kèm file; teleop hai leader trên leader ảo thứ hai (bus riêng).
import type { ArmDescription, CalibrationStep } from '@faibotic/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STEP_TEXTS } from '../i18n/ui.vi.ts';
import { M1_LITE_TYPE, m1LiteMap } from './m1lite.ts';
import { controlWorkerName } from './m1lite-sim.ts';
import { LEADER_TYPE, connectBuses } from './robots.ts';
import { createRpcClient, type ReadyRpcClient } from './rpc-client.ts';
import type { ControlEvents, ControlMethods } from './session.ts';

let client: ReadyRpcClient<ControlMethods, ControlEvents>;
let channel: MessageChannel;
const motion: ControlEvents['runtime.motion'][] = [];
let desc: ArmDescription;

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
  return 'không ném';
};

beforeAll(async () => {
  channel = new MessageChannel();
  // Như trình duyệt: tên worker mang cờ cấu hình test (sessionStorage `studio-e2e-m1lite-sim` = 1).
  (channel.port1 as unknown as { name: string }).name = controlWorkerName('1');
  (globalThis as { self?: unknown }).self = channel.port1;
  await import('./control.worker.ts');
  client = createRpcClient<ControlMethods, ControlEvents>(channel.port2, { timeoutMs: 20_000 });
  await client.ready;
  client.on('runtime.motion', (m) => motion.push(m));
  await client.call('connect', {
    role: 'follower',
    type: M1_LITE_TYPE,
    buses: connectBuses(M1_LITE_TYPE, 'fake'),
  });
  const d = await client.call('describeArm', 'follower');
  if (d === null) throw new Error('runtime thật không mô tả bản gọn');
  desc = d;
}, 30_000);

afterAll(() => {
  client.dispose();
  channel.port1.close();
  channel.port2.close();
  delete (globalThis as { self?: unknown }).self;
});

describe('ML.10.real: Platform trên runtime thật của bản gọn', () => {
  it('ml10.real.readcal: đọc calibration trên servo của bản gọn vừa nối (Platform so file lúc nối)', async () => {
    const servo = await client.call('readCalibration', 'follower');
    expect(Object.keys(servo).length).toBeGreaterThanOrEqual(15);
  });

  it('ml10.real.connect: hai bus của connectBuses được nhận; cấu hình test mở đế và lift', () => {
    expect(desc.type).toBe(M1_LITE_TYPE);
    expect(desc.capabilities.buses).toEqual(['left', 'right']);
    expect(desc.capabilities.base).toBeDefined();
    expect(desc.capabilities.lift).toBeDefined();
    expect(desc.joints).toHaveLength(16);
  });

  it('ml10.real.steps: bước calibrate khoá calibrate.m1lite.*, có câu tiếng Việt riêng', async () => {
    const steps: readonly CalibrationStep[] = await client.call('listCalibrationSteps', 'follower');
    expect(steps.map((s) => s.messageKey)).toEqual([
      'calibrate.m1lite.prepare',
      'calibrate.m1lite.center',
      'calibrate.m1lite.range',
    ]);
    for (const s of steps) {
      const t = STEP_TEXTS[s.messageKey];
      expect(t, s.messageKey).toBeDefined();
      expect(t!.body).toMatch(/hai tay|tay trái/);
    }
  });

  it('ml10.real.second: leader thứ hai nối kèm calibration của vai trò leader, không bật torque, ngắt được', async () => {
    await client.call('connect', {
      role: 'leader',
      type: LEADER_TYPE,
      buses: connectBuses(LEADER_TYPE, 'fake'),
    });
    await client.call('simPresetCalibration', 'leader');
    const cal = await client.call('readCalibration', 'leader');
    // Chưa nối leader thứ hai: chế độ hai leader bị từ chối.
    expect(await client.call('getSecondLeader', undefined)).toBeNull();
    const info = await client.call('connectSecondLeader', {
      type: LEADER_TYPE,
      buses: connectBuses(LEADER_TYPE, 'fake'),
      calibration: cal,
    });
    expect(info.role).toBe('leader');
    expect(info.torque).toBe(false);
    expect(await client.call('getSecondLeader', undefined)).not.toBeNull();
    const map = m1LiteMap(desc, 'dual');
    expect(map.rules.filter((r) => r.leaderArm === 'second')).toHaveLength(6);
    await client.call('disconnectSecondLeader', undefined);
    expect(await client.call('getSecondLeader', undefined)).toBeNull();
  }, 60_000);

  it('ml10.real.dual: hai leader ảo (bus riêng) lái hai tay; runtime.second_leader.joints tới Platform', async () => {
    await client.call('connectSecondLeader', {
      type: LEADER_TYPE,
      buses: connectBuses(LEADER_TYPE, 'fake'),
      calibration: await client.call('readCalibration', 'leader'),
    });
    const got: unknown[] = [];
    const off = client.on('runtime.second_leader.joints', (j) => got.push(j));
    await client.call('simPresetCalibration', 'follower');
    // Ngoài phiên runtime không đọc lift nên bộ đếm mất dấu (gap) khi vào phiên: về gốc trong phiên.
    await client.call('startTeleop', { map: m1LiteMap(desc, 'dual'), fps: 30 });
    await client.call('homeLift', undefined);
    await new Promise((r) => setTimeout(r, 600));
    expect(await client.call('getState', undefined)).toBe('teleop');
    await client.call('stop', undefined);
    off();
    expect(got.length).toBeGreaterThan(5);
    await client.call('disconnectSecondLeader', undefined);
  }, 60_000);

  it('ml10.real.faults: lift_stall → về gốc hết giờ; none gỡ; runtime.motion tới Platform', async () => {
    await client.call('simM1LiteFault', { role: 'follower', fault: 'lift_stall' });
    expect(await code(client.call('homeLift', undefined))).toBe('hal.lift_homing_timeout');
    await client.call('simM1LiteFault', { role: 'follower', fault: 'none' });
    motion.length = 0;
    await client.call('homeLift', undefined);
    expect((await client.call('getMotion', undefined)).lift).toBe('ready');
    await new Promise((r) => setTimeout(r, 100));
    expect(motion.length).toBeGreaterThan(0);
    expect(motion.at(-1)!.lift).toBe('ready');
    expect(
      await code(client.call('simM1LiteFault', { role: 'follower', fault: 'nope' as never })),
    ).toBe('runtime.invalid_argument');
  }, 60_000);
});
