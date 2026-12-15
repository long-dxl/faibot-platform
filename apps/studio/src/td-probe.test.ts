// SPDX-License-Identifier: Apache-2.0
// TD.2 lọc sshd defunct: tiến trình zombie (phiên ssh của máy ảo đóng giữa lúc đo) không tính là tiến trình lạ.
import { describe, expect, it } from 'vitest';
import { diffProcs, isDefunct, type Proc } from '../e2e/td-probe.ts';

const P = '/tmp/faibotic-td-x';
const proc = (pid: number, ppid: number, args: string, uid = 1000): Proc => ({
  pid,
  ppid,
  uid,
  args,
});

describe('td-probe.diffProcs', () => {
  const before = new Map<number, Proc>([
    [1, proc(1, 0, '/sbin/init', 0)],
    [10, proc(10, 1, 'node runner')],
  ]);
  const chrome = proc(100, 10, `/opt/chrome/chrome --user-data-dir=${P}`);
  const helper = proc(101, 100, '/opt/chrome/chrome --type=renderer');

  it('isDefunct nhận [sshd] <defunct> và [sh] <defunct>', () => {
    expect(isDefunct(proc(1, 1, '[sshd] <defunct>'))).toBe(true);
    expect(isDefunct(proc(1, 1, '[sh] <defunct>'))).toBe(true);
    expect(isDefunct(proc(1, 1, 'sshd: faibotic@pts/0'))).toBe(false);
  });

  it('sshd defunct tách khỏi cây (cha là init) không vào danh sách tiến trình lạ', () => {
    const after = new Map(before);
    for (const p of [chrome, helper, proc(200, 1, '[sshd] <defunct>')]) after.set(p.pid, p);
    const d = diffProcs(before, after, P);
    expect(d.foreign).toEqual([]);
    expect(d.chrome.map((p) => p.pid).sort()).toEqual([100, 101]);
  });

  it('tiến trình ngoài Chrome còn sống vẫn bị bắt', () => {
    const after = new Map(before);
    for (const p of [chrome, proc(201, 100, '/usr/bin/python3 evil.py')]) after.set(p.pid, p);
    expect(diffProcs(before, after, P).foreign.map((p) => p.pid)).toEqual([201]);
  });
});
