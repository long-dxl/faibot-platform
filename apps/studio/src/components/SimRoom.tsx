// SPDX-License-Identifier: Apache-2.0
// Bố cục kiểu phòng mô phỏng cho Teleop và Chạy: cảnh 3D chiếm khung, panel trạng thái mờ chữ mono ở góc trên,
// khung camera nhỏ ở góc dưới (chuyển nhanh giữa các camera đã thêm), thanh điều khiển ở giữa dưới kèm gợi ý phím.
// Số trong panel lấy từ runtime (tick vòng lặp, trạng thái tay, phiên); số nào runtime chưa có thì ẩn, không đoán.
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Link } from '../app/router.tsx';
import { cameras, type CameraEntry } from '../camera/pipeline.ts';
import { fmt } from '../i18n/ui.vi.ts';
import { estopView } from './estop-state.ts';
import { useStudio } from '../runtime/use-studio.ts';

/** Gợi ý phím ở thanh điều khiển. */
export interface KeyHint {
  readonly keys: readonly string[];
  readonly label: string;
}

const ESTOP_HINT: KeyHint = { keys: ['Shift', 'Esc'], label: 'Dừng khẩn' };

/** Panel trạng thái: armed, driver, tần số vòng, % real time, E-stop. */
export function StatusPanel({ targetHz }: { readonly targetHz: number }) {
  const follower = useStudio((s) => s.arms.follower);
  const session = useStudio((s) => s.session);
  const last = useStudio((s) => s.ticks.at(-1));
  const live =
    session === 'teleop' || session === 'record' || session === 'rollout' ? last : undefined;
  const worker = useStudio((s) => s.worker);
  const incomplete = useStudio((s) => s.estopIncomplete);
  const unplug = useStudio((s) => s.unplugPower);
  const estop = estopView({ worker, session, incomplete, unplug });
  return (
    <dl className="sim-status" data-testid="sim-status" aria-label="Trạng thái robot">
      {follower ? (
        <>
          <div>
            <dt>armed</dt>
            <dd data-testid="sim-armed" data-on={follower.torque || undefined}>
              {follower.torque ? 'có lực giữ' : 'đã nhả'}
            </dd>
          </div>
          <div>
            <dt>driver</dt>
            <dd>{follower.source === 'fake' ? 'robot ảo' : 'USB serial'}</dd>
          </div>
        </>
      ) : null}
      {live ? (
        <>
          <div>
            <dt>vòng</dt>
            <dd data-testid="sim-hz">{fmt(live.hz)} Hz</dd>
          </div>
          <div>
            <dt>real time</dt>
            <dd data-testid="sim-rt">{fmt((live.hz / targetHz) * 100, 0)} %</dd>
          </div>
        </>
      ) : null}
      <div>
        <dt>E-stop</dt>
        <dd data-testid="sim-estop" data-tone={estop.tone}>
          {estop.label}
        </dd>
      </div>
    </dl>
  );
}

function useCameraList(): readonly CameraEntry[] {
  const p = cameras();
  return useSyncExternalStore(p.subscribe, p.getSnapshot, p.getSnapshot).cameras;
}

function CameraView({ cam }: { readonly cam: CameraEntry }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    return cameras().attachPreview(cam.name, el);
  }, [cam.name]);
  return (
    <canvas ref={ref} width={640} height={480} role="img" aria-label={`Hình camera ${cam.name}`} />
  );
}

/**
 * Khung camera nhỏ ở góc: các camera đã thêm ở màn Thiết bị (đầu, hai cổ tay…), bấm tên để chuyển. `paused`
 * (lý do) thì gỡ xem trước khỏi camera.worker: vẽ xem trước tranh GPU và luồng với ảnh của policy, làm tự kiểm
 * p95 vượt ngưỡng và rollout chờ ảnh quá hạn trên máy yếu. Bật lại thì gắn canvas mới.
 */
export function CameraDock({ paused }: { readonly paused?: string | undefined }) {
  const list = useCameraList();
  const [pick, setPick] = useState<string | null>(null);
  const cam = list.find((c) => c.name === pick) ?? list[0];
  return (
    <section className="sim-cam" aria-label="Camera" data-testid="sim-cam">
      {cam ? (
        <>
          {paused === undefined ? (
            <div className="sim-cam-frame" key={cam.name}>
              <CameraView cam={cam} />
            </div>
          ) : (
            <p className="sim-cam-frame sim-cam-paused" data-testid="sim-cam-paused">
              {paused}
            </p>
          )}
          {list.length > 1 ? (
            <div className="sim-cam-tabs" role="group" aria-label="Chọn camera">
              {list.map((c) => (
                <button
                  key={c.name}
                  type="button"
                  className="sim-cam-tab mono"
                  aria-pressed={c.name === cam.name}
                  onClick={() => setPick(c.name)}
                >
                  {c.name}
                </button>
              ))}
            </div>
          ) : (
            <p className="sim-cam-name mono">{cam.name}</p>
          )}
        </>
      ) : (
        <p className="sim-cam-empty">
          Chưa có camera. <Link to="/thiet-bi">Thêm ở màn Thiết bị</Link>
        </p>
      )}
    </section>
  );
}

/** Phòng mô phỏng: cảnh, panel trạng thái, camera, thanh điều khiển. */
export function SimRoom({
  scene,
  controls,
  hints = [],
  targetHz,
  label,
  cameraPaused,
}: {
  readonly scene: ReactNode;
  readonly controls: ReactNode;
  readonly hints?: readonly KeyHint[];
  readonly targetHz: number;
  readonly label: string;
  /** Lý do tạm ẩn xem trước camera; không có thì xem trước chạy. */
  readonly cameraPaused?: string | undefined;
}) {
  return (
    <section className="simroom" aria-label={label} data-testid="simroom">
      <div className="simroom-scene">{scene}</div>
      <StatusPanel targetHz={targetHz} />
      <CameraDock paused={cameraPaused} />
      <div className="simroom-bar">
        <div className="simroom-controls">{controls}</div>
        <ul className="key-hints" aria-label="Phím tắt">
          {[...hints, ESTOP_HINT].map((h) => (
            <li key={h.label}>
              {h.keys.map((k, i) => (
                <span key={k}>
                  {i > 0 ? ' + ' : null}
                  <kbd>{k}</kbd>
                </span>
              ))}{' '}
              {h.label}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
