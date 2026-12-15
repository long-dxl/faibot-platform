// SPDX-License-Identifier: Apache-2.0
// Cảnh báo ngắt nguồn mang sang runtime mới: một hướng dẫn duy nhất (nối lại tay, Dừng khẩn), không nút Đặt lại.
import type { ContractError } from '@faibotic/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  CARRIED_OVER_TEXT,
  EstopIncompleteBanner,
  UNPLUGGED_HINT,
  UNPLUGGED_LABEL,
  UnplugConfirmDialog,
  UnplugPowerBanner,
  isCarriedOver,
} from './SafetyAlerts.tsx';

const INCOMPLETE: ContractError = {
  code: 'runtime.estop_incomplete',
  message: '',
  detail: { roles: 'follower', action: 'unplug_power', disconnected: 'follower' },
};
const WATCHDOG: ContractError = {
  code: 'runtime.watchdog',
  message: '',
  detail: { role: 'follower', action: 'unplug_power' },
};

const noop = () => undefined;

describe('isCarriedOver', () => {
  const base = {
    worker: 'ready',
    session: 'idle',
    estopIncomplete: INCOMPLETE,
    unplugPower: null,
  } as const;
  it('worker ready + idle hoặc estopped + còn cờ', () => {
    expect(isCarriedOver(base)).toBe(true);
    expect(isCarriedOver({ ...base, session: 'estopped' })).toBe(true);
    expect(isCarriedOver({ ...base, estopIncomplete: null, unplugPower: WATCHDOG })).toBe(true);
  });
  it('không: worker chưa sẵn sàng, phiên khác idle, hết cờ', () => {
    expect(isCarriedOver({ ...base, worker: 'loading' })).toBe(false);
    expect(isCarriedOver({ ...base, worker: 'failed' })).toBe(false);
    for (const session of ['fault', 'estopping', 'teleop', 'calibrate'] as const) {
      expect(isCarriedOver({ ...base, session })).toBe(false);
    }
    expect(isCarriedOver({ ...base, estopIncomplete: null })).toBe(false);
  });
});

describe('băng báo ngắt nguồn mang sang', () => {
  it('estop_incomplete mang sang: một câu Dừng khẩn trong role=alert, không Đặt lại', () => {
    const html = renderToStaticMarkup(
      <EstopIncompleteBanner incomplete={INCOMPLETE} carried resetFailed onReset={noop} />,
    );
    expect(html).toContain(CARRIED_OVER_TEXT);
    expect(html.split(CARRIED_OVER_TEXT)).toHaveLength(2);
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('Đặt lại');
    expect(html).not.toContain('<button');
    expect(html).toContain('Tay follower');
  });

  it('estop_incomplete trong phiên (không mang sang): không có câu mang sang, có nút Đặt lại', () => {
    const html = renderToStaticMarkup(
      <EstopIncompleteBanner
        incomplete={INCOMPLETE}
        carried={false}
        resetFailed={false}
        onReset={noop}
      />,
    );
    expect(html).not.toContain(CARRIED_OVER_TEXT);
    expect(html).toContain('>Đặt lại</button>');
    expect(html).toContain('cắm lại tay đó rồi bấm Đặt lại');
  });

  it('unplug_power mang sang và không mang sang', () => {
    const carried = renderToStaticMarkup(
      <UnplugPowerBanner unplug={WATCHDOG} carried resetFailed={false} onReset={noop} />,
    );
    expect(carried).toContain(CARRIED_OVER_TEXT);
    expect(carried).not.toContain('<button');
    const live = renderToStaticMarkup(
      <UnplugPowerBanner unplug={WATCHDOG} carried={false} resetFailed={false} onReset={noop} />,
    );
    expect(live).not.toContain(CARRIED_OVER_TEXT);
    expect(live).toContain('Đã ngắt nguồn, đặt lại');
  });

  it('câu hướng dẫn: nối lại tay, Dừng khẩn, không nói Đặt lại', () => {
    expect(CARRIED_OVER_TEXT).toContain('Kết nối lại các tay');
    expect(CARRIED_OVER_TEXT).toContain('Dừng khẩn');
    expect(CARRIED_OVER_TEXT).not.toContain('Đặt lại');
  });
});

describe('nút "Tôi đã rút nguồn"', () => {
  it('mang sang, được tự xác nhận: một nút "Tôi đã rút nguồn" kèm câu giải thích, không Đặt lại', () => {
    for (const html of [
      renderToStaticMarkup(
        <EstopIncompleteBanner
          incomplete={INCOMPLETE}
          carried
          resetFailed={false}
          onReset={noop}
          onUnplugged={noop}
        />,
      ),
      renderToStaticMarkup(
        <UnplugPowerBanner
          unplug={WATCHDOG}
          carried
          resetFailed={false}
          onReset={noop}
          onUnplugged={noop}
        />,
      ),
    ]) {
      expect(html.match(/<button/g)).toHaveLength(1);
      expect(html).toContain(`>${UNPLUGGED_LABEL}</button>`);
      expect(html).toContain(UNPLUGGED_HINT.replaceAll('"', '&quot;'));
      expect(html).toContain(CARRIED_OVER_TEXT);
      expect(html).not.toContain('Đặt lại');
    }
  });

  it('không mang sang: không có nút dù có onUnplugged (dùng Đặt lại như cũ)', () => {
    const html = renderToStaticMarkup(
      <UnplugPowerBanner
        unplug={WATCHDOG}
        carried={false}
        resetFailed={false}
        onReset={noop}
        onUnplugged={noop}
      />,
    );
    expect(html).not.toContain(UNPLUGGED_LABEL);
    expect(html).toContain('Đã ngắt nguồn, đặt lại');
  });

  it('hộp xác nhận: alertdialog có tên và mô tả, nêu tay, nói rõ torque có thể còn bật', () => {
    const html = renderToStaticMarkup(
      <UnplugConfirmDialog roles={['leader', 'follower']} onConfirm={noop} onCancel={noop} />,
    );
    expect(html).toContain('role="alertdialog"');
    expect(html).toMatch(/aria-labelledby="[^"]+-t"/);
    expect(html).toMatch(/aria-describedby="[^"]+-d"/);
    expect(html).toContain('<strong>Tay leader, Tay follower</strong>');
    expect(html).toContain('Chỉ bấm xác nhận khi bạn đã rút điện nguồn servo');
    expect(html).toContain('torque có thể vẫn bật');
    expect(html).toContain('Đã rút điện, xoá cảnh báo');
    expect(html).toContain('>Huỷ</button>');
  });
});
