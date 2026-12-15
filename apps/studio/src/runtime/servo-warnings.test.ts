// SPDX-License-Identifier: Apache-2.0
// Phần ui của WP-210: băng cảnh báo servo theo luật PLAN 3.9 mục 1c (hai ngăn, điều kiện xoá từng ngăn).
import type { ServoWarning } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import type { ControlClient } from './control-client.ts';
import { RpcError } from './rpc-error.ts';
import {
  applyServo,
  applySession,
  beforeStart,
  NO_SERVO_WARNINGS,
  type ServoWarnings,
} from './servo-warnings.ts';
import type { ControlEvents } from './session.ts';
import { Studio } from './studio.ts';

const loop = (
  motor: string,
  active: boolean,
  code: ServoWarning['code'] = 'bus.overheat',
): ServoWarning => ({
  role: 'follower',
  t: 1,
  motor,
  code,
  active,
});
const entry = (
  motor: string,
  temperatureC: number,
  role: ServoWarning['role'] = 'follower',
): ServoWarning => ({
  role,
  t: 1,
  motor,
  code: 'bus.overheat',
  active: true,
  temperatureC,
});

describe('servo-warnings (PLAN 3.9 mục 1c)', () => {
  it('có temperatureC vào ngăn bản chụp, không có vào ngăn trong vòng; cùng khoá thì thay', () => {
    let s: ServoWarnings = NO_SERVO_WARNINGS;
    s = applyServo(s, entry('elbow_flex', 62));
    s = applyServo(s, entry('elbow_flex', 64));
    s = applyServo(s, loop('elbow_flex', true));
    s = applyServo(s, loop('elbow_flex', true, 'bus.low_voltage'));
    expect(s.entry).toHaveLength(1);
    expect(s.entry[0]?.temperatureC).toBe(64);
    expect(s.loop.map((w) => w.code)).toEqual(['bus.overheat', 'bus.low_voltage']);
  });

  it('ngăn trong vòng xoá theo active:false, ngăn bản chụp không bị đụng', () => {
    let s = applyServo(
      applyServo(NO_SERVO_WARNINGS, entry('wrist_flex', 61)),
      loop('elbow_flex', true),
    );
    s = applyServo(s, loop('elbow_flex', false));
    expect(s.loop).toEqual([]);
    expect(s.entry).toHaveLength(1);
  });

  it('rời vòng (fault, estopping, estopped, idle) thì xoá hết ngăn trong vòng', () => {
    for (const next of ['fault', 'estopping', 'estopped', 'idle'] as const) {
      const s = applySession(
        applyServo(NO_SERVO_WARNINGS, loop('elbow_flex', true)),
        'teleop',
        next,
      );
      expect(s.loop, next).toEqual([]);
    }
    const kept = applySession(applyServo(NO_SERVO_WARNINGS, loop('a', true)), 'teleop', 'record');
    expect(kept.loop).toHaveLength(1);
  });

  it('bản chụp xoá khi phiên về idle từ trạng thái khác, và trước lần startTeleop sau', () => {
    const s = applyServo(NO_SERVO_WARNINGS, entry('elbow_flex', 80));
    // Bị từ chối lúc vào phiên: phiên vẫn idle, bản chụp giữ.
    expect(applySession(s, 'idle', 'idle').entry).toHaveLength(1);
    expect(applySession(s, 'teleop', 'idle').entry).toEqual([]);
    expect(applySession(s, 'teleop', 'fault').entry).toHaveLength(1);
    expect(beforeStart(s).entry).toEqual([]);
  });
});

describe('Platform: runtime.servo', () => {
  function harness() {
    const handlers = new Map<string, (p: unknown) => void>();
    let reject = false;
    const client = {
      ready: Promise.resolve({ contractsVersion: 2 }),
      on: (event: string, h: (p: unknown) => void) => {
        handlers.set(event, h);
        return () => handlers.delete(event);
      },
      call: (method: string) => {
        if (method === 'getState') return Promise.resolve('idle');
        if (method === 'startTeleop' && reject) {
          handlers.get('runtime.servo')?.(entry('elbow_flex', 80));
          return Promise.reject(
            new RpcError('bus.overheat', 'quá nhiệt', false, {
              role: 'follower',
              motor: 'elbow_flex',
              temperatureC: 80,
            }),
          );
        }
        return Promise.resolve(undefined);
      },
      dispose: () => undefined,
    } as unknown as ControlClient;
    const s = new Studio(() => ({ client, dispose: () => undefined }));
    s.start();
    const emit = <K extends keyof ControlEvents>(event: K, payload: ControlEvents[K]) =>
      handlers.get(event)?.(payload);
    return { s, emit, setReject: (v: boolean) => (reject = v) };
  }

  it('từ chối lúc vào phiên: lỗi bus.overheat là thông báo chính, bản chụp giữ tới lần thử sau', async () => {
    const h = harness();
    h.setReject(true);
    await expect(h.s.call('startTeleop', { map: {}, fps: 30 } as never)).rejects.toMatchObject({
      code: 'bus.overheat',
    });
    expect(h.s.getSnapshot().error?.code).toBe('bus.overheat');
    expect(h.s.getSnapshot().servo.entry).toHaveLength(1);
    h.setReject(false);
    await h.s.call('startTeleop', { map: {}, fps: 30 } as never);
    expect(h.s.getSnapshot().servo.entry).toEqual([]);
  });

  it('trong vòng: hiện khi active, mất khi phiên vào fault', () => {
    const h = harness();
    h.emit('runtime.state', { state: 'teleop' });
    h.emit('runtime.servo', loop('elbow_flex', true));
    expect(h.s.getSnapshot().servo.loop).toHaveLength(1);
    h.emit('runtime.state', {
      state: 'fault',
      error: {
        code: 'bus.overheat',
        message: 'x',
        detail: { role: 'follower', motor: 'elbow_flex' },
      },
    });
    expect(h.s.getSnapshot().servo.loop).toEqual([]);
  });
});
