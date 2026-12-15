// SPDX-License-Identifier: Apache-2.0
// Màn Calibrate: chạy các bước calibrate của runtime (C5 v0.1) cho leader hoặc follower, xem min/max trực
// tiếp theo sự kiện `runtime.calibration.range`, huỷ giữa chừng, lưu file LeRobot; nạp file có sẵn.
import type {
  ArmDescription,
  ArmRole,
  CalibrationStep,
  LeRobotCalibration,
} from '@faibotic/contracts';
import { useEffect, useRef, useState, type Ref } from 'react';
import type { Screen } from '../app/routes.ts';
import { ArmPicker } from '../components/ArmPicker.tsx';
import { NeedArm } from '../components/NeedArm.tsx';
import { PageHead } from '../components/PageHead.tsx';
import { RangeBar } from '../components/RangeBar.tsx';
import {
  CalibrationFileError,
  calibrationFileName,
  lerobotCalibrationPath,
  parseCalibration,
  serializeCalibration,
} from '../calibration/file.ts';
import { ROLE_ID, ROLE_LABEL, stepText } from '../i18n/ui.vi.ts';
import { MOTORS } from '../runtime/motors.ts';
import { studio, useStudio } from '../runtime/use-studio.ts';
import { isDeviceFormat, lerobotServoNames, servoRows } from '../runtime/robots.ts';
import { isM1Lite } from '../runtime/m1lite.ts';
import { DeviceWizard } from './CalibrateDevice.tsx';
import { useRole } from './useRole.ts';

/** Dải thường gặp của SO-101 (thô), vẽ nét đứt để người dùng so. */
const TYPICAL: Readonly<Record<string, readonly [number, number]>> = {
  shoulder_pan: [742, 3361],
  shoulder_lift: [835, 3215],
  elbow_flex: [911, 3087],
  wrist_flex: [1010, 3010],
  wrist_roll: [0, 4095],
  gripper: [2018, 3466],
};
/** Dải dưới ngưỡng này (tick) thì nhắc đo lại. */
const NARROW = 1000;

type Verdict = { kind: 'ok' | 'warn' | 'error' | 'pending'; label: string; hint?: string };

/** Mục cố định 0–4095, không đo: xoay cổ tay (mọi tay), bánh của đế. */
const fixedRange = (motor: string): boolean =>
  motor === 'wrist_roll' || motor.endsWith('_wrist_roll') || motor.startsWith('base_');

function verdict(motor: string, min: number, max: number, live: boolean): Verdict {
  if (fixedRange(motor)) return { kind: 'ok', label: 'Cố định 0–4095' };
  const span = max - min;
  if (span === 0) {
    return live
      ? { kind: 'pending', label: 'Chưa xoay' }
      : {
          kind: 'error',
          label: 'Chưa xoay',
          hint: `${motor} chưa nhúc nhích khi ghi nên min bằng max. Bấm Ghi lại và xoay khớp này hết cỡ hai phía.`,
        };
  }
  if (span < NARROW) {
    return {
      kind: live ? 'pending' : 'warn',
      label: 'Dải hẹp',
      hint: `${motor} mới quét được ${span} tick${TYPICAL[motor] ? ` (thường khoảng ${TYPICAL[motor][1] - TYPICAL[motor][0]})` : ''}. Xoay khớp hết cỡ lên rồi hết cỡ xuống.`,
    };
  }
  return { kind: 'ok', label: 'OK' };
}

interface Row {
  readonly motor: string;
  readonly id: number;
  readonly min: number;
  readonly max: number;
  readonly current?: number;
  readonly homing?: number;
}

