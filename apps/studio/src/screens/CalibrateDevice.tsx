// SPDX-License-Identifier: Apache-2.0
// Calibrate tay có calibration định dạng riêng (Faibot M1, PLAN 3.15 mục C.3): chạy các bước plugin khai
// (`listCalibrationSteps`), kết thúc bằng `finishDeviceCalibration`, lưu `DeviceCalibrationDoc` vào kho riêng (không
// phải file LeRobot), nạp file bằng `useDeviceCalibration`. Không ghi EEPROM. Bảng 20 servo cho thấy servo nào được
// kiểm, servo nào được đo; lift và bánh xe không calibrate.
import type {
  ArmDescription,
  ArmRole,
  CalibrationStep,
  DeviceCalibrationDoc,
} from '@faibotic/contracts';
import { useEffect, useRef, useState } from 'react';
import {
  DeviceCalibrationFileError,
  deviceCalibrationFileName,
  parseDeviceCalibration,
  serializeDeviceCalibration,
} from '../calibration/device-store.ts';
import { LOCKED_LABEL, UNCALIBRATED_LABEL } from '../components/ServoTable.tsx';
import { ROLE_ID, stepText } from '../i18n/ui.vi.ts';
import { robotLabel, servoRows, type ServoRow } from '../runtime/robots.ts';
import { studio, useStudio } from '../runtime/use-studio.ts';

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Số trong file của một servo, viết gọn: `zero 2051, sign −1`; kẹp `closed 2048, open 2900`. */
function docText(v: Readonly<Record<string, number>> | undefined): string {
  if (v === undefined) return '–';
  return Object.entries(v)
    .map(([k, x]) => `${k} ${String(x).replace('-', '−').replace('.', ',')}`)
    .join(', ');
}

/** Pha của một servo trong lượt calibrate: đã kiểm (bước chuẩn bị), đã đo (zero hoặc hành trình). */
interface Progress {
  readonly checked: boolean;
  readonly zeroed: boolean;
  readonly ranged: boolean;
}

function measureText(r: ServoRow): string {
  if (r.kind === 'aux') return 'Không calibrate (bánh xe)';
  if (r.locked) return `Không calibrate (${LOCKED_LABEL.toLowerCase()}, ${UNCALIBRATED_LABEL})`;
  return r.servo.endsWith('_gripper') ? 'Đo hành trình kẹp' : 'Đo zero';
}

