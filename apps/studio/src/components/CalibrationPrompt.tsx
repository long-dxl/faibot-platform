// SPDX-License-Identifier: Apache-2.0
// Câu hỏi calibration sau khi kết nối (PLAN 3.6, UI mục 5): file trên máy lệch servo thì chọn ghi file
// xuống hay calibrate lại; chưa có file mà servo đã calibrate thì hỏi có dùng bản trên servo không. Ghi
// xuống khi tay đang giữ lực thì nhắc đỡ tay và tắt lực trước.
import type { ArmRole } from '@faibotic/contracts';
import { useState } from 'react';
import { navigate } from '../app/router.tsx';
import { ROLE_LABEL } from '../i18n/ui.vi.ts';
import type { CalibrationPrompt as Prompt } from '../runtime/studio.ts';
import { studio } from '../runtime/use-studio.ts';

export function CalibrationPrompt({
  role,
  prompt,
}: {
  readonly role: ArmRole;
  readonly prompt: Prompt;
}) {
  const [busy, setBusy] = useState(false);
  const s = studio();
  const id = `cal-prompt-${role}`;
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    void fn().finally(() => setBusy(false));
  };
  const recalibrate = () => {
    s.dismissCalibrationPrompt(role);
    navigate('/calibrate');
  };
  const arm = ROLE_LABEL[role].toLowerCase();

  return (
    <section
      className="prompt"
      role="alertdialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-body`}
      data-testid={id}
    >
      {prompt.kind === 'servo_only' ? (
        <>
          <h4 id={`${id}-title`}>Dùng calibration đang có trên servo?</h4>
          <p id={`${id}-body`}>
            Máy này chưa có file calibration của {arm}, nhưng servo đã được calibrate (có thể ở máy
            khác). Dùng bản trên servo thì Platform lưu nó thành file trên máy này. Nếu không chắc
            tay đã calibrate đúng, hãy calibrate lại.
          </p>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => run(() => s.acceptServoCalibration(role))}
            >
              Dùng bản trên servo
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={recalibrate}
            >
              Calibrate lại
            </button>
          </div>
        </>
      ) : (
        <>
          <h4 id={`${id}-title`}>File calibration trên máy khác với servo</h4>
          <p id={`${id}-body`}>
            Offset hoặc giới hạn trên servo của {arm} không trùng file đã lưu trên máy này. Ghi file
            xuống servo nếu đây đúng là tay đã calibrate bằng file đó; nếu đã thay servo hay lắp lại
            tay, hãy calibrate lại.
          </p>
          {prompt.torqueOn ? (
            <p className="hint hint-warn" role="alert">
              Tay đang giữ lực nên chưa ghi được. Đỡ tay máy bằng tay rồi bấm Tắt lực và ghi.
            </p>
          ) : null}
          <div className="row-actions">
            {prompt.torqueOn ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => run(() => s.releaseAndWriteFile(role))}
              >
                Tắt lực và ghi
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => run(() => s.writeFileCalibration(role))}
              >
                Ghi file xuống servo
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={recalibrate}
            >
              Calibrate lại
            </button>
          </div>
        </>
      )}
    </section>
  );
}