function RangeTable({
  rows,
  live,
  caption,
}: {
  readonly rows: readonly Row[];
  readonly live: boolean;
  readonly caption: string;
}) {
  const showHoming = rows.some((r) => r.homing !== undefined);
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={caption}>
      <table className="data" data-testid="range-table">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Khớp</th>
            <th scope="col" className="num">
              ID
            </th>
            <th scope="col" className="num">
              range_min
            </th>
            <th scope="col" className="num">
              range_max
            </th>
            {live ? (
              <th scope="col" className="num">
                Hiện tại
              </th>
            ) : null}
            {showHoming ? (
              <th scope="col" className="num">
                homing_offset
              </th>
            ) : null}
            <th scope="col" className="bar-col">
              Dải đo
            </th>
            <th scope="col">Kết quả</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const v = verdict(r.motor, r.min, r.max, live);
            const cols = 6 + (live ? 1 : 0) + (showHoming ? 1 : 0);
            return [
              <tr key={r.motor} data-motor={r.motor}>
                <th scope="row" className="mono">
                  {r.motor}
                </th>
                <td className="num">{r.id}</td>
                <td className="num" data-testid={`min-${r.motor}`}>
                  {r.min}
                </td>
                <td className="num" data-testid={`max-${r.motor}`}>
                  {r.max}
                </td>
                {live ? <td className="num">{r.current ?? '–'}</td> : null}
                {showHoming ? <td className="num">{r.homing ?? '–'}</td> : null}
                <td className="bar-col">
                  <RangeBar
                    min={r.min}
                    max={r.max}
                    current={r.current}
                    typical={TYPICAL[r.motor]}
                    bad={v.kind === 'error' || v.kind === 'warn'}
                  />
                </td>
                <td>
                  <span className={`level level-${v.kind}`}>{v.label}</span>
                </td>
              </tr>,
              v.hint && !live ? (
                <tr key={`${r.motor}-hint`} className="hint-row">
                  <td colSpan={cols}>
                    <p className={`hint hint-${v.kind}`}>{v.hint}</p>
                  </td>
                </tr>
              ) : null,
            ];
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Mục file calibration LeRobot của tay: SO-101 6 motor; tay khác (Faibot M1 bản gọn) theo mô tả của plugin, gồm servo
 * B của cặp và bánh. Kèm ID để hiện khi chưa có số đo.
 */
export interface CalTarget {
  readonly motors: readonly string[];
  readonly ids: Readonly<Record<string, number>>;
  /** Loại tay cho đường dẫn LeRobot; SO-101: `undefined`. */
  readonly type?: string;
}

export function calTargetOf(desc: ArmDescription | undefined): CalTarget {
  if (desc && isM1Lite(desc.type)) {
    const ids = Object.fromEntries(servoRows(desc).map((r) => [r.servo, r.motorId]));
    return { motors: lerobotServoNames(desc), ids, type: desc.type };
  }
  return { motors: MOTORS, ids: Object.fromEntries(MOTORS.map((m, i) => [m, i + 1])) };
}

function rowsOf(cal: LeRobotCalibration, motors: readonly string[]): Row[] {
  return motors
    .filter((m) => cal[m])
    .map((m) => {
      const c = cal[m]!;
      return { motor: m, id: c.id, min: c.range_min, max: c.range_max, homing: c.homing_offset };
    });
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type Phase =
  | { kind: 'view' }
  | {
      kind: 'run';
      steps: readonly CalibrationStep[];
      index: number;
      recording: boolean;
      recorded: boolean;
    }
  | { kind: 'done'; cal: LeRobotCalibration };

function Wizard({ role, target }: { readonly role: ArmRole; readonly target: CalTarget }) {
  const session = useStudio((s) => s.session);
  const range = useStudio((s) => s.range[role]);
  const [phase, setPhase] = useState<Phase>({ kind: 'view' });
  const [current, setCurrent] = useState<LeRobotCalibration | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [fileError, setFileError] = useState('');
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const s = studio();

  useEffect(() => {
    if (phase.kind !== 'view') return;
    let alive = true;
    s.call('readCalibration', role).then(
      (c) => alive && setCurrent(c),
      () => alive && setCurrent(null),
    );
    return () => {
      alive = false;
    };
  }, [role, phase.kind, s]);

  // Runtime tự huỷ calibrate khi dừng khẩn, lỗi hoặc mất kết nối: màn về trạng thái xem.
  useEffect(() => {
    if (
      phase.kind === 'run' &&
      (session === 'estopping' || session === 'estopped' || session === 'fault')
    ) {
      setPhase({ kind: 'view' });
      setNote('Calibrate đã dừng giữa chừng; calibration cũ trên servo được giữ nguyên.');
    }
  }, [session, phase.kind]);

  useEffect(() => {
    if (phase.kind === 'run') stepHeading.current?.focus();
  }, [phase]);

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch {
      // Lỗi có mã đã hiện ở banner đầu trang.
    } finally {
      setBusy(false);
    }
  };

  const start = () =>
    guard(async () => {
      setNote('');
      s.clearRange(role);
      const steps = await s.call('listCalibrationSteps', role);
      setPhase({ kind: 'run', steps, index: 0, recording: false, recorded: false });
    });

  const cancel = () =>
    guard(async () => {
      await s.call('cancelCalibration', role);
      await s.refreshArm(role);
      s.clearRange(role);
      setPhase({ kind: 'view' });
      setNote('Đã huỷ calibrate. Calibration cũ trên servo được ghi lại như trước khi bắt đầu.');
    });

  const runStep = (step: CalibrationStep) =>
    guard(async () => {
      if (phase.kind !== 'run') return;
      if (step.kind === 'record_range') s.clearRange(role);
      await s.call('runCalibrationStep', { role, stepId: step.id });
      // Bước đầu bỏ calibration đang dùng ở runtime: đọc lại cờ của tay.
      if (phase.index === 0) await s.refreshArm(role);
      if (step.kind === 'record_range') {
        setPhase({ ...phase, recording: true, recorded: false });
      } else {
        setPhase({ ...phase, index: Math.min(phase.index + 1, phase.steps.length - 1) });
      }
    });

  const stopRecording = () =>
    guard(async () => {
      if (phase.kind !== 'run') return;
      await s.call('stopCalibrationRange', role);
      setPhase({ ...phase, recording: false, recorded: true });
    });

  const finish = () =>
    guard(async () => {
      const cal = await s.call('finishCalibration', role);
      await s.refreshArm(role);
      s.saveCalibration(role, cal);
      s.clearRange(role);
      setPhase({ kind: 'done', cal });
      setNote(`Đã lưu calibration xuống servo của ${ROLE_LABEL[role].toLowerCase()}.`);
    });

  const importFile = async (file: File) => {
    setFileError('');
    let cal: LeRobotCalibration;
    try {
      cal = parseCalibration(await file.text(), target.motors);
    } catch (e) {
      setFileError(e instanceof CalibrationFileError ? e.message : 'Không đọc được file.');
      return;
    }
    await guard(async () => {
      await s.call('applyCalibration', { role, calibration: cal });
      await s.refreshArm(role);
      s.saveCalibration(role, cal);
      setCurrent(cal);
      setNote(`Đã ghi calibration từ file ${file.name} xuống servo.`);
    });
  };

  const liveRows: Row[] = target.motors
    .filter((m) => !fixedRange(m))
    .map((m) => {
      const r = range?.motors[m];
      const motorId = target.ids[m] ?? 0;
      return r
        ? { motor: m, id: motorId, min: r.min, max: r.max, current: r.current }
        : { motor: m, id: motorId, min: 0, max: 0 };
    });

  const id = ROLE_ID[role];
  return (
    <>
      <p className="sr-only" role="status" aria-live="polite">
        {note}
      </p>
      {note ? <p className="note">{note}</p> : null}

      {phase.kind === 'view' ? (
        <section className="section" aria-labelledby="cal-current">
          <div className="section-head">
            <h2 id="cal-current">Calibration hiện có trên servo</h2>
            <p className="muted">
              Giá trị thô 0–4095; nét đứt là dải thường gặp của SO-101. Servo mới có giới hạn
              0–4095.
            </p>
          </div>
          {current ? (
            <RangeTable
              rows={rowsOf(current, target.motors)}
              live={false}
              caption="Calibration hiện có"
            />
          ) : null}
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || session !== 'idle'}
              onClick={() => void start()}
            >
              Bắt đầu calibrate
            </button>
            {current ? (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => download(calibrationFileName(id), serializeCalibration(current))}
              >
                Tải file JSON
              </button>
            ) : null}
            <label className="btn btn-ghost file-btn">
              Nạp file calibration
              <input
                type="file"
                accept="application/json,.json"
                className="sr-only"
                disabled={busy || session !== 'idle'}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) void importFile(f);
                }}
              />
            </label>
          </div>
          {fileError ? (
            <p className="hint hint-error" role="alert">
              {fileError}
            </p>
          ) : null}
        </section>
      ) : null}

      {phase.kind === 'run' ? (
        <section className="section" aria-labelledby="cal-step">
          <ol className="steps" aria-label="Các bước calibrate">
            {phase.steps.map((st, i) => (
              <li
                key={st.id}
                className={
                  i < phase.index ? 'is-done' : i === phase.index ? 'is-current' : undefined
                }
                aria-current={i === phase.index ? 'step' : undefined}
              >
                <span className="step-no" aria-hidden="true">
                  {i + 1}
                </span>
                {stepText(st.messageKey).title}
              </li>
            ))}
          </ol>
          {(() => {
            const step = phase.steps[phase.index]!;
            const t = stepText(step.messageKey);
            return (
              <div className="card step-card">
                <h2 id="cal-step" ref={stepHeading} tabIndex={-1}>
                  Bước {phase.index + 1}/{phase.steps.length}: {t.title}
                </h2>
                <p>{t.body}</p>
                {step.kind === 'record_range' ? (
                  <RangeTable rows={liveRows} live={!phase.recorded} caption="Biên độ đang ghi" />
                ) : null}
                <div className="row-actions">
                  {step.kind === 'wait_user' ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={() => void runStep(step)}
                    >
                      {t.action}
                    </button>
                  ) : phase.recording ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={() => void stopRecording()}
                    >
                      Dừng ghi
                    </button>
                  ) : phase.recorded ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busy}
                        onClick={() => void finish()}
                      >
                        Lưu calibration
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={busy}
                        onClick={() => void runStep(step)}
                      >
                        Ghi lại
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={() => void runStep(step)}
                    >
                      {t.action}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-danger-outline"
                    disabled={busy && !phase.recording}
                    onClick={() => void cancel()}
                  >
                    Huỷ calibrate
                  </button>
                </div>
              </div>
            );
          })()}
        </section>
      ) : null}

      {phase.kind === 'done' ? (
        <section className="section" aria-labelledby="cal-done">
          <div className="section-head">
            <h2 id="cal-done">Kết quả calibrate</h2>
            <p className="muted">
              Lưu file này vào <code>{lerobotCalibrationPath(role, id, target.type)}</code> để dùng
              với LeRobot 0.6.1.
            </p>
          </div>
          <RangeTable
            rows={rowsOf(phase.cal, target.motors)}
            live={false}
            caption="Kết quả calibrate"
          />
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => download(calibrationFileName(id), serializeCalibration(phase.cal))}
            >
              Tải file {calibrationFileName(id)}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setNote('');
                setPhase({ kind: 'view' });
              }}
            >
              Xong
            </button>
          </div>
        </section>
      ) : null}
    </>
  );
}

export function CalibrateScreen({
  screen,
  headingRef,
}: {
  readonly screen: Screen;
  readonly headingRef?: Ref<HTMLHeadingElement> | undefined;
}) {
  const [role, roles, setRole] = useRole();
  const session = useStudio((s) => s.session);
  const desc = useStudio((s) => (role ? s.devices[role] : undefined));
  if (role === null) {
    return (
      <>
        <PageHead screen={screen} headingRef={headingRef} />
        <NeedArm screen={screen} />
      </>
    );
  }
  return (
    <>
      <PageHead screen={screen} headingRef={headingRef} />
      <div className="toolbar">
        <ArmPicker
          name="cal-arm"
          roles={roles}
          value={role}
          onChange={setRole}
          disabled={session === 'calibrate'}
        />
      </div>
      {desc && isDeviceFormat(desc) ? (
        <DeviceWizard key={`${role}/${desc.type}`} role={role} desc={desc} />
      ) : (
        <Wizard key={`${role}/${desc?.type ?? ''}`} role={role} target={calTargetOf(desc)} />
      )}
    </>
  );
}
