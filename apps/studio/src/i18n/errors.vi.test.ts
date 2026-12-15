// SPDX-License-Identifier: Apache-2.0
// TUI.3: mọi mã lỗi driver (bus.*, hal.*, runtime.*) có thông điệp tiếng Việt kèm cách xử lý;
// cùng kiểm camera.* và mã của Platform. Danh sách mã lấy thẳng từ contracts.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as contracts from '@faibotic/contracts';
import { ERROR_DOMAINS } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import {
  BUS_ERROR_CODES,
  CAMERA_ERROR_CODES,
  HAL_ERROR_CODES,
  RUNTIME_ERROR_CODES,
  STUDIO_ERROR_CODES,
} from './codes.ts';
import { ERROR_TEXTS, errorText, errorTextOf } from './errors.vi.ts';

// Có ít nhất một chữ cái mang dấu tiếng Việt: câu không phải chép nguyên tiếng Anh.
const VIETNAMESE = /[àáảãạăắằẳẵặâấầẩẫậđèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵ]/i;

describe('errors.vi (TUI.3)', () => {
  const all = [
    ...BUS_ERROR_CODES,
    ...HAL_ERROR_CODES,
    ...RUNTIME_ERROR_CODES,
    ...CAMERA_ERROR_CODES,
    ...STUDIO_ERROR_CODES,
  ];

  it.each(all)('%s có tiêu đề và gợi ý tiếng Việt', (code) => {
    const t = ERROR_TEXTS[code];
    expect(t, code).toBeDefined();
    expect(t?.title).toMatch(VIETNAMESE);
    expect(t?.hint).toMatch(VIETNAMESE);
    expect(t?.title.length).toBeLessThanOrEqual(60);
    expect(t?.hint).toMatch(/\.$/);
  });

  // Quét mọi danh sách `*_ERROR_CODES` của contracts: cả điểm vào của gói lẫn từng file nguồn
  // (dataset, hub, policy đã khai báo trong src/data/ nhưng chưa xuất ở index.ts). Lane khác thêm mã
  // hay thêm cả một miền mới mà Platform chưa có câu tiếng Việt thì test này đỏ.
  const collect = (mod: Record<string, unknown>): string[] =>
    Object.entries(mod)
      .filter(([k, v]) => k.endsWith('_ERROR_CODES') && Array.isArray(v))
      .flatMap(([, v]) => v as readonly string[]);

  const srcDir = fileURLToPath(new URL('../../../../packages/contracts/src/', import.meta.url));
  const sourceFiles = readdirSync(srcDir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'index.ts')
    .sort();

  const fromContracts = async (): Promise<string[]> => {
    const codes = new Set(collect(contracts));
    for (const f of sourceFiles) {
      const mod = (await import(/* @vite-ignore */ `${srcDir}${f}`)) as Record<string, unknown>;
      for (const c of collect(mod)) codes.add(c);
    }
    return [...codes].sort();
  };

  it('quét đủ mọi miền lỗi của C7 (bus, hal, runtime, camera, dataset, hub, train, policy)', async () => {
    const codes = await fromContracts();
    const domains = new Set(codes.map((c) => c.split('.')[0]));
    for (const d of ERROR_DOMAINS) {
      expect(domains, d).toContain(d);
    }
    expect(codes.length).toBeGreaterThanOrEqual(
      BUS_ERROR_CODES.length +
        HAL_ERROR_CODES.length +
        RUNTIME_ERROR_CODES.length +
        CAMERA_ERROR_CODES.length,
    );
  });

  it('mọi mã lỗi contracts xuất ra đều có tiêu đề và gợi ý tiếng Việt', async () => {
    const missing: string[] = [];
    for (const code of await fromContracts()) {
      const t = ERROR_TEXTS[code as contracts.ErrorCode];
      if (!t || !VIETNAMESE.test(t.title) || !VIETNAMESE.test(t.hint) || !t.hint.endsWith('.')) {
        missing.push(code);
      }
    }
    expect(missing, `thiếu hoặc sai câu tiếng Việt: ${missing.join(', ')}`).toEqual([]);
  });

  // Mã viết thẳng trong mã nguồn (`code: 'miền.tên'`) của Platform và các gói Platform gọi: mã nào Platform có thể
  // hiện mà chưa nằm trong danh sách của contracts thì vẫn phải có câu tiếng Việt.
  it('mọi mã viết thẳng trong mã nguồn Platform và các gói đều có câu tiếng Việt', () => {
    const root = fileURLToPath(new URL('../../../../', import.meta.url));
    const dirs = [
      'apps/studio/src',
      ...readdirSync(`${root}packages`).map((p) => `packages/${p}/src`),
    ];
    const literal = /code: '([a-z]+\.[a-z_]+)'/g;
    const found = new Set<string>();
    for (const d of dirs) {
      let files: string[];
      try {
        files = readdirSync(`${root}${d}`, { recursive: true, encoding: 'utf8' });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!/\.tsx?$/.test(f) || /\.test\.tsx?$/.test(f)) continue;
        for (const m of readFileSync(`${root}${d}/${f}`, 'utf8').matchAll(literal)) {
          if ((ERROR_DOMAINS as readonly string[]).includes(m[1]!.split('.')[0]!)) found.add(m[1]!);
        }
      }
    }
    expect(found.size).toBeGreaterThan(20);
    const missing = [...found].filter(
      (c) => !VIETNAMESE.test(ERROR_TEXTS[c as contracts.ErrorCode]?.hint ?? ''),
    );
    expect(missing, `thiếu câu tiếng Việt: ${missing.join(', ')}`).toEqual([]);
  });

  it('các mã QC2 báo thiếu đã có câu', () => {
    for (const code of [
      'hal.not_calibrated',
      'bus.value_out_of_range',
      'bus.invalid_argument',
      'runtime.invalid_argument',
      'runtime.invalid_joint_map',
      'runtime.internal',
    ]) {
      expect(ERROR_TEXTS[code as contracts.ErrorCode]?.hint, code).toMatch(VIETNAMESE);
    }
  });

  it('mã dừng khẩn của contracts bản 2 (PLAN 3.5, 3.6) đã có câu', () => {
    expect(errorText('runtime.estop_incomplete').title).toBe(
      'Chưa xác nhận tắt được lực giữ. Ngắt nguồn servo ngay.',
    );
    expect(errorText('runtime.estop_incomplete').severity).toBe('error');
    expect(errorText('runtime.estop_incomplete').hint).toMatch(/Rút nguồn/);
    expect(errorText('bus.halted').hint).toMatch(/Đặt lại/);
    expect(errorText('hal.torque_on').hint).toMatch(/tắt torque/);
  });

  it('runtime.invalid_argument về fps và watchdog có câu riêng', () => {
    const t = errorTextOf({
      code: 'runtime.invalid_argument',
      detail: { watchdogMs: 100, fps: 30 },
    });
    expect(t.title).toMatch(/watchdog/);
    expect(t.hint).toMatch(VIETNAMESE);
    expect(errorTextOf({ code: 'runtime.invalid_argument' })).toBe(
      errorText('runtime.invalid_argument'),
    );
  });

  it('nạp policy quá hạn có câu riêng, nêu số giây đã chờ; suy luận quá hạn và RPC khác giữ câu chung', () => {
    const slow = errorTextOf({
      code: 'policy.timeout',
      detail: { cmd: 'open', timeoutMs: 120_000 },
    });
    expect(slow.title).toBe('Nạp policy quá lâu');
    expect(slow.hint).toMatch(/120 giây/);
    expect(slow.hint).toMatch(VIETNAMESE);
    const hung = errorTextOf({
      code: 'runtime.rpc_timeout',
      detail: { method: 'loadPolicy', timeoutMs: 130_000 },
    });
    expect(hung.title).toMatch(/nạp policy/);
    expect(hung.hint).toMatch(/130 giây/);
    expect(errorTextOf({ code: 'policy.timeout', detail: { cmd: 'infer', timeoutMs: 1000 } })).toBe(
      errorText('policy.timeout'),
    );
    expect(
      errorTextOf({ code: 'runtime.rpc_timeout', detail: { method: 'estop', timeoutMs: 5000 } }),
    ).toBe(errorText('runtime.rpc_timeout'));
  });

  it('T5.5c policy chậm hơn ngưỡng chu kỳ cụm: câu riêng nêu EP, số đo và ngưỡng; lý do khác giữ câu chung', () => {
    const t = errorTextOf({
      code: 'policy.webgpu_unavailable',
      detail: { reason: 'too_slow', p95Ms: 1234.4, thresholdMs: 800, runs: 20, ep: 'wasm' },
    });
    expect(t.title).toBe('Máy chạy policy quá chậm');
    expect(t.hint).toContain('CPU (wasm) mất 1234 ms, cần không quá 800 ms');
    expect(t.hint).toMatch(/policy-bridge/);
    expect(t.hint).toMatch(VIETNAMESE);
    expect(
      errorTextOf({ code: 'policy.webgpu_unavailable', detail: { reason: 'too_slow' } }).hint,
    ).toMatch(/chậm hơn ngưỡng/);
    expect(
      errorTextOf({
        code: 'policy.webgpu_unavailable',
        detail: { reason: 'session_failed', ep: 'wasm' },
      }),
    ).toBe(errorText('policy.webgpu_unavailable'));
  });

  it('WP-308b: lý do bỏ episode có câu riêng theo detail', () => {
    const titles = new Set<string>();
    for (const kind of ['gap', 'camera_stale', 'join', 'no_reading']) {
      const t = errorTextOf({ code: 'dataset.realtime', detail: { kind } });
      expect(t.hint).toMatch(VIETNAMESE);
      expect(t.hint).toMatch(/episode/);
      titles.add(t.title);
    }
    expect(titles.size).toBe(4);
    expect(errorTextOf({ code: 'dataset.realtime' })).toBe(errorText('dataset.realtime'));
    const fps = errorTextOf({
      code: 'runtime.invalid_argument',
      detail: { field: 'recordFps', fps: 15, teleopFps: 30 },
    });
    expect(fps.title).toMatch(/teleop/);
    expect(
      errorTextOf({
        code: 'runtime.invalid_argument',
        detail: { datasetFps: 15, sessionFps: 30 },
      }),
    ).toBe(fps);
    for (const code of [
      'runtime.throttled',
      'dataset.encode_failed',
      'dataset.codec_unsupported',
      'dataset.quota',
      'runtime.recorder_unavailable',
      'camera.disconnected',
    ]) {
      expect(ERROR_TEXTS[code as contracts.ErrorCode]?.hint, code).toMatch(VIETNAMESE);
    }
  });

  it('detail.action = unplug_power: mọi mã ra câu đòi rút nguồn servo', () => {
    for (const code of ['runtime.watchdog', 'bus.timeout', 'bus.disconnected', 'hal.torque_on']) {
      const t = errorTextOf({
        code: code as contracts.ErrorCode,
        detail: { action: 'unplug_power' },
      });
      expect(t.title, code).toMatch(/Ngắt nguồn servo/);
      expect(t.hint, code).toMatch(/Rút nguồn điện/);
    }
    // estop_incomplete giữ câu riêng (cũng đòi ngắt nguồn).
    expect(
      errorTextOf({ code: 'runtime.estop_incomplete', detail: { action: 'unplug_power' } }),
    ).toBe(errorText('runtime.estop_incomplete'));
  });

  it('mọi mã thuộc một miền lỗi đã khai báo ở C7', () => {
    for (const code of Object.keys(ERROR_TEXTS)) {
      const domain = code.split('.')[0];
      expect(ERROR_DOMAINS as readonly string[]).toContain(domain);
    }
  });

  it('dataset.meta_invalid thiếu thống kê (dataset của bản Platform cũ): câu riêng, không rơi vào câu chung', () => {
    const t = errorTextOf({ code: 'dataset.meta_invalid', detail: { reason: 'missing_stats' } });
    expect(t.hint).toBe(
      'Dataset này ghi bằng bản Platform cũ nên thiếu thống kê; hãy tạo dataset mới để ghi tiếp.',
    );
    expect(t.hint).not.toContain('Tên dataset, fps hoặc cấu hình camera');
    expect(t.title).toMatch(VIETNAMESE);
    expect(t.severity).toBe('error');
    expect(errorTextOf({ code: 'dataset.meta_invalid' })).toBe(errorText('dataset.meta_invalid'));
  });

  it('mã chưa có vẫn ra câu tiếng Việt kèm mã', () => {
    const t = errorText('hub.something_new');
    expect(t.title).toMatch(VIETNAMESE);
    expect(t.hint).toContain('hub.something_new');
  });

  it('ba lỗi người dùng hay gặp: mất kết nối, quá nhiệt, hết chỗ OPFS', () => {
    expect(errorText('bus.disconnected').title).toBe('Mất kết nối với tay máy');
    expect(errorText('bus.overheat').title).toBe('Servo quá nhiệt');
    expect(errorText('dataset.storage_full').severity).toBe('error');
  });

  it('TM.12.errors: runtime thật với M1: khoá ghi/chạy policy (followerType), nạp calibration khi torque bật', () => {
    const lock = errorTextOf({
      code: 'runtime.invalid_argument',
      detail: { field: 'followerType' },
    });
    expect(lock.title).toBe('Việc này chưa làm được với robot đang nối');
    expect(lock.hint).toContain('Faibot M1');
    const on = errorTextOf({
      code: 'hal.torque_on',
      detail: { role: 'follower', motors: 'left_shoulder,left_shoulder_b' },
    });
    expect(on.title).toBe('Tay follower đang giữ lực, chưa nạp lại calibration');
    expect(on.hint).toContain('không tự tắt torque');
    expect(on.hint).toContain('giữ nguyên');
    expect(errorTextOf({ code: 'hal.torque_on', detail: { role: 'leader' } }).title).toMatch(
      /^Tay leader/,
    );
    // Không có vai: câu chung của mã (ghi file LeRobot xuống servo).
    expect(errorTextOf({ code: 'hal.torque_on' })).toBe(errorText('hal.torque_on'));
  });
});

