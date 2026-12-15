// SPDX-License-Identifier: Apache-2.0
// TM.12.parity (PLAN 3.15 mục E): bản giả M1 của Studio (`fake-m1.ts`) không lệch bản thật. Dựng đúng
// `control.worker.ts` của bản build thường trong Node (runtime thật `@faibotic/runtime/worker`, plugin `faibot_m1`,
// VirtualM1 trên bus ảo), gọi qua RPC như Platform: `describeArm` phải trùng bảng khớp, servo ghép đôi, giới hạn mềm,
// khớp khoá, servo phụ và capabilities của bản giả; các bước calibrate trùng id, loại và khoá chữ có câu tiếng Việt.
import type { ArmDescription, CalibrationStep, JointSpec } from '@faibotic/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STEP_TEXTS } from '../i18n/ui.vi.ts';
import {
  M1_AUX,
  M1_CAPABILITIES,
  M1_FAKE_SERVOS,
  M1_JOINT_SPECS,
  M1_STEPS,
  M1_TYPE,
} from './fake-m1.ts';
import { createRpcClient, type ReadyRpcClient } from './rpc-client.ts';
import type { ControlEvents, ControlMethods } from './session.ts';

let client: ReadyRpcClient<ControlMethods, ControlEvents>;
let channel: MessageChannel;

beforeAll(async () => {
  // control.worker.ts phục vụ RPC trên `self`: trong Node, `self` là một đầu của MessageChannel.
  channel = new MessageChannel();
  (globalThis as { self?: unknown }).self = channel.port1;
  await import('./control.worker.ts');
  client = createRpcClient<ControlMethods, ControlEvents>(channel.port2, {
    timeoutMs: 10_000,
  });
  await client.ready;
  await client.call('connect', {
    role: 'follower',
    type: M1_TYPE,
    buses: { left: { kind: 'fake' }, right: { kind: 'fake' }, base: { kind: 'fake' } },
  });
}, 30_000);

afterAll(() => {
  client.dispose();
  channel.port1.close();
  channel.port2.close();
  delete (globalThis as { self?: unknown }).self;
});

describe('TM.12.parity: mô tả M1 giả trùng describeArm thật', () => {
  let real: ArmDescription;
  beforeAll(async () => {
    const d = await client.call('describeArm', 'follower');
    if (d === null) throw new Error('runtime thật không mô tả tay M1');
    real = d;
  });

  it('loại tay và capabilities', () => {
    expect(real.type).toBe(M1_TYPE);
    expect(real.capabilities).toEqual(M1_CAPABILITIES);
  });

  it('13 khớp: tên, ID, model, kiểu chuẩn hoá, giới hạn mềm, khoá, servo ghép đôi', () => {
    expect(real.joints.map((j) => j.name)).toEqual(M1_JOINT_SPECS.map((j) => j.name));
    for (const [i, fake] of M1_JOINT_SPECS.entries()) {
      const r = real.joints[i]!;
      expect({ joint: r.name, motorId: r.motorId, model: r.model, norm: r.norm }).toEqual({
        joint: fake.name,
        motorId: fake.motorId,
        model: fake.model,
        norm: fake.norm,
      });
      // Plugin quy đổi rad → độ: sai số dấu phẩy động, so tới 1e-9.
      expect(r.limits!.min, `${fake.name}: min`).toBeCloseTo(fake.limits!.min, 9);
      expect(r.limits!.max, `${fake.name}: max`).toBeCloseTo(fake.limits!.max, 9);
      expect(r.locked === true, `${fake.name}: khoá`).toBe(fake.locked === true);
      expect(r.servos, `${fake.name}: servo`).toEqual(fake.servos);
    }
    // Trùng toàn bộ trừ giới hạn đã so ở trên (không có trường nào chỉ một bên có).
    const noLimits = (js: readonly JointSpec[]) => js.map(({ limits: _l, ...rest }) => rest);
    expect(noLimits(real.joints)).toEqual(noLimits(M1_JOINT_SPECS));
  });

  it('servo phụ (3 bánh xe) và đủ 20 ID', () => {
    expect(real.auxServos).toEqual(M1_AUX);
    const ids = [
      ...real.joints.flatMap((j) => (j.servos ?? [j]).map((s) => s.motorId)),
      ...(real.auxServos ?? []).map((s) => s.motorId),
    ].sort((a, b) => a - b);
    expect(ids).toEqual(M1_FAKE_SERVOS.map((s) => s.id));
  });

  it('các bước calibrate trùng id, loại, khoá chữ; mỗi khoá có câu tiếng Việt', async () => {
    const steps: readonly CalibrationStep[] = await client.call('listCalibrationSteps', 'follower');
    expect(steps).toEqual(M1_STEPS);
    for (const s of steps) expect(STEP_TEXTS[s.messageKey], s.messageKey).toBeDefined();
  });
});
