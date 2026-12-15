// SPDX-License-Identifier: Apache-2.0
// Màn Teleop: leader điều khiển follower qua runtime (C5 `startTeleop`), twin 3D của follower, bảng khớp
// leader/follower, đồ thị tần số và jitter. Nút Dừng khẩn luôn ở thanh trên (dính đầu trang) và Shift+Esc.
// Follower Faibot M1: một leader SO-101 lái tay trái, tay phải hoặc hai tay đối xứng qua bảng ghép một phần (PLAN
// 3.15 mục C.4); khớp ngoài bảng giữ yên, lift khoá.
import type { ArmDescription, JointMap } from '@faibotic/contracts';
import { lazy, Suspense, useState, type Ref } from 'react';
import { M1ModePicker } from '../components/M1ModePicker.tsx';
import { M1LiteModePicker, M1LitePanel, modeBlocked } from '../components/M1LitePanel.tsx';
import { M1LiteTwinPush, M1LiteTwinStandIn } from '../twin/M1LiteTwinStandIn.tsx';
import { isM1Lite, keyOf, m1LiteMap, M1_LITE_MODE_LABEL } from '../runtime/m1lite.ts';
import { useM1LiteChoice } from '../runtime/m1lite-mode.ts';
import type { Screen } from '../app/routes.ts';
import { NeedArm } from '../components/NeedArm.tsx';
import { PageHead } from '../components/PageHead.tsx';
import { RateChart } from '../components/RateChart.tsx';
import { SimRoom, type KeyHint } from '../components/SimRoom.tsx';
import { BreakName } from '../components/BreakName.tsx';
import { LOCKED_LABEL, UNCALIBRATED_LABEL } from '../components/ServoTable.tsx';
import { TwinControls } from '../components/TwinControls.tsx';
import { ENTRY_RELEASE_NOTE, fmt } from '../i18n/ui.vi.ts';
import { M1_MAPS, M1_MODE_LABEL, SO101_MAP, TELEOP_FPS } from '../runtime/joint-map.ts';
import { useM1TeleopMode } from '../runtime/teleop-mode.ts';
import { MOTORS } from '../runtime/motors.ts';
import { jointUnit } from '../runtime/robots.ts';
import { studio, useStudio } from '../runtime/use-studio.ts';

const TwinView = lazy(() => import('../twin/TwinView.tsx').then((m) => ({ default: m.TwinView })));
const M1TwinView = lazy(() =>
  import('../twin/M1TwinView.tsx').then((m) => ({ default: m.M1TwinView })),
);

const FPS = TELEOP_FPS;

/** Bản gọn không leader: lái bằng bàn phím khi giữ phím (M1LitePanel ghi đủ bảng phím). */
const LITE_HINTS: readonly KeyHint[] = [
  { keys: ['Giữ phím'], label: 'tay, đế, lift chỉ chạy khi giữ' },
];

export { SO101_MAP };

/**
 * Bảng khớp của follower có mô tả (M1): mỗi khớp follower một dòng, cột leader là khớp leader đang lái nó theo bảng
 * ghép (trống khi khớp giữ yên); khớp khoá hiện "Khoá" và "chưa hiệu chuẩn", không có nút mở.
 */
