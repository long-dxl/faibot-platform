// SPDX-License-Identifier: Apache-2.0
/// <reference types="node" />
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-nocheck -- công cụ chạy tay một lần, nạp mã gốc không kiểu
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
// Sinh golden từ mã F012 gốc để chứng minh việc tách gói không đổi thuật toán.
// Math.sin/cos/atan/atan2/acos được thay bằng DMath (port fdlibm, src/detmath.ts) trước khi nạp mã gốc:
// Math.* của V8 lệch 1 ulp giữa Mac ARM và Linux x86 nên golden sinh bằng Math.* chỉ đúng trên máy sinh ra nó.
// Với DMath, golden giống nhau trên mọi máy (đã chạy lại trên macOS Apple Silicon và Linux x64, cùng tệp).
// Dùng (Node ≥ 23, chạy được .ts):
//   git -C <repo web> show 3cb1bf1:src/components/sim/sim-core.ts   > /tmp/f012/sim-core.ts
//   git -C <repo web> show 3cb1bf1:src/components/sim/so101-model.ts > /tmp/f012/so101-model.ts
//   node packages/kinematics/test/golden/gen-f012-golden.ts /tmp/f012/sim-core.ts
//   pnpm prettier --write packages/kinematics/test/golden packages/sim/test/golden
// Ghi: packages/kinematics/test/golden/f012-golden.json (FK, IK, HOME) và
//      packages/sim/test/golden/f012-tabletop.json (Tự xếp seed 1–3).
import { mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { DMath } from '../../src/detmath.ts';

for (const k of ['sin', 'cos', 'atan', 'atan2', 'acos']) Math[k] = DMath[k];

const src = process.argv[2];
if (!src) throw new Error('thiếu đường dẫn sim-core.ts');
const m = await import(pathToFileURL(resolve(src)).href);

const rnd = m.mulberry32(7);
let q = new m.Sim(1).q.slice();
const ik = [];
for (let i = 0; i < 200; i++) {
  const target = [(rnd() - 0.3) * 0.9, (rnd() - 0.5) * 1.0, rnd() * 0.5];
  const pitch = ((rnd() * 140 - 30) * Math.PI) / 180;
  q = m.ikFrame(q, target, pitch);
  if (i % 10 === 9) ik.push(q.slice());
}

const auto = [];
for (const seed of [1, 2, 3]) {
  const sim = new m.Sim(seed);
  sim.startAuto();
  const frames = [];
  for (let n = 0; n < 900; n++) {
    sim.step(1 / 60);
    if (n % 90 === 89)
      frames.push({ q: sim.q.slice(), cubes: sim.cubes.map((c) => [...c.p, ...c.q]) });
  }
  auto.push({ seed, frames, inBox: sim.inBoxCount });
}

const fk = m.fk([0.1, -0.2, 0.3, -0.4, 0.5, 0.6]).map((p) => [...p.p, ...p.q]);
const source =
  'web@3cb1bf1 src/components/sim/sim-core.ts, Math.sin/cos/atan/atan2/acos = DMath (fdlibm)';
const here = import.meta.dirname;
writeFileSync(
  resolve(here, 'f012-golden.json'),
  JSON.stringify({ source, HOLD_PCT: m.HOLD_PCT, HOME: m.HOME, fk, ik }) + '\n',
);
const simDir = resolve(here, '../../../sim/test/golden');
mkdirSync(simDir, { recursive: true });
writeFileSync(resolve(simDir, 'f012-tabletop.json'), JSON.stringify({ source, auto }) + '\n');
