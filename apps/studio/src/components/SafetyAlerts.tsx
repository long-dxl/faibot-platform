// SPDX-License-Identifier: Apache-2.0
// Dải báo an toàn ở đầu vùng nội dung: đang dừng khẩn, đã dừng khẩn, dừng khẩn chưa xác nhận (ngắt nguồn),
// lỗi phiên kèm đếm ngược hạn giữ của follower, và lỗi gần nhất của runtime.
import { useEffect, useId, useRef, useState, type Ref } from 'react';
import { errorText, errorTextOf, UNPLUG_POWER } from '../i18n/errors.vi.ts';
import type { ArmDescription, ArmRole, ContractError, ServoWarning } from '@faibotic/contracts';
import {
  disconnectedArmsText,
  RESTORE_PENDING_TEXT,
  ROLE_LABEL,
  SERVO_PANEL_TEXT,
  SERVO_WARNING_TEXT,
} from '../i18n/ui.vi.ts';
import { estopIncompleteInfo } from '../runtime/estop-report.ts';
import { isDeviceFormat, robotLabel, servoRows } from '../runtime/robots.ts';
import { holdSecondsLeft, wallNow, type FaultHold } from '../runtime/fault-hold.ts';
import { unpluggableRoles, type StudioSnapshot } from '../runtime/studio.ts';
import { restartStudio, studio, useStudio } from '../runtime/use-studio.ts';
import { ErrorBanner, type ErrorBannerProps } from './ErrorBanner.tsx';
import { ENTRY_RELEASED_TITLE } from '../i18n/ui.vi.ts';

/** Đếm ngược hạn giữ vị trí theo mốc `holdUntil` của runtime. */
export function HoldCountdown({ hold }: { readonly hold: FaultHold }) {
  const [now, setNow] = useState(wallNow);
  const left = holdSecondsLeft(hold, now);
  useEffect(() => {
    if (hold.expired) return;
    const id = setInterval(() => setNow(wallNow()), 250);
    return () => clearInterval(id);
  }, [hold]);
  if (hold.expired || (left === 0 && hold.until > 0)) {
    return (
      <p className="hold hold-expired" data-testid="hold-countdown" data-left="0">
        Hết hạn giữ: torque follower đã tắt. Đỡ tay máy nếu chưa đỡ, rồi bấm Đặt lại.
      </p>
    );
  }
  return (
    <p className="hold" data-testid="hold-countdown" data-left={left}>
      <span className="hold-num" aria-hidden="true">
        {left}
      </span>
      {/* Số giây đổi mỗi lần vẽ nên ẩn khỏi trình đọc màn hình; câu đọc được không đổi theo giây. */}
      <span aria-hidden="true">
        Follower đang giữ vị trí, còn <strong>{left} giây</strong> trước khi tắt torque. Đỡ tay máy
        ngay để tay không rơi khi hết giờ.
      </span>
      <span className="sr-only">
        Follower giữ vị trí tối đa {Math.round(hold.holdMs / 1000)} giây rồi tắt torque. Đỡ tay máy
        ngay để tay không rơi.
      </span>
    </p>
  );
}

/** Calibrate bị dừng khẩn giữa chừng, bản chụp chưa ghi lại: không dùng tay tới khi Reset xong. */
export function RestorePendingAlert() {
  return (
    <div className="banner" role="alert" data-testid="restore-pending">
      <svg className="banner-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M12 3 2 21h20L12 3Z" />
        <path d="M12 10v5M12 18h.01" />
      </svg>
      <div className="banner-body">
        <p className="banner-title">{RESTORE_PENDING_TEXT.title}</p>
        <p className="banner-hint">{RESTORE_PENDING_TEXT.hint}</p>
      </div>
    </div>
  );
}

/**
 * Câu hướng dẫn khi tay chưa xác nhận tắt đã bị ngắt kết nối. Nằm trong băng `role=alert` của dừng khẩn chưa
 * trọn (không lồng thêm vùng alert, để trình đọc màn hình đọc một lần); câu chỉ đổi khi danh sách tay đổi.
 */
