// SPDX-License-Identifier: Apache-2.0
// `pnpm vbus:serve`: mở VirtualStsBus (đồng hồ thật) sau một pty để LeRobot Python (FeetechMotorsBus,
// pyserial) nói chuyện với bus ảo như với cổng USB thật. Pty do pty_relay.py mở (Python thư viện chuẩn).
// In một dòng `VBUS_PTY=<đường dẫn>` khi sẵn sàng. Tham số:
//   --scenario <file.json>  kịch bản calibrate (CalibrationScenario)
//   --python <lệnh>         Python để chạy relay (mặc định $COMPAT_PYTHON hoặc python3)
//   --log <file.jsonl>      ghi byte trên dây (mỗi dòng một WireRecord)
//   --init <file.json>      trạng thái thanh ghi đầu (`{ "servos": RegisterInit }`), ghi cả vào bản lưu EEPROM
//   --dump <file.json>      khi dừng (SIGTERM/SIGINT), ghi ảnh chụp bộ nhớ mọi servo (`snapshotRegisters`)
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { RealClock } from '../src/clock.ts';
import { VirtualStsBus } from '../src/vbus/bus.ts';
import { applyPose, scenarioDriver, type CalibrationScenario } from '../src/vbus/scenario.ts';
import { applyRegisters, snapshotRegisters, type RegisterInit } from '../src/vbus/state.ts';

const { values } = parseArgs({
  options: {
    scenario: { type: 'string' },
    python: { type: 'string' },
    log: { type: 'string' },
    init: { type: 'string' },
    dump: { type: 'string' },
  },
});

const scenario = values.scenario
  ? (JSON.parse(readFileSync(values.scenario, 'utf8')) as CalibrationScenario)
  : null;
const driver = scenario ? scenarioDriver(scenario) : null;
const bus = new VirtualStsBus({
  clock: new RealClock(),
  ...(driver ? { onRequest: driver.onRequest } : {}),
});
if (scenario) applyPose(bus, scenario.start);
if (values.init) {
  const init = JSON.parse(readFileSync(values.init, 'utf8')) as { servos: RegisterInit };
  applyRegisters(bus, init.servos);
}

const python = values.python ?? process.env['COMPAT_PYTHON'] ?? 'python3';
const relay = spawn(python, ['-I', join(dirname(fileURLToPath(import.meta.url)), 'pty_relay.py')], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

let logged = 0;
const flushLog = () => {
  if (!values.log) return;
  for (; logged < bus.wire.length; logged++) {
    appendFileSync(values.log, JSON.stringify(bus.wire[logged]) + '\n');
  }
};

/** Đẩy byte bus ảo đã sẵn sàng sang pty; hẹn lần kế khi còn byte chờ. */
let timer: ReturnType<typeof setTimeout> | null = null;
const pump = () => {
  timer = null;
  const out = bus.hostRead(4096);
  if (out.length > 0) relay.stdin.write(out);
  flushLog();
  if (bus.hasPending) timer = setTimeout(pump, 0.2);
};

relay.stdout.on('data', (chunk: Buffer) => {
  bus.hostWrite(new Uint8Array(chunk));
  timer ??= setTimeout(pump, 0.2);
});

let ready = false;
relay.stderr.on('data', (chunk: Buffer) => {
  const text = chunk.toString('utf8');
  const m = /^PTY (\S+)/m.exec(text);
  if (!ready && m) {
    ready = true;
    process.stdout.write(`VBUS_PTY=${m[1]}\n`);
  } else {
    process.stderr.write(text);
  }
});

relay.on('exit', (code) => process.exit(code ?? 0));
const stop = () => {
  flushLog();
  if (values.dump) writeFileSync(values.dump, JSON.stringify(snapshotRegisters(bus)) + '\n');
  relay.kill();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
