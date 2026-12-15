// SPDX-License-Identifier: Apache-2.0
// Bảng servo của một tay dựng từ mô tả của runtime (`describeArm`): mỗi servo một dòng, cặp vai và khuỷu hiện rõ hai
// servo, khớp khoá (lift) hiện "Khoá" và "chưa hiệu chuẩn", servo phụ (bánh xe) hiện "không điều khiển". Không có nút
// mở khoá: lift chỉ mở được trong mã sau một ADR có số đo phần cứng (PLAN 3.15 mục B).
import type { ArmDescription } from '@faibotic/contracts';
import { BreakName } from './BreakName.tsx';
import { servoRows, type ServoRow } from '../runtime/robots.ts';

/** Nhãn khoá của khớp chỉ đọc. */
export const LOCKED_LABEL = 'Khoá';
/** Nhãn vị trí của khớp khoá: số đọc được chỉ để xem. */
export const UNCALIBRATED_LABEL = 'chưa hiệu chuẩn';

function note(r: ServoRow): { text: string; tone: 'ok' | 'warn' | 'muted' } {
  if (r.kind === 'aux')
    return { text: r.locked ? 'Bánh xe, chỉ tắt torque' : 'Bánh xe', tone: 'muted' };
  if (r.lift) return { text: 'Lift, về gốc mỗi phiên', tone: 'ok' };
  if (r.locked) return { text: `${LOCKED_LABEL} · ${UNCALIBRATED_LABEL}`, tone: 'warn' };
  if (r.kind === 'pair') return { text: `Cặp với ${r.joint}`, tone: 'muted' };
  return { text: 'Điều khiển', tone: 'ok' };
}

/** Số servo theo vai trò để viết câu tóm tắt. */
export function servoSummary(d: Pick<ArmDescription, 'joints' | 'auxServos'>): string {
  const rows = servoRows(d);
  const pairs = rows.filter((r) => r.kind === 'pair').length;
  const aux = rows.filter((r) => r.kind === 'aux').length;
  const locked = d.joints.filter((j) => j.locked === true).length;
  const parts = [`${d.joints.length} khớp`];
  if (pairs > 0) parts.push(`${pairs} servo ghép đôi`);
  if (aux > 0) parts.push(`${aux} bánh xe`);
  const lockText = locked > 0 ? `; ${locked} khớp khoá` : '';
  return `${rows.length} servo: ${parts.join(' + ')}${lockText}`;
}

export function ServoTable({
  desc,
  caption,
  testId = 'servo-table',
}: {
  readonly desc: Pick<ArmDescription, 'joints' | 'auxServos'> & {
    readonly capabilities?: ArmDescription['capabilities'];
  };
  readonly caption: string;
  readonly testId?: string;
}) {
  const rows = servoRows(desc);
  const multiBus = rows.some((r) => r.bus !== undefined);
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={caption}>
      <table className="data data-compact" data-testid={testId}>
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Servo</th>
            <th scope="col" className="num">
              ID
            </th>
            {multiBus ? <th scope="col">Bus</th> : null}
            <th scope="col">Model</th>
            <th scope="col">Trạng thái</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const n = note(r);
            return (
              <tr
                key={`${r.bus ?? ''}/${r.servo}`}
                data-servo={r.servo}
                data-kind={r.kind}
                className={r.kind === 'pair' ? 'is-pair' : undefined}
              >
                <th scope="row" className="mono">
                  <BreakName name={r.servo} />
                </th>
                <td className="num">{r.motorId}</td>
                {multiBus ? <td className="mono">{r.bus ?? '–'}</td> : null}
                <td className="mono">{r.model.toUpperCase()}</td>
                <td>
                  <span className={`level level-${n.tone === 'muted' ? 'pending' : n.tone}`}>
                    {n.text}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