function DeviceServoTable({
  desc,
  doc,
  progress,
  caption,
}: {
  readonly desc: ArmDescription;
  readonly doc: DeviceCalibrationDoc | null;
  readonly progress: Progress | null;
  readonly caption: string;
}) {
  const rows = servoRows(desc);
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={caption}>
      <table className="data" data-testid="device-cal-table">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Servo</th>
            <th scope="col" className="num">
              ID
            </th>
            <th scope="col">Calibrate</th>
            {progress ? <th scope="col">Kiểm</th> : null}
            {progress ? <th scope="col">Đo</th> : null}
            <th scope="col">Trong file</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const zeroServo = r.measured && !r.servo.endsWith('_gripper');
            const done = progress
              ? r.measured && (zeroServo ? progress.zeroed : progress.ranged)
              : false;
            return (
              <tr key={r.servo} data-servo={r.servo} data-measured={r.measured}>
                <th scope="row" className="mono">
                  {r.servo}
                </th>
                <td className="num">{r.motorId}</td>
                <td>{measureText(r)}</td>
                {progress ? (
                  <td>
                    <span className={`level level-${progress.checked ? 'ok' : 'pending'}`}>
                      {progress.checked ? 'Đủ' : 'Chưa'}
                    </span>
                  </td>
                ) : null}
                {progress ? (
                  <td>
                    {r.measured ? (
                      <span className={`level level-${done ? 'ok' : 'pending'}`}>
                        {done ? 'Đã đo' : 'Chưa'}
                      </span>
                    ) : (
                      <span className="muted">–</span>
                    )}
                  </td>
                ) : null}
                <td className="mono">{docText(doc?.servos[r.servo])}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

type Phase =
  | { kind: 'view' }
  | {
      kind: 'run';
      steps: readonly CalibrationStep[];
      index: number;
      recording: boolean;
      recorded: boolean;
      progress: Progress;
    }
  | { kind: 'done'; doc: DeviceCalibrationDoc };

/** Câu tóm tắt số servo kiểm và đo, dựng từ mô tả tay. */
export function deviceCalSummary(desc: ArmDescription): string {
  const rows = servoRows(desc);
  const measured = rows.filter((r) => r.measured);
  const grippers = measured.filter((r) => r.servo.endsWith('_gripper')).length;
  const skipped = rows.filter((r) => !r.measured).map((r) => r.servo);
  return `Kiểm ${rows.length} servo, đo ${measured.length}: zero của ${measured.length - grippers} servo quay, hành trình của ${grippers} kẹp. Không calibrate: ${skipped.join(', ')}.`;
}

export function DeviceWizard({
  role,
  desc,
}: {
  readonly role: ArmRole;
  readonly desc: ArmDescription;
}) {
  const session = useStudio((s) => s.session);
  const range = useStudio((s) => s.range[role]);
  const [phase, setPhase] = useState<Phase>({ kind: 'view' });
  const [current, setCurrent] = useState<DeviceCalibrationDoc | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [fileError, setFileError] = useState('');
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const s = studio();
  const name = robotLabel(desc.type);
  const id = ROLE_ID[role];
  const fileName = deviceCalibrationFileName(id, desc.type);

  useEffect(() => {
    if (phase.kind !== 'view') return;
    let alive = true;
    s.call('getDeviceCalibration', role).then(
      (c) => alive && setCurrent(c),
      () => alive && setCurrent(null),
    );
    return () => {
      alive = false;
    };
  }, [role, phase.kind, s]);

  useEffect(() => {
    if (
      phase.kind === 'run' &&
      (session === 'estopping' || session === 'estopped' || session === 'fault')
    ) {
      setPhase({ kind: 'view' });
      setNote('Calibrate đã dừng giữa chừng; calibration đang dùng trước đó được giữ nguyên.');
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
      setPhase({
        kind: 'run',
        steps,
        index: 0,
        recording: false,
        recorded: false,
        progress: { checked: false, zeroed: false, ranged: false },
      });
    });

  const cancel = () =>
    guard(async () => {
      await s.call('cancelCalibration', role);
      await s.refreshArm(role);
      s.clearRange(role);
      setPhase({ kind: 'view' });
      setNote('Đã huỷ calibrate. Calibration đang dùng trước đó được dùng lại.');
    });

  const runStep = (step: CalibrationStep) =>
    guard(async () => {
      if (phase.kind !== 'run') return;
      if (step.kind === 'record_range') s.clearRange(role);
      await s.call('runCalibrationStep', { role, stepId: step.id });
      if (phase.index === 0) await s.refreshArm(role);
      const progress: Progress = {
        checked: phase.progress.checked || phase.index === 0,
        // Bước chờ người dùng sau bước đầu là bước đo zero.
        zeroed: phase.progress.zeroed || (phase.index > 0 && step.kind === 'wait_user'),
        ranged: phase.progress.ranged,
      };
      if (step.kind === 'record_range') {
        setPhase({ ...phase, progress, recording: true, recorded: false });
      } else {
        setPhase({
          ...phase,
          progress,
          index: Math.min(phase.index + 1, phase.steps.length - 1),
        });
      }
    });

  const stopRecording = () =>
    guard(async () => {
      if (phase.kind !== 'run') return;
      await s.call('stopCalibrationRange', role);
      setPhase({
        ...phase,
        recording: false,
        recorded: true,
        progress: { ...phase.progress, ranged: true },
      });
    });

  const finish = () =>
    guard(async () => {
      const doc = await s.call('finishDeviceCalibration', role);
      await s.refreshArm(role);
      s.saveDeviceCalibration(role, doc);
      s.clearRange(role);
      setPhase({ kind: 'done', doc });
      setNote(`Đã lưu calibration của ${name} trên máy này và dùng ngay. Servo không bị ghi gì.`);
    });

  const importFile = async (file: File) => {
    setFileError('');
    let doc: DeviceCalibrationDoc;
    try {
      doc = parseDeviceCalibration(await file.text(), s.deviceExpect(desc));
    } catch (e) {
      setFileError(e instanceof DeviceCalibrationFileError ? e.message : 'Không đọc được file.');
      return;
    }
    await guard(async () => {
      await s.call('useDeviceCalibration', { role, calibration: doc });
      await s.refreshArm(role);
      s.saveDeviceCalibration(role, doc);
      setCurrent(doc);
      setNote(`Đã dùng calibration từ file ${file.name}.`);
    });
  };

  return (
    <>
      <p className="sr-only" role="status" aria-live="polite">
        {note}
      </p>
      {note ? <p className="note">{note}</p> : null}

      {phase.kind === 'view' ? (
        <section className="section" aria-labelledby="cal-current">
          <div className="section-head">
            <h2 id="cal-current">Calibration đang dùng của {name}</h2>
            <p className="muted" data-testid="device-cal-summary">
              {deviceCalSummary(desc)} {name} không ghi calibration xuống servo: file nằm trên máy
              này, mất file thì calibrate lại.
            </p>
          </div>
          <DeviceServoTable
            desc={desc}
            doc={current}
            progress={null}
            caption={`Calibration đang dùng của ${name}`}
          />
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
                onClick={() => download(fileName, serializeDeviceCalibration(current))}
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
                {step.kind === 'record_range' && range ? (
                  <ul className="gripper-ranges" data-testid="gripper-ranges">
                    {Object.entries(range.motors).map(([m, r]) => (
                      <li key={m}>
                        <span className="mono">{m}</span>: min {r.min}, max {r.max}
                      </li>
                    ))}
                  </ul>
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
          <DeviceServoTable
            desc={desc}
            doc={null}
            progress={phase.progress}
            caption={`Tiến độ calibrate ${name}`}
          />
        </section>
      ) : null}

      {phase.kind === 'done' ? (
        <section className="section" aria-labelledby="cal-done">
          <div className="section-head">
            <h2 id="cal-done">Kết quả calibrate</h2>
            <p className="muted">
              Định dạng <code>{phase.doc.format}</code>, không phải file LeRobot. Tải file về để
              dùng trên máy khác hoặc với SDK của {name}.
            </p>
          </div>
          <DeviceServoTable
            desc={desc}
            doc={phase.doc}
            progress={null}
            caption="Kết quả calibrate"
          />
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => download(fileName, serializeDeviceCalibration(phase.doc))}
            >
              Tải file {fileName}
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