function DeviceJointTable({
  desc,
  map,
}: {
  readonly desc: ArmDescription;
  readonly map: JointMap;
}) {
  const follower = useStudio((s) => s.joints.follower);
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label="Vị trí khớp">
      <table className="data data-compact" data-testid="teleop-joints">
        <caption className="sr-only">Vị trí khớp follower và khớp leader lái nó</caption>
        <thead>
          <tr>
            <th scope="col">Khớp</th>
            <th scope="col">Leader lái</th>
            <th scope="col" className="num">
              Follower
            </th>
          </tr>
        </thead>
        <tbody>
          {desc.joints.map((j) => {
            const rule = map.rules.find((r) => r.follower === j.name);
            const key = keyOf(j);
            const f = follower?.values[key];
            const unit = jointUnitOf(j);
            const motion = map.motion?.includes(j.name) === true;
            // Bản gọn: trục đế không có trong `motion` là đế khoá (plugin chưa khai trần).
            const locked = j.locked === true || (j.command === 'velocity' && !motion);
            return (
              <tr
                key={j.name}
                data-joint={j.name}
                data-driven={rule ? 'yes' : motion ? 'motion' : 'no'}
              >
                <th scope="row" className="mono">
                  <BreakName name={j.name} />
                </th>
                <td data-testid={`driver-${j.name}`}>
                  {locked ? (
                    <>
                      <span className="level level-warn">{LOCKED_LABEL}</span>{' '}
                      <span className="muted">{UNCALIBRATED_LABEL}</span>
                    </>
                  ) : rule ? (
                    <>
                      <span className="mono">
                        <BreakName name={rule.leader} />
                      </span>
                      {rule.scale < 0 ? ' (đảo)' : ''}
                      {rule.leaderArm === 'second' ? ' (leader 2)' : ''}
                    </>
                  ) : motion ? (
                    <span>Bàn phím, gamepad</span>
                  ) : (
                    <span className="muted">Giữ yên</span>
                  )}
                </td>
                <td
                  className="num"
                  data-testid={`follower-${j.name}`}
                  data-value={f === undefined ? undefined : f}
                >
                  {f === undefined ? '–' : `${fmt(f)}${unit}`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Đơn vị hiển thị theo khoá: vận tốc đế, độ cao lift theo mm, còn lại theo `norm`. */
function jointUnitOf(j: ArmDescription['joints'][number]): string {
  const key = keyOf(j);
  if (key === 'theta.vel') return '°/s';
  if (key.endsWith('.vel')) return ' m/s';
  if (key.endsWith('.height_mm')) return ' mm';
  return jointUnit(j);
}

function JointTable() {
  const leader = useStudio((s) => s.joints.leader);
  const follower = useStudio((s) => s.joints.follower);
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label="Vị trí khớp">
      <table className="data" data-testid="teleop-joints">
        <caption className="sr-only">Vị trí khớp leader và follower, đơn vị LeRobot</caption>
        <thead>
          <tr>
            <th scope="col">Khớp</th>
            <th scope="col" className="num">
              Leader
            </th>
            <th scope="col" className="num">
              Follower
            </th>
            <th scope="col" className="num">
              Lệch
            </th>
          </tr>
        </thead>
        <tbody>
          {MOTORS.map((m) => {
            const l = leader?.values[`${m}.pos`];
            const f = follower?.values[`${m}.pos`];
            const unit = m === 'gripper' ? '%' : '°';
            return (
              <tr key={m}>
                <th scope="row" className="mono">
                  {m}
                </th>
                <td className="num" data-testid={`leader-${m}`}>
                  {l === undefined ? '–' : `${fmt(l)}${unit}`}
                </td>
                <td className="num" data-testid={`follower-${m}`}>
                  {f === undefined ? '–' : `${fmt(f)}${unit}`}
                </td>
                <td className="num">
                  {l === undefined || f === undefined ? '–' : `${fmt(Math.abs(l - f))}${unit}`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function TeleopScreen({
  screen,
  headingRef,
}: {
  readonly screen: Screen;
  readonly headingRef?: Ref<HTMLHeadingElement> | undefined;
}) {
  const arms = useStudio((s) => s.arms);
  const session = useStudio((s) => s.session);
  const ticks = useStudio((s) => s.ticks);
  const desc = useStudio((s) => s.devices.follower);
  const [busy, setBusy] = useState(false);
  const mode = useM1TeleopMode();
  const lite = useM1LiteChoice();
  const isLite = isM1Lite(arms.follower?.type) && desc !== undefined;
  const leaderOk = arms.leader?.calibrated === true;
  const secondOk = useStudio((s) => s.secondLeader !== null);
  const liteBlocked = isLite ? modeBlocked(lite.mode, leaderOk, secondOk) : null;
  // Bản gọn: chế độ không leader chỉ cần follower đã calibrate.
  const ready = isLite
    ? arms.follower?.calibrated === true
    : leaderOk && arms.follower?.calibrated === true;
  const m1 = arms.follower?.type === 'faibot_m1' && desc !== undefined;
  const map = isLite ? m1LiteMap(desc, lite.mode) : m1 ? M1_MAPS[mode] : SO101_MAP;

  if (!ready) {
    return (
      <>
        <PageHead screen={screen} headingRef={headingRef} />
        <NeedArm screen={screen} />
      </>
    );
  }

  const running = session === 'teleop';
  const toggle = async () => {
    setBusy(true);
    const s = studio();
    try {
      if (running) await s.call('stop', undefined);
      else {
        s.clearTicks();
        await s.call('startTeleop', { map, fps: FPS });
        s.patchArm('follower', { torque: true });
      }
    } catch {
      // Lỗi đã hiện ở banner.
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHead screen={screen} headingRef={headingRef} />
      {m1 ? <M1ModePicker disabled={running || busy} /> : null}
      {isLite ? (
        <M1LiteModePicker disabled={running || busy} leader={leaderOk} second={secondOk} />
      ) : null}
      <p className="muted" role="status" data-testid="teleop-status">
        {running && isLite
          ? `Đang teleop ${FPS} Hz (${M1_LITE_MODE_LABEL[lite.mode].toLowerCase()}). Dừng khẩn: nút đỏ ở trên cùng hoặc Shift+Esc.`
          : running
            ? `Đang teleop ${FPS} Hz${m1 ? ` (${M1_MODE_LABEL[mode].toLowerCase()})` : ''}: follower bám theo leader. Dừng khẩn: nút đỏ ở trên cùng hoặc Shift+Esc.`
            : isLite
              ? `Chọn chế độ lái rồi bấm Bắt đầu teleop. Không leader: tay, đế và lift lái bằng bàn phím hoặc gamepad, chỉ chạy khi giữ phím. Tay không được lái giữ yên. ${ENTRY_RELEASE_NOTE}`
              : m1
                ? `Chọn tay của M1 mà leader sẽ lái. Khớp không được lái giữ yên ở vị trí hiện tại; lift luôn khoá. Đặt leader ở tư thế giống tay được lái rồi bấm Bắt đầu teleop. ${ENTRY_RELEASE_NOTE}`
                : `Đặt hai tay ở tư thế giống nhau rồi bấm Bắt đầu teleop. ${ENTRY_RELEASE_NOTE}`}
      </p>
      <SimRoom
        label="Phòng teleop"
        targetHz={FPS}
        hints={isLite ? LITE_HINTS : []}
        scene={
          <Suspense fallback={<div className="twin card twin-stage">Đang nạp mô hình 3D…</div>}>
            {isLite ? <M1LiteTwinStandIn /> : m1 ? <M1TwinView /> : <TwinView />}
          </Suspense>
        }
        controls={
          <button
            type="button"
            className={running ? 'btn btn-secondary' : 'btn btn-primary'}
            disabled={busy || (!running && (session !== 'idle' || liteBlocked !== null))}
            onClick={() => void toggle()}
          >
            {running ? 'Dừng teleop' : 'Bắt đầu teleop'}
          </button>
        }
      />
      <div className="teleop-grid">
        <div className="teleop-side">
          {isLite ? <M1LitePanel desc={desc} active={running} /> : null}
          <RateChart ticks={ticks} targetHz={FPS} />
          <TwinControls />
          {isLite ? <M1LiteTwinPush /> : null}
          {m1 || isLite ? <DeviceJointTable desc={desc} map={map} /> : <JointTable />}
        </div>
      </div>
    </>
  );
}
