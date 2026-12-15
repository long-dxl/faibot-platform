// SPDX-License-Identifier: Apache-2.0
// T0.5 (phần ui): lớp giả cài đủ CameraSource thì biên dịch được; thiếu phương thức thì tsc báo lỗi.
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { ErrorCodeOf } from '../infra/errors.ts';
import {
  CAMERA_ERROR_CODES,
  type CameraConfig,
  type CameraErrorCode,
  type CameraErrorCodesAreValid,
  type CameraSource,
  type CameraState,
  type CameraStats,
  type CameraTakeReply,
  type CameraTakeRequest,
  type CapturedFrame,
  type FrameEnvelope,
} from './camera.ts';

class FakeSource implements CameraSource {
  readonly kind = 'fake' as const;
  readonly config: CameraConfig = { name: 'up', width: 640, height: 480, fps: 30 };
  private s: CameraState = 'closed';
  state(): CameraState {
    return this.s;
  }
  open(): Promise<void> {
    this.s = 'streaming';
    return Promise.resolve();
  }
  read(): Promise<CapturedFrame | null> {
    return Promise.resolve(null);
  }
  stats(): CameraStats {
    return { framesRead: 0, framesDropped: 0, measuredFps: 0 };
  }
  close(): Promise<void> {
    this.s = 'closed';
    return Promise.resolve();
  }
}

// @ts-expect-error thiếu close()
class MissingClose implements CameraSource {
  readonly kind = 'usb' as const;
  readonly config: CameraConfig = { name: 'side', width: 640, height: 480, fps: 30 };
  state(): CameraState {
    return 'closed';
  }
  open(): Promise<void> {
    return Promise.resolve();
  }
  read(): Promise<CapturedFrame | null> {
    return Promise.resolve(null);
  }
  stats(): CameraStats {
    return { framesRead: 0, framesDropped: 0, measuredFps: 0 };
  }
}

describe('C8 camera', () => {
  it('lớp giả cài đủ CameraSource', async () => {
    const cam = new FakeSource();
    await cam.open();
    expect(cam.state()).toBe('streaming');
    expect(await cam.read()).toBeNull();
    await cam.close();
    expect(cam.state()).toBe('closed');
    expect(MissingClose).toBeTypeOf('function');
  });

  it('FrameEnvelope có đúng bốn trường đã chốt', () => {
    expectTypeOf<keyof FrameEnvelope>().toEqualTypeOf<'frame' | 'camera' | 'tick' | 'tCaptureMs'>();
    expectTypeOf<FrameEnvelope['frame']>().toEqualTypeOf<VideoFrame>();
  });

  it('mã lỗi camera đúng dạng camera.<tên> và không trùng', () => {
    expectTypeOf<CameraErrorCodesAreValid>().toEqualTypeOf<true>();
    expectTypeOf<CameraErrorCode>().toExtend<ErrorCodeOf<'camera'>>();
    expect(new Set(CAMERA_ERROR_CODES).size).toBe(CAMERA_ERROR_CODES.length);
    for (const code of CAMERA_ERROR_CODES) expect(code).toMatch(/^camera\.[a-z_]+$/);
  });

  it('take/taken đúng hình dạng đã chốt (PLAN 3.7)', () => {
    expectTypeOf<keyof CameraTakeRequest>().toEqualTypeOf<'type' | 'tick' | 't' | 'cameras'>();
    expectTypeOf<CameraTakeRequest['type']>().toEqualTypeOf<'take'>();
    expectTypeOf<keyof CameraTakeReply>().toEqualTypeOf<'type' | 'tick' | 'frames'>();
    expectTypeOf<CameraTakeReply['frames'][string]>().toEqualTypeOf<FrameEnvelope | null>();
    const req: CameraTakeRequest = { type: 'take', tick: 3, t: 100, cameras: ['up'] };
    const rep: CameraTakeReply = { type: 'taken', tick: req.tick, frames: { up: null } };
    expect(rep.frames.up).toBeNull();
  });
});
