// SPDX-License-Identifier: Apache-2.0
// Đo cho TD.2 và TD.3: danh sách tiến trình bằng `ps` (Linux, macOS) để tìm tiến trình mới không thuộc Chrome, và
// dung lượng kho của trang (`navigator.storage.estimate().usage`).
import { execFile, execFileSync } from 'node:child_process';
import type { Page } from '@playwright/test';

export interface Proc {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly args: string;
}

const PS_ARGS = ['-A', '-o', 'pid=,ppid=,uid=,args='];

/** Mọi tiến trình trên máy, theo `ps -A`. */
export function psList(): Map<number, Proc> {
  return parsePs(execFileSync('ps', PS_ARGS, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
}

/**
 * Lấy mẫu `ps` định kỳ (mặc định 500 ms, không chặn vòng sự kiện của test) để bắt cả tiến trình sống ngắn mà một
 * lần chụp cuối bỏ lọt. `stop()` trả hợp các mẫu (tiến trình gặp lần đầu giữ thông tin lần đầu) cộng một lần chụp
 * cuối, dùng làm danh sách "sau" cho `diffProcs`.
 */
export function sampleProcs(intervalMs = 500): {
  stop(): Promise<{ seen: Map<number, Proc>; samples: number }>;
} {
  const seen = new Map<number, Proc>();
  let samples = 0;
  let busy: Promise<void> = Promise.resolve();
  const take = (): Promise<void> =>
    new Promise((resolve) => {
      execFile('ps', PS_ARGS, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
        if (err === null) {
          samples++;
          for (const [pid, p] of parsePs(out)) if (!seen.has(pid)) seen.set(pid, p);
        }
        resolve();
      });
    });
  const timer = setInterval(() => {
    busy = busy.then(take);
  }, intervalMs);
  busy = take();
  return {
    async stop() {
      clearInterval(timer);
      await busy;
      for (const [pid, p] of psList()) if (!seen.has(pid)) seen.set(pid, p);
      samples++;
      return { seen, samples };
    },
  };
}

function parsePs(out: string): Map<number, Proc> {
  const m = new Map<number, Proc>();
  for (const line of out.split('\n')) {
    const r = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (r === null) continue;
    const [, pid, ppid, uid, args] = r as unknown as [string, string, string, string, string];
    m.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), uid: Number(uid), args });
  }
  return m;
}

/** `pid` có nằm dưới `root` (hoặc chính là `root`) không. */
export function descends(procs: Map<number, Proc>, pid: number, root: number): boolean {
  const seen = new Set<number>();
  for (let p: number | undefined = pid; p !== undefined && p > 0 && !seen.has(p);) {
    if (p === root) return true;
    seen.add(p);
    p = procs.get(p)?.ppid;
  }
  return false;
}

/** Thư mục cài Chrome lấy từ dòng lệnh tiến trình chính (trên macOS là gói `.app`). */
export function chromeRoot(args: string): string {
  const exe = args.split(' --')[0] ?? args;
  const app = exe.indexOf('.app/');
  if (app >= 0) return exe.slice(0, app + 4);
  return exe.slice(0, exe.lastIndexOf('/'));
}

export interface ProcDiff {
  /** Tiến trình Chrome chính của hồ sơ test. */
  readonly browser: Proc;
  /** Tiến trình mới thuộc Chrome (chạy từ thư mục cài Chrome), nằm dưới Chrome hoặc đã tách khỏi nó. */
  readonly chrome: readonly Proc[];
  /** Tiến trình mới không thuộc Chrome, nằm dưới Chrome hoặc đã tách ra (cha là init/systemd): phải rỗng. */
  readonly foreign: readonly Proc[];
  /** Tiến trình mới khác (bộ chạy test, `ps`, phiên ssh, việc nền của máy): không tính. */
  readonly other: number;
}

/** Tiến trình đã chết, `ps` hiện `<defunct>` thay cho dòng lệnh. */
export function isDefunct(p: Proc): boolean {
  return /<defunct>\s*$/.test(p.args);
}

/** Tổ tiên gần nhất đã có từ trước (trong `before`), hoặc `undefined`. */
function oldAncestor(
  before: Map<number, Proc>,
  after: Map<number, Proc>,
  pid: number,
): Proc | undefined {
  const seen = new Set<number>();
  for (let p = after.get(pid)?.ppid; p !== undefined && p > 0 && !seen.has(p);) {
    seen.add(p);
    const old = before.get(p);
    if (old !== undefined) return old;
    p = after.get(p)?.ppid;
  }
  return undefined;
}

/**
 * So hai danh sách `ps` cùng người dùng với Chrome của hồ sơ test. Tiến trình mới bị xét khi nằm dưới Chrome đó,
 * hoặc khi đã tách khỏi cây gọi (tổ tiên cũ gần nhất là init hay systemd, như `chrome_crashpad_handler`): khi đó
 * phải chạy từ thư mục cài Chrome. Tiến trình mới dưới một tiến trình cũ khác (bộ chạy test, shell, cron) là
 * việc của máy, không do trang sinh ra.
 */
export function diffProcs(
  before: Map<number, Proc>,
  after: Map<number, Proc>,
  profileDir: string,
): ProcDiff {
  const browser = [...after.values()].find(
    (p) => p.args.includes(`--user-data-dir=${profileDir}`) && !p.args.includes('--type='),
  );
  if (browser === undefined)
    throw new Error(`không thấy tiến trình Chrome của hồ sơ ${profileDir}`);
  const root = chromeRoot(browser.args);
  const chrome: Proc[] = [];
  const foreign: Proc[] = [];
  let other = 0;
  for (const p of after.values()) {
    if (before.has(p.pid) || p.uid !== browser.uid) continue;
    // Tiến trình zombie (`[sshd] <defunct>`, phiên ssh của máy ảo đóng giữa lúc đo) đã chết, chỉ chờ cha thu dọn.
    if (isDefunct(p)) continue;
    const anc = oldAncestor(before, after, p.pid);
    const detached =
      anc === undefined ||
      anc.pid === 1 ||
      /(^|\/)systemd( |$)/.test(anc.args.split(' --')[0] ?? '');
    if (!descends(after, p.pid, browser.pid) && !detached) other++;
    else if (p.args.startsWith(root)) chrome.push(p);
    else foreign.push(p);
  }
  return { browser, chrome, foreign, other };
}

/** `navigator.storage.estimate().usage` của trang, byte. */
export async function storageUsage(page: Page): Promise<number> {
  return page.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
}

/** Chi tiết theo loại kho (Chrome có `usageDetails`), để ghi vào báo cáo. */
export async function storageDetails(page: Page): Promise<Record<string, number>> {
  return page.evaluate(async () => {
    const e = (await navigator.storage.estimate()) as StorageEstimate & {
      usageDetails?: Record<string, number>;
    };
    return { usage: e.usage ?? 0, quota: e.quota ?? 0, ...(e.usageDetails ?? {}) };
  });
}