describe('ml10.lift_entry: lift mất gốc lúc vào phiên', () => {
  it('home_again và check_lift có câu riêng; không có action thì câu chung', () => {
    const base = errorTextOf({ code: 'hal.lift_not_homed' });
    const again = errorTextOf({ code: 'hal.lift_not_homed', detail: { action: 'home_again' } });
    const check = errorTextOf({ code: 'hal.lift_not_homed', detail: { action: 'check_lift' } });
    expect(again.title).toBe('Lift cần về gốc lại cho phiên này');
    expect(check.title).toBe('Không đọc được lift, đã bỏ gốc');
    expect(new Set([base.title, again.title, check.title]).size).toBe(3);
  });
});

describe('m1lite.camera_size: camera bản gọn sai kích thước lúc mở dataset', () => {
  it('câu riêng nêu camera, cỡ đang có và cỡ cần; không rơi vào câu chung "Tải lại trang"', () => {
    const t = errorTextOf({
      code: 'runtime.invalid_argument',
      detail: {
        field: 'camera',
        reason: 'm1_lite_camera_size',
        camera: 'wrist_left',
        width: 320,
        height: 240,
        wantWidth: 640,
        wantHeight: 480,
      },
    });
    expect(t.title).toBe('Camera wrist_left sai kích thước, chưa mở được dataset');
    expect(t.hint).toContain('320×240');
    expect(t.hint).toContain('640×480');
    expect(t.hint).not.toContain('Tải lại trang');
    expect(t.severity).toBe('error');
  });
});

describe('M1 bản gọn: lỗi trần ghép, state policy', () => {
  it('hal.out_of_soft_limits reason m1_lite_coupled_limit → hiện detail.hint tiếng Việt của thiết bị', () => {
    const hint =
      'Khuỷu đang gập quá mức cho phép ở góc vai hiện tại (100.0°, tối đa 87.0°). Để torque tắt, đỡ tay duỗi khuỷu xuống dưới 87.0° hoặc hạ vai, rồi bật lại.';
    const t = errorTextOf({
      code: 'hal.out_of_soft_limits',
      detail: { reason: 'm1_lite_coupled_limit', motor: 'arm_left_elbow_flex', hint },
    });
    expect(t.hint).toBe(hint);
    expect(t.title).toMatch(/trần ghép/);
    expect(t.severity).toBe('error');
    // không có hint (hay lý do khác): câu chung của mã
    expect(errorTextOf({ code: 'hal.out_of_soft_limits', detail: { motor: 'x' } })).toBe(
      errorText('hal.out_of_soft_limits'),
    );
  });

  it('policy.state_invalid có câu tiếng Việt, gợi ý về gốc lift', () => {
    expect(errorText('policy.state_invalid').hint).toMatch(/Về gốc lift/);
  });
});
