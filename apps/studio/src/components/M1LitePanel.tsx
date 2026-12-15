// SPDX-License-Identifier: Apache-2.0
// Bảng điều khiển Faibot M1 bản gọn ở màn Teleop và màn Ghi: chọn chế độ (không leader, một leader trái/phải/đối
// xứng, hai leader), nguồn lệnh bàn phím và gamepad có deadman (C5 `RuntimeMotionApi`, docs/M1-LITE-lerobot.md mục
// 6.3), trạng thái đế (khoá kèm lý do, không có nút mở) và lift (về gốc), bảng phím hiện trên màn.
import type { ArmDescription, MotionCommand } from '@faibotic/contracts';
import { useEffect, useId, useRef, useState } from 'react';
import { fmt } from '../i18n/ui.vi.ts';
import {
  BASE_LOCK_TEXT,
  JOG_KEYS,
  LIFT_TEXT,
  M1_LITE_MODES,
  M1_LITE_MODE_LABEL,
  armSideOf,
  baseKeyRows,
  keyOf,
  leadersNeeded,
  liftKeyRow,
  m1LiteMotionConfig,
  partsOf,
  stationOf,
  type KeymapRow,
  type M1LiteMode,
} from '../runtime/m1lite.ts';
import { setM1LiteChoice, useM1LiteChoice } from '../runtime/m1lite-mode.ts';
import { MotionInput, PAD, type PadState } from '../runtime/motion-input.ts';
import { studio, useStudio } from '../runtime/use-studio.ts';

/** Hạn sống mỗi lệnh (ms), nhỏ hơn watchdog nguồn 250 ms. */
const TTL_MS = 200;
/** Chu kỳ thăm dò gamepad (ms). */
const PAD_POLL_MS = 20;

/** Phần tử nhập chữ: phím gõ vào đó không phải lệnh lái. */
function typing(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement)
    return true;
  if (!(t instanceof HTMLInputElement)) return false;
  return !['radio', 'checkbox', 'button', 'submit', 'reset', 'range', 'file'].includes(t.type);
}

function readPad(): PadState | null {
  const pads = typeof navigator.getGamepads === 'function' ? navigator.getGamepads() : [];
  const p = [...pads].find((g) => g !== null && g.connected);
  if (!p) return null;
  return { buttons: p.buttons.map((b) => b.pressed), axes: [...p.axes] };
}

/** Chế độ dùng được với số leader đang nối; không được thì lý do. */
export function modeBlocked(mode: M1LiteMode, leader: boolean, second: boolean): string | null {
  const need = leadersNeeded(mode);
  if (need >= 1 && !leader) return 'Cần nối và calibrate một tay leader SO-101 ở màn Thiết bị.';
  if (need === 2 && !second)
    return 'Cần nối leader thứ hai (gói hai leader) ở màn Thiết bị, ô Leader thứ hai.';
  return null;
}

