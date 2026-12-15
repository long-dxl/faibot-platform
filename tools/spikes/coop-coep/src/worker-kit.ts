// SPDX-License-Identifier: Apache-2.0
// Khung chung cho mỗi worker: bắt vi phạm CSP, đo thời gian, gửi một trả lời rồi thôi.
import type { SpikeResult, WorkerReply } from './protocol.ts';

/** Chạy một mục thử trong worker và gửi kết quả về trang. */
export function runInWorker(
  step: number,
  name: string,
  body: () => Promise<{ ok: boolean; detail: string; file?: WorkerReply['file'] }>,
): void {
  const violations: string[] = [];
  self.addEventListener('securitypolicyviolation', (e) => {
    violations.push(`${e.violatedDirective} ${e.blockedURI}`);
  });
  const t0 = performance.now();
  const reply = (ok: boolean, detail: string, file?: WorkerReply['file']): void => {
    const result: SpikeResult = {
      step,
      name,
      ok: ok && violations.length === 0,
      detail,
      ms: Math.round(performance.now() - t0),
      cspViolations: violations,
    };
    const msg: WorkerReply = file === undefined ? { result } : { result, file };
    postMessage(msg, { transfer: file === undefined ? [] : [file.bytes] });
  };
  body().then(
    (r) => reply(r.ok, r.detail, r.file),
    (e: unknown) =>
      reply(false, `lỗi: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`),
  );
}
