// SPDX-License-Identifier: Apache-2.0
// Chạy bridge Python thật (`services/policy-bridge`) trên 127.0.0.1 cho test tích hợp (chỉ Node, không vào bundle
// trình duyệt). Python lấy từ biến BRIDGE_PYTHON, mặc định `.venv/bin/python` ở gốc repo; không có thì
// `HAVE_BRIDGE_PYTHON` là false để test bỏ qua và in lý do.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '../../../..');

/** Đường dẫn Python có các gói của bridge. */
export const BRIDGE_PYTHON = process.env['BRIDGE_PYTHON'] ?? join(ROOT, '.venv/bin/python');
export const HAVE_BRIDGE_PYTHON = existsSync(BRIDGE_PYTHON);

/** Một tiến trình bridge đang chạy. */
export interface PythonBridge {
  readonly proc: ChildProcess;
  readonly port: number;
  /** Toàn bộ stderr tới lúc gọi (log của bridge). */
  readonly stderr: () => string;
}

/** Thư mục tạm chứa file khoá (quyền 0600); `cleanup` xoá. */
export function writeKeyFile(key: string): {
  readonly file: string;
  readonly cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'faibotic-bridge-'));
  const file = join(dir, 'bridge.key');
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Chạy `python -m policy_bridge serve` với `args` thêm; `port` 0 thì chọn cổng trống. */
export function startPythonBridge(
  keyFile: string,
  args: readonly string[] = [],
  port = 0,
): Promise<PythonBridge> {
  const proc = spawn(
    BRIDGE_PYTHON,
    [
      '-m',
      'policy_bridge',
      'serve',
      '--key-file',
      keyFile,
      '--port',
      String(port),
      '--print-port',
      ...args,
    ],
    { env: { ...process.env, PYTHONPATH: join(ROOT, 'services/policy-bridge/src') } },
  );
  let err = '';
  proc.stderr.on('data', (d: Buffer) => (err += d.toString()));
  return new Promise((resolve, reject) => {
    let out = '';
    proc.stdout.on('data', (d: Buffer) => {
      out += d.toString();
      const m = /PORT (\d+)/.exec(out);
      if (m?.[1] !== undefined) resolve({ proc, port: Number(m[1]), stderr: () => err });
    });
    proc.on('exit', (code) => {
      reject(new Error(`bridge thoát sớm (${String(code)}): ${err}`));
    });
  });
}

/** Dừng bridge và chờ tiến trình thoát. */
export function stopPythonBridge(
  b: PythonBridge,
  signal: NodeJS.Signals = 'SIGTERM',
): Promise<void> {
  return new Promise((resolve) => {
    if (b.proc.exitCode !== null || b.proc.signalCode !== null) {
      resolve();
      return;
    }
    b.proc.once('exit', () => {
      resolve();
    });
    b.proc.kill(signal);
  });
}