export function M1LiteModePicker({
  disabled,
  leader,
  second,
}: {
  readonly disabled: boolean;
  readonly leader: boolean;
  readonly second: boolean;
}) {
  const { mode } = useM1LiteChoice();
  const id = useId();
  const blocked = modeBlocked(mode, leader, second);
  return (
    <div className="m1lite-mode">
      <fieldset className="segmented teleop-mode" disabled={disabled}>
        <legend>Chế độ lái Faibot M1 bản gọn</legend>
        {M1_LITE_MODES.map((m) => (
          <label key={m}>
            <input
              type="radio"
              name="m1lite-mode"
              value={m}
              checked={mode === m}
              onChange={() => setM1LiteChoice({ mode: m })}
              aria-describedby={blocked && mode === m ? `${id}-blocked` : undefined}
            />
            <span>{M1_LITE_MODE_LABEL[m]}</span>
          </label>
        ))}
      </fieldset>
      {blocked ? (
        <p className="hint hint-warn" id={`${id}-blocked`} data-testid="m1lite-mode-blocked">
          {blocked}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Nối nguồn lệnh với DOM khi phiên đang chạy: phím (bỏ qua khi đang gõ chữ và tổ hợp Ctrl/Alt/Meta), mất tiêu điểm,
 * tab ẩn, gamepad cắm và rút; dừng khẩn thì chốt chờ thả. Trả bộ nguồn lệnh để hiện trạng thái.
 */
function useMotionInput(desc: ArmDescription): MotionInput | null {
  const { mode, side } = useM1LiteChoice();
  const session = useStudio((s) => s.session);
  const [, bump] = useState(0);
  const ref = useRef<MotionInput | null>(null);

  const enable = {
    base: desc.capabilities.base !== undefined,
    lift: desc.capabilities.lift !== undefined,
    jog: mode === 'keys',
  };
  const config = m1LiteMotionConfig(desc, mode, side);
  const padJoints = partsOf(desc)[side].map(keyOf);
  const configKey = JSON.stringify([config, enable, padJoints]);

  // Nguồn lệnh sống suốt lúc bảng còn trên màn (kể cả sau dừng khẩn, để biết khi nào người dùng đã thả hết phím);
  // ngoài phiên runtime bỏ mọi lệnh lái.
  useEffect(() => {
    const s = studio();
    const input = new MotionInput({
      config,
      enable,
      padJoints,
      ttlMs: TTL_MS,
      timers: {
        now: () => performance.timeOrigin + performance.now(),
        every: (ms, fn) => {
          const h = setInterval(fn, ms);
          return () => clearInterval(h);
        },
      },
      send: (c: MotionCommand) => void s.tryCall('setMotionCommand', c),
      onChange: () => bump((n) => n + 1),
    });
    input.syncSeq(s.getSnapshot().motion?.lastSeq);
    ref.current = input;
    bump((n) => n + 1);

    const down = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
      if (input.keyDown(e.key, e.repeat)) e.preventDefault();
    };
    const up = (e: KeyboardEvent) => {
      if (input.keyUp(e.key)) e.preventDefault();
    };
    const blur = () => input.releaseAll();
    const vis = () => {
      if (document.visibilityState === 'hidden') input.releaseAll();
    };
    let poll: ReturnType<typeof setInterval> | null = null;
    const startPoll = () => {
      if (poll !== null) return;
      poll = setInterval(() => {
        if (document.visibilityState === 'hidden') return;
        // Cửa sổ mất focus (alt-tab nhưng tab vẫn hiện): getGamepads() có thể còn trả nút đang giữ; không lái.
        if (!document.hasFocus()) {
          input.releaseAll();
          return;
        }
        const p = readPad();
        if (p === null) input.gamepadGone();
        else input.gamepad(p);
      }, PAD_POLL_MS);
    };
    const padOn = () => startPoll();
    const padOff = () => {
      input.gamepadGone();
      if (readPad() === null && poll !== null) {
        clearInterval(poll);
        poll = null;
      }
    };
    if (readPad() !== null) startPoll();
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    document.addEventListener('visibilitychange', vis);
    window.addEventListener('gamepadconnected', padOn);
    window.addEventListener('gamepaddisconnected', padOff);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
      document.removeEventListener('visibilitychange', vis);
      window.removeEventListener('gamepadconnected', padOn);
      window.removeEventListener('gamepaddisconnected', padOff);
      if (poll !== null) clearInterval(poll);
      input.dispose();
      ref.current = null;
    };
    // Dựng lại khi phiên bắt đầu/kết thúc; đổi cấu hình đi qua effect dưới.
  }, []);

  useEffect(() => {
    const input = ref.current;
    if (input === null) return;
    input.setConfig(config, enable, padJoints);
    void studio().tryCall('setMotionConfig', config);
  }, [configKey]);

  useEffect(() => {
    if (session === 'estopping' || session === 'estopped' || session === 'fault') {
      ref.current?.estop();
    }
  }, [session]);

  return ref.current;
}

function KeyTable({
  rows,
  caption,
}: {
  readonly rows: readonly KeymapRow[];
  readonly caption: string;
}) {
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={caption}>
      <table className="data data-compact keymap" data-testid="m1lite-keymap">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Lệnh</th>
            <th scope="col">Bàn phím</th>
            <th scope="col">Gamepad</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.action}>
              <th scope="row">{r.action}</th>
              <td className="mono">{r.keys}</td>
              <td>{r.pad}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const PAD_ARM = [
  'Cần trái ngang',
  'Cần trái dọc',
  'Cần phải dọc',
  'Cần phải ngang',
  'X / B',
  'LT / RT',
];

/** Bảng phím đang dùng: deadman, đế (khi đã mở), lift, jog khớp tay (không leader). */
export function keymapRows(
  desc: ArmDescription,
  mode: M1LiteMode,
  side: 'left' | 'right',
): KeymapRow[] {
  const rows: KeymapRow[] = [
    { action: 'Deadman', keys: 'Giữ chính phím lệnh', pad: `Giữ LB (nút ${PAD.deadman})` },
  ];
  if (desc.capabilities.base) rows.push(...baseKeyRows());
  if (desc.capabilities.lift) rows.push(liftKeyRow());
  if (mode === 'keys') {
    rows.push({ action: 'Cần điều khiển lái khớp tay', keys: '–', pad: 'Giữ RB cùng LB' });
    const arm = partsOf(desc)[side];
    arm
      .filter((j) => j.locked !== true)
      .slice(0, JOG_KEYS.length)
      .forEach((j, i) => {
        const [a, b] = JOG_KEYS[i]!;
        rows.push({
          action: `${armSideOf(j.name)?.joint ?? j.name} (giảm / tăng)`,
          keys: `${a} / ${b}`,
          pad: PAD_ARM[i] ?? '–',
        });
      });
  }
  return rows;
}

export function M1LitePanel({
  desc,
  active,
}: {
  readonly desc: ArmDescription;
  /** Phiên teleop hoặc ghi đang chạy: nguồn lệnh nghe phím và gamepad. */
  readonly active: boolean;
}) {
  const { mode, side } = useM1LiteChoice();
  const motion = useStudio((s) => s.motion);
  const session = useStudio((s) => s.session);
  // Sau dừng khẩn/lỗi runtime ngừng phát số đọc: không hiện vận tốc cũ như thể đang chạy.
  const stopped = session === 'estopping' || session === 'estopped' || session === 'fault';
  const joints = useStudio((s) => s.joints.follower?.values);
  const input = useMotionInput(desc);
  const [homing, setHoming] = useState(false);
  const id = useId();
  const lift = motion?.lift ?? (desc.capabilities.lift ? 'not_homed' : 'locked');
  const locked = desc.capabilities.base ? (motion?.baseLocked ?? 'no_base') : 'no_base';
  const p = partsOf(desc);
  // Trạm bàn (docs mục 1.3): không có đế, lift; ẩn hẳn thay vì hiện "khoá".
  const mobile = stationOf(desc.type) !== 'tram_ban';
  const height = p.lift ? joints?.[keyOf(p.lift)] : undefined;
  const v = (k: string) => joints?.[k];
  const level = input ? input.speedLevel : 0;
  const levels = m1LiteMotionConfig(desc, mode, side).speedLevels;

  const home = async () => {
    setHoming(true);
    try {
      await studio().call('homeLift', undefined);
    } catch {
      // Lỗi đã hiện ở banner.
    } finally {
      setHoming(false);
    }
  };

  return (
    <section className="card m1lite-panel" aria-labelledby={`${id}-h`} data-testid="m1lite-panel">
      <h2 id={`${id}-h`}>Lái bằng bàn phím và gamepad</h2>
      {input?.awaitingRelease ? (
        <p className="hint hint-warn" role="alert" data-testid="motion-release">
          Đã dừng khẩn: thả hết phím và nút deadman, rồi bấm lại để lái tiếp.
        </p>
      ) : null}
      <p className="muted" role="status" data-testid="motion-status">
        {!active
          ? 'Bắt đầu teleop để lái. Chỉ chạy khi giữ phím (deadman); nhả phím, rời tab hay rút gamepad là dừng ngay.'
          : input?.active.length
            ? `Đang lái bằng ${input.active.map((s) => (s === 'keyboard' ? 'bàn phím' : 'gamepad')).join(' và ')}.`
            : 'Sẵn sàng: giữ phím để lái, nhả là dừng.'}
      </p>
      {mode === 'keys' ? (
        <fieldset className="segmented" disabled={!active && session !== 'idle'}>
          <legend>Tay nhận phím jog</legend>
          {(['left', 'right'] as const).map((s) => (
            <label key={s}>
              <input
                type="radio"
                name="m1lite-jog-side"
                value={s}
                checked={side === s}
                onChange={() => setM1LiteChoice({ side: s })}
              />
              <span>{s === 'left' ? 'Tay trái' : 'Tay phải'}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      {!mobile ? (
        <p className="muted" data-testid="m1lite-station-note">
          Trạm bàn: hai tay và 3 camera, không có đế và lift. Dataset ghi 12 chiều (robot_type
          faibot_m1_lite_tram_ban).
        </p>
      ) : null}
      {mobile ? (
        <dl className="facts m1lite-facts">
          <div data-testid="base-state" data-locked={locked === false ? 'no' : locked}>
            <dt>Đế</dt>
            <dd>
              {locked === false ? (
                <>
                  <span className="level level-ok">Đế mở</span>{' '}
                  <span className="muted">
                    mức {level + 1}/{levels.length}
                    {motion?.ceiling
                      ? `, trần ${fmt(motion.ceiling.linearMps)} m/s, ${fmt(motion.ceiling.angularDps)}°/s`
                      : ''}
                  </span>
                </>
              ) : (
                <>
                  <span className="level level-warn" data-testid="base-locked">
                    Đế khoá
                  </span>{' '}
                  <span data-testid="base-locked-reason">{BASE_LOCK_TEXT[locked]}</span>
                </>
              )}
            </dd>
          </div>
          <div>
            <dt>Vận tốc đế</dt>
            <dd
              className="mono"
              data-testid="base-velocity"
              data-x={stopped ? 0 : (v('x.vel') ?? 0)}
              data-stale={stopped ? 'yes' : 'no'}
            >
              {stopped
                ? 'Đã dừng'
                : [
                    ['tiến', 'x.vel', 'm/s'],
                    ['ngang', 'y.vel', 'm/s'],
                    ['quay', 'theta.vel', '°/s'],
                  ]
                    .map(([n, k, u]) => `${n} ${fmt(v(k!) ?? 0)} ${u}`)
                    .join(' · ')}
            </dd>
          </div>
          <div data-testid="lift-state" data-lift={lift}>
            <dt>Lift</dt>
            <dd>
              <span className={`level level-${lift === 'ready' ? 'ok' : 'warn'}`}>
                {lift === 'ready'
                  ? 'Đã về gốc'
                  : lift === 'homing'
                    ? 'Đang về gốc'
                    : lift === 'not_homed'
                      ? 'Chưa về gốc'
                      : lift === 'locked'
                        ? 'Khoá'
                        : 'Không có'}
              </span>{' '}
              <span className="muted">
                {LIFT_TEXT[lift]}
                {height !== undefined && lift === 'ready' ? ` Độ cao ${fmt(height)} mm.` : ''}
              </span>
            </dd>
          </div>
        </dl>
      ) : null}
      {desc.capabilities.lift ? (
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={homing || lift === 'homing' || session !== 'teleop'}
            onClick={() => void home()}
          >
            Về gốc lift
          </button>
        </div>
      ) : null}
      {desc.capabilities.lift && session === 'idle' ? (
        <p className="hint" data-testid="lift-home-hint">
          Về gốc lift sau khi bấm Bắt đầu teleop. Ngoài phiên Platform không đọc vị trí lift, nên
          gốc lấy lúc rảnh sẽ mất ngay khi vào phiên.
        </p>
      ) : null}
      <KeyTable rows={keymapRows(desc, mode, side)} caption="Bảng phím đang dùng" />
      <p className="hint">
        Một bảng phím duy nhất theo LeKiwi; không có phím thoát. Dừng khẩn: nút đỏ trên cùng hoặc
        Shift+Esc.
      </p>
    </section>
  );
}
