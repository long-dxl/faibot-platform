// SPDX-License-Identifier: Apache-2.0
// Leader thứ hai của Faibot M1 bản gọn (gói hai leader, C5 `RuntimeSecondLeaderApi`) ở màn Thiết bị. Calibrate theo
// đường của vai trò leader (nối tay đó vào ô Tay leader, calibrate, lưu làm leader thứ hai), rồi nối kèm file. Leader
// thứ hai không bao giờ bật torque; dừng khẩn và đặt lại của runtime gồm cả nó.
import { useId, useState } from 'react';
import { lerobotCalibrationPath } from '../calibration/file.ts';
import { SECOND_LEADER_ID } from '../i18n/ui.vi.ts';
import { hasWebSerial, pickSerialPort } from '../runtime/serial.ts';
import type { ArmSource } from '../runtime/studio.ts';
import { studio, useStudio } from '../runtime/use-studio.ts';
import { PLATFORM_TRIAL } from '../trial/flag.ts';

export function SecondLeaderCard() {
  const second = useStudio((s) => s.secondLeader);
  const file = useStudio((s) => s.secondLeaderFile);
  const leader = useStudio((s) => s.arms.leader);
  const session = useStudio((s) => s.session);
  const worker = useStudio((s) => s.worker);
  const [source, setSource] = useState<ArmSource>('fake');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const id = useId();
  const idle = session === 'idle';
  const path = lerobotCalibrationPath('leader', SECOND_LEADER_ID);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      setSaved(await studio().saveLeaderAsSecond());
    });

  const connect = () =>
    run(async () => {
      const s = studio();
      if (source === 'webserial') {
        if (!hasWebSerial()) {
          s.showError({ code: 'bus.serial_unsupported', message: 'navigator.serial' });
          return;
        }
        const index = await pickSerialPort();
        if (index === null) return;
        await s.connectSecondLeader('webserial', index);
      } else await s.connectSecondLeader('fake');
    });

  return (
    <article className="card device" aria-labelledby={`${id}-title`} data-testid="second-leader">
      <header className="device-head">
        <h3 id={`${id}-title`}>Leader thứ hai</h3>
        <p className="device-status" data-testid="second-leader-status">
          {second ? (
            <>
              <span className="dot dot-ok" aria-hidden="true" /> Đã nối (
              {second.source === 'fake' ? 'robot ảo' : 'cổng USB'})
            </>
          ) : (
            <>
              <span className="dot dot-off" aria-hidden="true" /> Chưa nối
            </>
          )}
        </p>
      </header>
      <p className="muted">
        Gói hai leader: leader thứ nhất lái tay trái, leader thứ hai lái tay phải. Leader thứ hai
        cũng là tay SO-101 và không bao giờ bật lực giữ.
      </p>
      {second ? (
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy || !idle}
            onClick={() => void run(() => studio().disconnectSecondLeader())}
          >
            Ngắt leader thứ hai
          </button>
        </div>
      ) : (
        <ol className="steps-list">
          <li>
            <h4>Calibrate leader thứ hai</h4>
            <p>
              Nối tay này vào ô Tay leader ở trên, calibrate ở màn Calibrate (robot ảo: Dùng
              calibration mẫu), rồi bấm Lưu làm leader thứ hai. Sau đó ngắt và nối lại leader thứ
              nhất.
            </p>
            <p className="muted" data-testid="second-leader-file">
              File <code>{path}</code>: {file ? 'đã có trên máy' : 'chưa có'}.
            </p>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy || leader?.calibrated !== true}
                onClick={() => void save()}
              >
                Lưu làm leader thứ hai
              </button>
            </div>
            {leader?.calibrated !== true ? (
              <p className="hint">Cần một tay leader đã calibrate ở ô Tay leader.</p>
            ) : null}
            <p className="sr-only" role="status">
              {saved ? 'Đã lưu calibration của leader thứ hai.' : ''}
            </p>
          </li>
          <li>
            <h4>Nối leader thứ hai</h4>
            <fieldset className="segmented" disabled={busy}>
              <legend>Nguồn</legend>
              <label>
                <input
                  type="radio"
                  name={`${id}-source`}
                  value="fake"
                  checked={source === 'fake'}
                  onChange={() => setSource('fake')}
                />
                <span>Robot ảo</span>
              </label>
              {PLATFORM_TRIAL ? null : (
                <label>
                  <input
                    type="radio"
                    name={`${id}-source`}
                    value="webserial"
                    checked={source === 'webserial'}
                    onChange={() => setSource('webserial')}
                  />
                  <span>Cổng USB</span>
                </label>
              )}
            </fieldset>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || !file || !idle || worker !== 'ready'}
                onClick={() => void connect()}
              >
                {busy ? 'Đang nối…' : 'Nối leader thứ hai'}
              </button>
            </div>
            {!file ? (
              <p className="hint">Chưa có file calibration của leader thứ hai: làm bước 1 trước.</p>
            ) : !idle ? (
              <p className="hint">Dừng phiên đang chạy rồi mới nối được.</p>
            ) : null}
          </li>
        </ol>
      )}
    </article>
  );
}
