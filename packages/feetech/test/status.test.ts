// SPDX-License-Identifier: Apache-2.0
// Mã lỗi bus.register_read_only (chặn phía host) và bus.servo_status (bit lỗi trong gói trạng thái).
import { describe, expect, it } from 'vitest';
import tables from '../../../tools/compat/bus/fixtures/sts3215-tables.json';
import vbusStatus from '../../../tools/compat/bus/fixtures/vbus-status.json';
import { STS3215_CONTROL_TABLE } from '@faibotic/contracts';
import { assertWritable, statusErrorCode } from '../src/index.ts';

describe('feetech.status', () => {
  it('bus.register_read_only: ghi thanh ghi chỉ-đọc bị chặn trước khi gửi', () => {
    const ro = Object.entries(STS3215_CONTROL_TABLE)
      .filter(([, s]) => s.readOnly)
      .map(([n]) => n);
    expect(ro).toEqual(tables.read_only);
    expect(() => assertWritable('Present_Position', 1)).toThrow(
      expect.objectContaining({ code: 'bus.register_read_only' }),
    );
    expect(() => assertWritable('Goal_Position', 1)).not.toThrow();
  });

  it('bus.servo_status: bit lỗi trong gói trạng thái của VirtualStsBus ra đúng mã', () => {
    expect(statusErrorCode(0)).toBeNull();
    // gói do VirtualStsBus sinh (packages/sim/test/vbus/status.test.ts sinh lại và so từng byte với fixture)
    for (const c of vbusStatus.cases) {
      expect(statusErrorCode(c.packet[4]!), c.name).toBe(c.code);
    }
    expect(statusErrorCode(tables.error_bits.ANGLE)).toBe('bus.servo_status');
    expect(statusErrorCode(tables.error_bits.OVERELE)).toBe('bus.servo_status');
  });
});
