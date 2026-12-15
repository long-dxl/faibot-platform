// SPDX-License-Identifier: Apache-2.0
// Khởi động recorder.worker lỗi: báo main, từ chối mọi lệnh bằng runtime.recorder_unavailable; main nghe
// `failed`, `error`, `messageerror`.
import type { RecordLinkFromRecorder, RecordLinkToRecorder } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { bootRecorder, type BootLinkPort, type RecorderFailed } from './boot.ts';
import { watchRecorder } from './watch.ts';

function fakeLink(): BootLinkPort & { sent: RecordLinkFromRecorder[] } {
  const sent: RecordLinkFromRecorder[] = [];
  return { sent, onmessage: null, postMessage: (m) => sent.push(m) };
}
const send = (l: BootLinkPort, m: RecordLinkToRecorder): void => l.onmessage?.({ data: m });

describe('recorder.worker khởi động', () => {
  it('nạp parquet-wasm lỗi: báo main và từ chối mọi lệnh có seq bằng runtime.recorder_unavailable', async () => {
    const link = fakeLink();
    const reports: RecorderFailed[] = [];
    let started = false;
    const ok = await bootRecorder(link, null, {
      init: () => Promise.reject(new TypeError('wasm hỏng')),
      start: () => {
        started = true;
      },
      report: (m) => reports.push(m),
    });
    expect(ok).toBe(false);
    expect(started).toBe(false);
    expect(reports).toEqual([{ type: 'failed', reason: 'TypeError: wasm hỏng' }]);
    send(link, { type: 'tick', tick: 1, t: 0 });
    send(link, { type: 'episode.begin', seq: 7, task: 'x' });
    expect(link.sent).toEqual([
      {
        type: 'ack',
        seq: 7,
        ok: false,
        error: {
          code: 'runtime.recorder_unavailable',
          message: 'recorder.worker không khởi động được: TypeError: wasm hỏng',
          detail: { reason: 'TypeError: wasm hỏng' },
        },
      },
    ]);
  });

  it('dựng recorder ném lỗi cũng được báo; khởi động được thì không báo gì', async () => {
    const reports: RecorderFailed[] = [];
    const deps = {
      init: () => Promise.resolve(),
      report: (m: RecorderFailed) => reports.push(m),
    };
    expect(
      await bootRecorder(fakeLink(), null, {
        ...deps,
        start: () => {
          throw new Error('x');
        },
      }),
    ).toBe(false);
    expect(await bootRecorder(fakeLink(), null, { ...deps, start: () => {} })).toBe(true);
    expect(reports).toEqual([{ type: 'failed', reason: 'Error: x' }]);
  });

  it('main nghe failed, error, messageerror của recorder.worker', () => {
    const target = new EventTarget();
    const got: string[] = [];
    watchRecorder(target, (r) => got.push(r));
    target.dispatchEvent(new MessageEvent('message', { data: { type: 'failed', reason: 'r1' } }));
    target.dispatchEvent(new MessageEvent('message', { data: { type: 'status' } }));
    const err = new Event('error') as Event & { message: string };
    err.message = 'boom';
    target.dispatchEvent(err);
    target.dispatchEvent(new Event('messageerror'));
    expect(got).toEqual(['r1', 'worker_error: boom', 'message_error']);
  });
});