export function DisconnectedArmsNote({ roles }: { readonly roles: readonly ArmRole[] }) {
  if (roles.length === 0) return null;
  return (
    <p className="banner-sub" data-testid="estop-incomplete-disconnected">
      <strong>{disconnectedArmsText(roles)}</strong>
    </p>
  );
}

/**
 * Cảnh báo ngắt nguồn mang sang runtime mới (tải lại trang, Thử lại sau worker lỗi): runtime mới ở `idle`, không
 * biết servo cũ còn giữ lực, và `reset` ở `idle` không làm gì. Hướng dẫn duy nhất: nối lại tay rồi Dừng khẩn;
 * cảnh báo hết khi dừng khẩn xác nhận mọi tay (`estopped`).
 */
export const CARRIED_OVER_TEXT =
  'Platform vừa khởi động lại nên chưa biết servo đã tắt lực giữ chưa. Kết nối lại các tay, rồi bấm Dừng khẩn ở thanh trên để kiểm tra lực giữ; khi mọi tay xác nhận tắt, cảnh báo sẽ hết.';

/**
 * Cảnh báo ngắt nguồn đang là cảnh báo mang sang: worker sẵn sàng, phiên `idle` hoặc `estopped`, còn cờ. Trong phiên,
 * hai trạng thái này luôn xoá cờ; còn cờ nghĩa là có vai mang sang chưa được dừng khẩn xác nhận (ví dụ dừng khẩn khi
 * chưa nối tay nào).
 */
export function isCarriedOver(
  s: Pick<StudioSnapshot, 'worker' | 'session' | 'estopIncomplete' | 'unplugPower'>,
): boolean {
  return (
    s.worker === 'ready' &&
    (s.session === 'idle' || s.session === 'estopped') &&
    (s.estopIncomplete !== null || s.unplugPower !== null)
  );
}

/** Nút trên băng cảnh báo mang sang khi không tay nào trong danh sách đang nối (`unpluggableRoles`). */
export const UNPLUGGED_LABEL = 'Tôi đã rút nguồn';

/** Câu dưới gợi ý khi có nút `UNPLUGGED_LABEL`. */
export const UNPLUGGED_HINT =
  'Không còn tay để nối lại và đã rút điện servo của các tay trong danh sách? Bấm "Tôi đã rút nguồn" để xoá cảnh báo.';

/**
 * Hộp xác nhận tự rút nguồn: Platform không kiểm tra được, nên nói rõ chỉ bấm khi đã rút điện các tay đang liệt kê.
 * Mở ra thì focus vào nút Huỷ (lựa chọn an toàn), Esc ở bất kỳ đâu trên trang thì huỷ.
 */
