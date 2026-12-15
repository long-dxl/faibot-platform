// SPDX-License-Identifier: Apache-2.0
// Màn Kiểm tra: quét servo của một tay (`diagnose`), bật/tắt torque; robot ảo có thêm ô đặt lỗi giả.
import type { ArmRole, Diagnostic } from '@faibotic/contracts';
import { useEffect, useState, type Ref } from 'react';
import type { Screen } from '../app/routes.ts';
import { ArmPicker } from '../components/ArmPicker.tsx';
import { NeedArm } from '../components/NeedArm.tsx';
import { PageHead } from '../components/PageHead.tsx';
import { errorText } from '../i18n/errors.vi.ts';
import { M1_LITE_FAULT_LABEL, faultLabel, fmt, simFaultsFor } from '../i18n/ui.vi.ts';
import { isM1Lite } from '../runtime/m1lite.ts';
import { robotLabel } from '../runtime/robots.ts';
import {
  DEVICE_SIM_FAULTS,
  M1_LITE_SIM_FAULTS,
  SIM_FAULTS,
  type M1LiteSimFault,
  type StudioSimFault,
} from '../runtime/session.ts';
import { studio, useStudio } from '../runtime/use-studio.ts';
import { useRole } from './useRole.ts';

const LEVEL_LABEL = { ok: 'OK', warn: 'Cảnh báo', error: 'Lỗi' } as const;

function DiagRow({ d }: { readonly d: Diagnostic }) {
  const v = d.values ?? {};
  const text = d.code ? errorText(d.code) : null;
  const num = (k: string, digits = 0) => (v[k] === undefined ? '–' : fmt(v[k], digits));
  return (
    <>
      <tr data-level={d.level}>
        <th scope="row" className="mono">
          {d.motor ?? 'bus'}
        </th>
        <td className="num">{num('id')}</td>
        <td className="num">{num('voltage', 1)}</td>
        <td className="num">{num('temperature')}</td>
        <td className="num">{num('position')}</td>
        <td className="num">{num('load')}</td>
        <td>
          <span className={`level level-${d.level}`}>
            {text && d.level !== 'ok' ? text.title : LEVEL_LABEL[d.level]}
          </span>
        </td>
      </tr>
      {text && d.level !== 'ok' ? (
        <tr className="hint-row">
          <td colSpan={7}>
            <p className={`hint hint-${d.level}`}>
              {text.hint} <span className="muted">({d.code})</span>
            </p>
          </td>
        </tr>
      ) : null}
    </>
  );
}

/** Giá trị ô chọn: lỗi chung hay theo loại tay (`simFault`), lỗi riêng bản gọn (`simM1LiteFault`, tiền tố `lite:`). */
type FaultChoice = StudioSimFault | `lite:${M1LiteSimFault}`;

function SimFaultSelect({ role, type }: { readonly role: ArmRole; readonly type: string }) {
  const [fault, setFault] = useState<FaultChoice>('none');
  const lite = isM1Lite(type);
  const choose = (f: FaultChoice) => {
    setFault(f);
    const s = studio();
    if (f.startsWith('lite:')) {
      void s.tryCall('simM1LiteFault', { role, fault: f.slice(5) as M1LiteSimFault });
      return;
    }
    // Gỡ lỗi chung cũng gỡ lỗi riêng của bản gọn (một ô chọn, một lỗi đang đặt).
    if (lite && f === 'none') void s.tryCall('simM1LiteFault', { role, fault: 'none' });
    void s.tryCall('simFault', { role, fault: f as StudioSimFault });
  };
  return (
    <label className="field">
      <span>Giả lập lỗi (robot ảo)</span>
      <select value={fault} onChange={(e) => choose(e.target.value as FaultChoice)}>
        {simFaultsFor(type, [...SIM_FAULTS, ...DEVICE_SIM_FAULTS]).map((f) => (
          <option key={f} value={f}>
            {faultLabel(f, type)}
          </option>
        ))}
        {lite
          ? M1_LITE_SIM_FAULTS.filter((f) => f !== 'none').map((f) => (
              <option key={f} value={`lite:${f}`}>
                {M1_LITE_FAULT_LABEL[f]}
              </option>
            ))
          : null}
      </select>
    </label>
  );
}

