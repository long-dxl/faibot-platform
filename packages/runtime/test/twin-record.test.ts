// SPDX-License-Identifier: Apache-2.0
// WP-209 trên twin: ghi qua cổng ghi (recorder giả) trên đường thật runtime ↔ HAL SO-101 ↔ StsBus ↔
// VirtualStsBus, 30 Hz, 2% lần SYNC_READ mất gói ở cả hai tay, timer trễ kiểu worker. T2.1, T2.3, T2.8 chạy
// lại khi đang `record`: không watchdog, goal trong biên và trong giới hạn bước, đủ mẫu mỗi tick.
import { RECORD_HELD } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { createRecordLinkPair, FakeRecorder } from '../src/testing/index.ts';
import { MAP, MOTORS, SYNC_READ, checkGoals, connectTwin, twin } from './twin-rig.ts';

const LOSS = 0.02;
const PER_REPLY = 1 - Math.pow(1 - LOSS, 1 / 6);

describe('record trên twin', () => {
  for (const seed of [1, 2]) {
    it(`seed ${seed}: 3 episode × 60 s, 2% lần đọc mất gói → đủ mẫu, held khớp, T2.1/T2.3/T2.8 đạt`, async () => {
      const link = createRecordLinkPair();
      const fault = [{ kind: 'drop' as const, probability: PER_REPLY, instruction: SYNC_READ }];
      const s = twin({
        seed,
        jitter: true,
        bus: { leader: { faults: fault }, follower: { faults: fault } },
        recordLink: link.runtime,
      });
      const recorder = new FakeRecorder({ clock: s.clock, port: link.recorder });
      await connectTwin(s);
      await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
      const opened = await s.clock.drive(
        s.rt.openDataset({ repoId: 'lab/twin', fps: 30, cameras: [] }),
      );
      expect(opened.phase).toBe('ready');
      const tickStart = s.events['runtime.tick'].length;
      for (let k = 0; k < 3; k++) {
        await s.clock.drive(s.rt.startRecord({ task: `gắp ${k}` }));
        await s.clock.runFor(60_000);
        await s.clock.drive(s.rt.stopRecord());
      }
      const state = await s.rt.getState();
      await s.clock.drive(s.rt.stop());
      recorder.close();

      expect(state).toBe('teleop');
      expect(recorder.discarded).toEqual([]);
      expect(recorder.episodes).toHaveLength(3);
      let held = 0;
      let total = 0;
      for (const ep of recorder.episodes) {
        expect(ep.joinErrors).toBe(0);
        expect(ep.samples.length).toBeGreaterThanOrEqual(1795);
        for (let i = 1; i < ep.samples.length; i++) {
          expect(ep.samples[i]!.tick).toBe(ep.samples[i - 1]!.tick + 1);
        }
        held += ep.samples.filter((x) => x.held !== 0).length;
        total += ep.samples.length;
        // mẫu held state dùng lại số đọc trước
        for (let i = 1; i < ep.samples.length; i++) {
          if (ep.samples[i]!.held & RECORD_HELD.STATE) {
            expect([...ep.samples[i]!.state]).toEqual([...ep.samples[i - 1]!.state]);
          }
        }
        expect(ep.samples.every((x) => x.state.every(Number.isFinite))).toBe(true);
        expect(ep.samples.every((x) => x.action.every(Number.isFinite))).toBe(true);
      }
      const wd = s.events['runtime.error'].filter((e) => e.payload.code === 'runtime.watchdog');
      const g = checkGoals(s);
      const st = s.events['runtime.tick'].slice(tickStart).map((e) => e.payload);
      const hz = st.reduce((x, t) => x + t.hz, 0) / st.length;
      console.info(
        `twin record seed ${seed}: ${total} mẫu, ${held} held (${((100 * held) / total).toFixed(2)}%), ` +
          `watchdog ${wd.length}, ngoài biên ${g.out}, vượt bước ${g.over}, hz TB ${hz.toFixed(3)}`,
      );
      expect(MOTORS).toHaveLength(6);
      expect(wd).toEqual([]);
      expect(g.out).toBe(0);
      expect(g.over).toBe(0);
      expect(hz).toBeGreaterThan(29.7);
      expect(held / total).toBeGreaterThan(0.01);
      expect(held / total).toBeLessThan(0.08);
    }, 300_000);
  }
});