export function UnplugConfirmDialog({
  roles,
  onConfirm,
  onCancel,
}: {
  readonly roles: readonly ArmRole[];
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const id = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  // Esc huỷ ở cả trang khi hộp đang mở (kể cả khi focus đã Tab ra ngoài hộp). Shift+Esc là Dừng khẩn, không bắt.
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.shiftKey && !e.defaultPrevented) {
        e.preventDefault();
        cancelRef.current();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  const names = roles.map((r) => ROLE_LABEL[r]).join(', ');
  return (
    <div
      className="prompt prompt-danger"
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={`${id}-t`}
      aria-describedby={`${id}-d`}
      data-testid="unplug-confirm"
    >
      <h3 id={`${id}-t`}>Xác nhận đã rút nguồn servo?</h3>
      <div id={`${id}-d`}>
        <p>
          Chỉ bấm xác nhận khi bạn đã rút điện nguồn servo (không chỉ rút USB) của:{' '}
          <strong>{names}</strong>.
        </p>
        <p>
          Platform không kiểm tra được việc này. Nếu tay còn cắm điện, torque có thể vẫn bật và tay
          vẫn giữ lực. Còn nối được tay thì bấm Huỷ, nối lại rồi bấm Dừng khẩn để Platform đọc lại
          torque.
        </p>
      </div>
      <div className="row-actions">
        <button type="button" className="btn btn-danger" onClick={onConfirm}>
          Đã rút điện, xoá cảnh báo
        </button>
        <button ref={cancel} type="button" className="btn btn-secondary" onClick={onCancel}>
          Huỷ
        </button>
      </div>
    </div>
  );
}

interface UnplugBannerProps {
  /** Cảnh báo mang sang (`isCarriedOver`): một câu hướng dẫn Dừng khẩn, không có nút Đặt lại. */
  readonly carried: boolean;
  readonly resetFailed: boolean;
  readonly onReset: () => void;
  /** Bộ điều khiển chưa sẵn sàng (đang khởi động, lỗi): không hiện nút Đặt lại. */
  readonly canReset?: boolean;
  /** Mang sang và không tay nào trong danh sách đang nối: nút "Tôi đã rút nguồn" mở hộp xác nhận. */
  readonly onUnplugged?: (() => void) | undefined;
  readonly unpluggedRef?: Ref<HTMLButtonElement> | undefined;
}

/** Nút của băng ngắt nguồn: Đặt lại khi trong phiên, "Tôi đã rút nguồn" khi mang sang và được phép. */
function bannerAction(
  p: UnplugBannerProps,
  resetLabel: string,
): Pick<ErrorBannerProps, 'onRetry' | 'retryLabel' | 'retryRef'> {
  if (p.carried) {
    return p.onUnplugged
      ? { onRetry: p.onUnplugged, retryLabel: UNPLUGGED_LABEL, retryRef: p.unpluggedRef }
      : {};
  }
  return p.canReset === false ? {} : { onRetry: p.onReset, retryLabel: resetLabel };
}

/**
 * Dừng khẩn chưa trọn (`runtime.estop_incomplete`). Mọi câu nằm trong một vùng role=alert. Mang sang thì gợi ý
 * thay bằng `CARRIED_OVER_TEXT` và bỏ nút Đặt lại, câu tay đã ngắt (bảo Đặt lại) và câu Đặt lại lỗi.
 */
export function EstopIncompleteBanner(
  props: UnplugBannerProps & { readonly incomplete: ContractError },
) {
  const { incomplete, carried, resetFailed } = props;
  const info = estopIncompleteInfo(incomplete);
  const base = errorText('runtime.estop_incomplete');
  return (
    <ErrorBanner
      code="runtime.estop_incomplete"
      testId="estop-incomplete"
      text={carried ? { ...base, hint: CARRIED_OVER_TEXT } : undefined}
      {...bannerAction(props, info.disconnected.length > 0 ? 'Đặt lại' : 'Đã ngắt nguồn, đặt lại')}
    >
      {carried ? null : <DisconnectedArmsNote roles={info.disconnected} />}
      {carried && props.onUnplugged ? <p className="banner-sub">{UNPLUGGED_HINT}</p> : null}
      {info.arms.length > 0 ? (
        <>
          <p className="banner-sub">Tay chưa xác nhận tắt lực giữ:</p>
          <ul className="banner-list" data-testid="estop-incomplete-arms">
            {info.arms.map((a) => (
              <li key={a.role}>
                <strong>{ROLE_LABEL[a.role]}</strong>
                {a.motors.length > 0 ? (
                  <>
                    {': '}
                    <span className="mono">{a.motors.join(', ')}</span>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {info.sent === false ? (
        <p className="banner-sub">Lệnh tắt torque chưa ra được tới cổng USB.</p>
      ) : null}
      {resetFailed && !carried ? (
        <p className="banner-sub" role="status">
          Đặt lại chưa được: vẫn chưa đọc được torque tắt. Giữ nguồn servo ngắt, kiểm tra cáp rồi
          thử lại.
        </p>
      ) : null}
    </ErrorBanner>
  );
}

/** Mọi mã khác kèm `action: 'unplug_power'` (hết hạn giữ mà torque còn bật, lệnh tắt lỗi): cùng hướng dẫn. */
export function UnplugPowerBanner(props: UnplugBannerProps & { readonly unplug: ContractError }) {
  const { unplug, carried, resetFailed } = props;
  const arms = estopIncompleteInfo(unplug).arms;
  return (
    <ErrorBanner
      code={unplug.code}
      text={carried ? { ...UNPLUG_POWER, hint: CARRIED_OVER_TEXT } : UNPLUG_POWER}
      testId="unplug-power"
      {...bannerAction(props, 'Đã ngắt nguồn, đặt lại')}
    >
      {carried && props.onUnplugged ? <p className="banner-sub">{UNPLUGGED_HINT}</p> : null}
      {arms.length > 0 ? (
        <p className="banner-sub">
          Tay còn giữ lực: <strong>{arms.map((a) => ROLE_LABEL[a.role]).join(', ')}</strong>
        </p>
      ) : null}
      {resetFailed && !carried ? (
        <p className="banner-sub" role="status">
          Đặt lại chưa được. Giữ nguồn servo ngắt, kiểm tra cáp rồi thử lại.
        </p>
      ) : null}
    </ErrorBanner>
  );
}

/**
 * Báo cáo dừng khẩn đã xác nhận cho tay có nhiều servo hơn số khớp (Faibot M1): liệt kê đủ servo đã tắt torque, kể cả
 * servo thứ hai của các cặp và bánh xe (servo phụ), để người dùng thấy không servo nào bị bỏ sót.
 *
 * Nguồn danh sách: mô tả tay (`describeArm`, lưu ở `StudioSnapshot.devices` lúc kết nối), không phải báo cáo của
 * runtime. Chỉ hiện khi phiên là `estopped`: theo hợp đồng C5, runtime chỉ vào `estopped` khi mọi tay đang nối đã đọc
 * lại Torque_Enable = 0 ở mọi servo, và C4 `auxServos` buộc dừng khẩn gồm cả servo phụ; nên mọi servo trong mô tả đều
 * đã xác nhận tắt. Chưa trọn (`runtime.estop_incomplete`) thì băng riêng liệt kê đúng servo runtime báo
 * (`detail.motors`), không dùng danh sách này.
 */
export function EstopServoReport({
  devices,
}: {
  readonly devices: Readonly<Partial<Record<ArmRole, ArmDescription>>>;
}) {
  const arms = (['leader', 'follower'] as const)
    .map((r) => devices[r])
    .filter((d): d is ArmDescription => d !== undefined && isDeviceFormat(d));
  if (arms.length === 0) return null;
  return (
    <>
      {arms.map((d) => {
        const rows = servoRows(d);
        const aux = rows.filter((r) => r.kind === 'aux').map((r) => r.servo);
        return (
          <div key={d.role} className="banner-sub" data-testid={`estop-servos-${d.role}`}>
            <p>
              Đã tắt torque và đọc lại đủ <strong>{rows.length} servo</strong> của{' '}
              {robotLabel(d.type)} ({ROLE_LABEL[d.role].toLowerCase()})
              {aux.length > 0 ? (
                <>
                  , gồm {aux.length} bánh xe: <span className="mono">{aux.join(', ')}</span>
                </>
              ) : null}
              .
            </p>
            <p className="mono estop-servo-list">{rows.map((r) => r.servo).join(', ')}</p>
          </div>
        );
      })}
    </>
  );
}

/** Một dòng cảnh báo servo: tay, motor, nội dung bit (và nhiệt độ của bản chụp). */
export function servoLine(w: ServoWarning): string {
  const what =
    (SERVO_WARNING_TEXT as Readonly<Record<string, string>>)[w.code] ?? `báo lỗi (${w.code})`;
  const temp = w.temperatureC !== undefined ? `${Math.round(w.temperatureC)} °C` : null;
  if (w.temperatureC !== undefined && w.code === 'bus.overheat') {
    return `${ROLE_LABEL[w.role]}, servo ${w.motor}: ${temp}`;
  }
  return `${ROLE_LABEL[w.role]}, servo ${w.motor} ${what}${temp ? ` (${temp})` : ''}`;
}

/** Một ngăn của băng cảnh báo servo (PLAN 3.9 mục 1c): `entry` bản chụp lúc vào phiên, `loop` trong vòng. */
export function ServoPanel({
  kind,
  warnings,
}: {
  readonly kind: 'entry' | 'loop';
  readonly warnings: readonly ServoWarning[];
}) {
  if (warnings.length === 0) return null;
  const t = SERVO_PANEL_TEXT[kind];
  return (
    <div className="banner banner-warning" role="status" data-testid={`servo-${kind}`}>
      <svg className="banner-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M12 3 2 21h20L12 3Z" />
        <path d="M12 10v5M12 18h.01" />
      </svg>
      <div className="banner-body">
        <p className="banner-title">{t.title}</p>
        <ul className="banner-list">
          {warnings.map((w) => (
            <li key={`${w.role}/${w.motor}/${w.code}`} data-code={w.code}>
              {servoLine(w)}
            </li>
          ))}
        </ul>
        <p className="banner-hint">{t.hint}</p>
      </div>
    </div>
  );
}

function ServoAlerts() {
  const servo = useStudio((s) => s.servo);
  return (
    <>
      <ServoPanel kind="entry" warnings={servo.entry} />
      <ServoPanel kind="loop" warnings={servo.loop} />
    </>
  );
}

export function SafetyAlerts() {
  const restorePending = useStudio((s) => s.restorePending);
  return (
    <>
      <WorkerAlert />
      {restorePending ? <RestorePendingAlert /> : null}
      <SessionAlerts />
      <EntryReleasedAlert />
      <ServoAlerts />
    </>
  );
}

function EntryReleasedAlert() {
  const entry = useStudio((s) => s.entryReleased);
  if (entry === null) return null;
  return (
    <div className="banner banner-warning" role="alert" data-testid="entry-released">
      <div className="banner-body">
        <p className="banner-title">{ENTRY_RELEASED_TITLE}</p>
        <p className="banner-hint">
          Phiên không mở nên Platform tắt torque tay follower để tay không giữ lực mà không ai điều
          khiển. Tay có thể đã hạ xuống theo trọng lực. Xử lý lỗi được báo rồi đỡ tay khi bắt đầu
          lại.
        </p>
        <p className="banner-code">
          Mã lỗi: <code>{entry.code}</code>
        </p>
      </div>
      <div className="banner-actions">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => studio().dismissEntryReleased()}
        >
          Đóng
        </button>
      </div>
    </div>
  );
}

/**
 * Bộ điều khiển (control.worker) lỗi: băng báo có nút Thử lại, hiện ở mọi trạng thái phiên (kể cả `fault` và
 * dừng khẩn chưa trọn) và giữ tới khi người dùng bấm Thử lại. Không tự khởi động lại.
 */
function WorkerAlert() {
  const worker = useStudio((s) => s.worker);
  const error = useStudio((s) => s.error);
  if (worker !== 'failed') return null;
  const s = studio();
  return (
    <ErrorBanner
      code="runtime.worker_failed"
      testId="worker-failed"
      detail={error && error.code !== 'runtime.worker_failed' ? error.code : undefined}
      onRetry={() => restartStudio(s)}
      retryLabel="Thử lại"
    />
  );
}

/** Danh sách servo gọn: tối đa 6 tên, phần còn lại ghi số. */
export function motorList(raw: string | readonly unknown[]): string {
  const names = (typeof raw === 'string' ? raw.split(',') : raw)
    .filter((x): x is string => typeof x === 'string')
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
  const MAX = 6;
  if (names.length <= MAX) return names.join(', ');
  return `${names.length} servo: ${names.slice(0, MAX).join(', ')} và ${names.length - MAX} servo khác`;
}

function SessionAlerts() {
  const error = useStudio((s) => s.error);
  const worker = useStudio((s) => s.worker);
  const session = useStudio((s) => s.session);
  const incomplete = useStudio((s) => s.estopIncomplete);
  const hold = useStudio((s) => s.hold);
  const unplug = useStudio((s) => s.unplugPower);
  const arms = useStudio((s) => s.arms);
  const devices = useStudio((s) => s.devices);
  const [resetFailed, setResetFailed] = useState(false);
  const [asking, setAsking] = useState(false);
  const unpluggedRef = useRef<HTMLButtonElement>(null);
  const unpluggable = unpluggableRoles({
    worker,
    session,
    estopIncomplete: incomplete,
    unplugPower: unplug,
    arms,
  });
  const carried = isCarriedOver({
    worker,
    session,
    estopIncomplete: incomplete,
    unplugPower: unplug,
  });
  const s = studio();
  // Tên khớp kèm lỗi: `motor` (một khớp), `motors` (danh sách, ví dụ khớp min = max khi calibrate) hoặc `joint`
  // (khớp có cặp servo lệch, `hal.pair_mismatch`).
  // `motors` có thể là mảng hoặc chuỗi nối bằng dấu phẩy (`hal.torque_on` khi nạp calibration lúc servo giữ lực):
  // tách rồi nối ", " để dòng xuống được; dài quá thì rút gọn.
  const rawDetail: unknown =
    error?.detail?.['motor'] ?? error?.detail?.['motors'] ?? error?.detail?.['joint'];
  const detail =
    Array.isArray(rawDetail) || (typeof rawDetail === 'string' && rawDetail.includes(','))
      ? motorList(rawDetail as string | readonly unknown[])
      : rawDetail;

  useEffect(() => {
    if (incomplete === null && unplug === null) setResetFailed(false);
  }, [incomplete, unplug]);
  // Hết được tự xác nhận (tay vừa nối, phiên đổi) thì đóng hộp; không tự mở lại khi được lại.
  const canUnplug = unpluggable !== null;
  useEffect(() => {
    if (!canUnplug) setAsking(false);
  }, [canUnplug]);

  const reset = () => {
    void s.reset().then((ok) => {
      const snap = s.getSnapshot();
      setResetFailed(!ok && (snap.estopIncomplete !== null || snap.unplugPower !== null));
    });
  };

  const unplugProps: UnplugBannerProps = {
    carried,
    resetFailed,
    onReset: reset,
    canReset: worker === 'ready',
    onUnplugged: unpluggable ? () => setAsking(true) : undefined,
    unpluggedRef,
  };
  // Hộp xác nhận chỉ còn khi vẫn được tự xác nhận (tay vừa nối, phiên đổi thì đóng).
  const confirm =
    asking && unpluggable ? (
      <UnplugConfirmDialog
        roles={unpluggable}
        onConfirm={() => {
          setAsking(false);
          if (s.confirmUnplugged()) document.getElementById('noi-dung')?.focus();
        }}
        onCancel={() => {
          setAsking(false);
          unpluggedRef.current?.focus();
        }}
      />
    ) : null;

  if (incomplete !== null) {
    return (
      <>
        <EstopIncompleteBanner incomplete={incomplete} {...unplugProps} />
        {confirm}
      </>
    );
  }

  if (unplug !== null) {
    return (
      <>
        <UnplugPowerBanner unplug={unplug} {...unplugProps} />
        {confirm}
      </>
    );
  }

  return (
    <>
      {session === 'estopping' ? (
        <div className="banner banner-warning" role="status" data-testid="estopping">
          <div className="banner-body">
            <p className="banner-title">Đang dừng khẩn…</p>
            <p className="banner-hint">
              Đang tắt torque và đọc lại từng servo. Mọi điều khiển bị khoá cho tới khi xong.
            </p>
          </div>
        </div>
      ) : null}
      {session === 'estopped' ? (
        <ErrorBanner code="runtime.estop" onRetry={() => void s.reset()} retryLabel="Đặt lại">
          <EstopServoReport devices={devices} />
        </ErrorBanner>
      ) : null}
      {session === 'fault' ? (
        <ErrorBanner
          code={error?.code ?? 'runtime.handler_failed'}
          text={error ? errorTextOf(error) : undefined}
          detail={typeof detail === 'string' ? detail : undefined}
          onRetry={() => void s.reset()}
          retryLabel="Đặt lại"
        >
          {hold ? <HoldCountdown hold={hold} /> : null}
        </ErrorBanner>
      ) : null}
      {/* Worker lỗi: WorkerAlert đã báo kèm nút Thử lại. */}
      {error && session !== 'fault' && worker !== 'failed' ? (
        <ErrorBanner
          code={error.code}
          text={errorTextOf(error)}
          detail={typeof detail === 'string' ? detail : undefined}
          onDismiss={() => s.dismissError()}
        />
      ) : null}
    </>
  );
}
