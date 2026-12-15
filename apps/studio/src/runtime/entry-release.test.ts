// SPDX-License-Identifier: Apache-2.0
// README runtime "Vào phiên lỗi thì nhả torque": Platform chỉ báo "tay đã nhả lực" khi lượt vào phiên đã chạm thiết bị.
import type { ErrorCode } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { ENTRY_CHECK_PHASE, rejectedBeforeDevice } from './studio.ts';

describe('rejectedBeforeDevice', () => {
  it('từ chối trước khi chạm thiết bị: không báo nhả lực', () => {
    for (const code of [
      'runtime.invalid_state',
      'runtime.invalid_argument',
      'runtime.invalid_joint_map',
      'runtime.busy',
      'hal.not_calibrated',
      'policy.not_loaded',
      'runtime.estop',
    ] as const satisfies readonly ErrorCode[]) {
      expect(rejectedBeforeDevice({ code }), code).toBe(true);
    }
    // Kiểm nhiệt trước configure (có temperatureC).
    expect(
      rejectedBeforeDevice({ code: 'bus.overheat', detail: { temperatureC: 80, motor: 'x' } }),
    ).toBe(true);
    // Lỗi đọc nhiệt trước configure (runtime gắn phase entry_check), mã gì cũng vậy.
    for (const code of ['bus.timeout', 'bus.disconnected', 'runtime.internal'] as const) {
      expect(rejectedBeforeDevice({ code, detail: { phase: ENTRY_CHECK_PHASE } }), code).toBe(true);
    }
  });

  it('phase khác (configure, start) không tính là trước thiết bị', () => {
    for (const phase of ['configure', 'start']) {
      expect(rejectedBeforeDevice({ code: 'bus.timeout', detail: { phase } }), phase).toBe(false);
    }
  });

  it('lỗi ở configure hoặc lần đọc điểm tựa: có thể đã nhả lực', () => {
    for (const code of [
      'bus.timeout',
      'bus.disconnected',
      'bus.low_voltage',
      'hal.pair_mismatch',
      'hal.out_of_soft_limits',
      'hal.torque_enable_failed',
    ] as const satisfies readonly ErrorCode[]) {
      expect(rejectedBeforeDevice({ code }), code).toBe(false);
    }
  });
});