export function CheckScreen({
  screen,
  headingRef,
}: {
  readonly screen: Screen;
  readonly headingRef?: Ref<HTMLHeadingElement> | undefined;
}) {
  const [role, roles, setRole] = useRole();
  const arm = useStudio((s) => (role ? s.arms[role] : undefined));
  // Runtime từ chối quét khi vòng điều khiển đang chạy (`runtime.busy`): không tự quét, khoá nút quét.
  const looping = useStudio(
    (s) => s.session === 'teleop' || s.session === 'record' || s.session === 'rollout',
  );
  const [diag, setDiag] = useState<readonly Diagnostic[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState(false);

  const scan = async (r: ArmRole) => {
    setScanning(true);
    setScanError(false);
    try {
      setDiag(await studio().call('diagnose', r));
    } catch {
      setDiag(null);
      setScanError(true);
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    setDiag(null);
    if (role && !looping) void scan(role);
  }, [role, looping]);

  if (role === null || arm === undefined) {
    return (
      <>
        <PageHead screen={screen} headingRef={headingRef} />
        <NeedArm screen={screen} />
      </>
    );
  }

  const bad = diag?.filter((d) => d.level !== 'ok').length ?? 0;
  const toggleTorque = async () => {
    const on = !arm.torque;
    try {
      await studio().call('setTorque', { role, on });
      studio().patchArm(role, { torque: on });
    } catch {
      // Lỗi đã hiện ở banner.
    }
  };

  return (
    <>
      <PageHead screen={screen} headingRef={headingRef} />
      <div className="toolbar">
        <ArmPicker name="check-arm" roles={roles} value={role} onChange={setRole} />
        <button
          type="button"
          className="btn btn-primary"
          disabled={scanning || looping}
          onClick={() => void scan(role)}
        >
          {scanning ? 'Đang quét…' : 'Quét lại servo'}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          aria-pressed={arm.torque}
          onClick={() => void toggleTorque()}
        >
          Torque: {arm.torque ? 'Bật' : 'Tắt'}
        </button>
        {arm.source === 'fake' ? (
          <SimFaultSelect key={`${role}/${arm.type}`} role={role} type={arm.type} />
        ) : null}
      </div>
      <section aria-labelledby="diag-title" className="section">
        <div className="section-head">
          <h2 id="diag-title">Servo trên bus · {robotLabel(arm.type)}</h2>
          <p className="muted" role="status" data-testid="diag-summary">
            {looping
              ? 'Đang có phiên điều khiển chạy. Dừng phiên rồi quét servo.'
              : scanning
                ? 'Đang đọc từng servo…'
                : scanError
                  ? 'Không quét được. Xem thông báo lỗi ở trên.'
                  : diag === null
                    ? ''
                    : bad === 0
                      ? `${diag.length}/${diag.length} servo trả lời bình thường.`
                      : diag.some((d) => d.motor === null)
                        ? 'Không đọc được bus của tay này.'
                        : `${bad} servo cần xử lý.`}
          </p>
        </div>
        {diag ? (
          <div
            className="table-wrap"
            tabIndex={0}
            role="region"
            aria-label={`Kết quả quét servo của ${role}`}
          >
            <table className="data">
              <caption className="sr-only">Kết quả quét servo của {role}</caption>
              <thead>
                <tr>
                  <th scope="col">Khớp</th>
                  <th scope="col" className="num">
                    ID
                  </th>
                  <th scope="col" className="num">
                    Điện áp (V)
                  </th>
                  <th scope="col" className="num">
                    Nhiệt độ (°C)
                  </th>
                  <th scope="col" className="num">
                    Vị trí (thô)
                  </th>
                  <th scope="col" className="num">
                    Tải (%)
                  </th>
                  <th scope="col">Kết quả</th>
                </tr>
              </thead>
              <tbody>
                {diag.map((d, i) => (
                  <DiagRow key={d.motor ?? i} d={d} />
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
    </>
  );
}
