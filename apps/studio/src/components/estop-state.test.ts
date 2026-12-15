// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { estopView, type EstopInput } from './estop-state.ts';

const base: EstopInput = { worker: 'ready', session: 'idle', incomplete: null, unplug: null };
const err = { code: 'runtime.estop_incomplete', message: '' };

describe('estopView (panel phòng mô phỏng)', () => {
  it('rảnh, không cảnh báo: sẵn sàng', () => {
    expect(estopView(base)).toEqual({ label: 'sẵn sàng', tone: 'ok' });
  });

  it('fault: lỗi, không bao giờ sẵn sàng', () => {
    expect(estopView({ ...base, session: 'fault' })).toEqual({ label: 'lỗi', tone: 'bad' });
  });

  it('fault kèm estop_incomplete: chưa tắt được lực giữ', () => {
    expect(estopView({ ...base, session: 'fault', incomplete: err }).label).toBe(
      'chưa tắt được lực giữ',
    );
  });

  it('estop_incomplete mang sang khi phiên đã về rảnh: chưa tắt được lực giữ', () => {
    expect(estopView({ ...base, incomplete: err })).toEqual({
      label: 'chưa tắt được lực giữ',
      tone: 'bad',
    });
  });

  it('cảnh báo ngắt nguồn mang sang ở estopped: chưa tắt được lực giữ, không phải đã dừng', () => {
    expect(estopView({ ...base, session: 'estopped', unplug: err }).label).toBe(
      'chưa tắt được lực giữ',
    );
  });

  it('estopped đã xác nhận: đã dừng', () => {
    expect(estopView({ ...base, session: 'estopped' })).toEqual({
      label: 'đã dừng',
      tone: 'stopped',
    });
  });

  it('đang dừng và worker lỗi', () => {
    expect(estopView({ ...base, session: 'estopping' }).label).toBe('đang dừng');
    expect(estopView({ ...base, worker: 'failed' }).tone).toBe('bad');
  });

  it('không trạng thái phiên nào ngoài rảnh/đang chạy cho ra sẵn sàng', () => {
    for (const session of ['fault', 'estopping', 'estopped'] as const) {
      expect(estopView({ ...base, session }).label).not.toBe('sẵn sàng');
    }
  });
});
