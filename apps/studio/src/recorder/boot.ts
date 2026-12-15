// SPDX-License-Identifier: Apache-2.0
// Khởi động recorder.worker: nạp parquet-wasm rồi gắn recorder vào hai cổng. Lỗi khởi động không được im lặng:
// báo main (thông điệp `failed`) và trả lời mọi lệnh trên cổng ghi bằng `runtime.recorder_unavailable` kèm
// `detail.reason`, để runtime và màn Ghi dữ liệu nói rõ vì sao không ghi được.
import type {
  ContractError,
  RecordLinkFromRecorder,
  RecordLinkPort,
  RecordLinkToRecorder,
} from '@faibotic/contracts';

/** Đầu recorder của cổng ghi (phần tối thiểu, test thay bằng cổng giả). */
export type BootLinkPort = RecordLinkPort<RecordLinkFromRecorder, RecordLinkToRecorder>;

/** Thông điệp recorder.worker → main khi khởi động lỗi. */
export interface RecorderFailed {
  readonly type: 'failed';
  readonly reason: string;
}

/** Việc khởi động, tách ra để test trong Node. */
export interface BootDeps<C> {
  /** Nạp parquet-wasm (và mọi thứ cần trước khi nhận lệnh). */
  readonly init: () => Promise<void>;
  /** Gắn recorder vào cổng; ném nếu không dựng được. */
  readonly start: (link: BootLinkPort, camera: C) => void;
  /** Báo main. */
  readonly report: (m: RecorderFailed) => void;
}

/** Lỗi trả cho mọi lệnh khi recorder không chạy được. */
export function unavailable(reason: string): ContractError {
  return {
    code: 'runtime.recorder_unavailable',
    message: `recorder.worker không khởi động được: ${reason}`,
    detail: { reason },
  };
}

/** Từ chối mọi lệnh có `seq` trên cổng ghi bằng `runtime.recorder_unavailable`. */
export function refuseCommands(link: BootLinkPort, reason: string): void {
  const error = unavailable(reason);
  link.onmessage = (ev) => {
    const m = ev.data;
    if ('seq' in m) link.postMessage({ type: 'ack', seq: m.seq, ok: false, error });
  };
}

/** Khởi động; trả `false` khi lỗi (đã báo main và đã gắn bộ từ chối lệnh). */
export async function bootRecorder<C>(
  link: BootLinkPort,
  camera: C,
  deps: BootDeps<C>,
): Promise<boolean> {
  try {
    await deps.init();
    deps.start(link, camera);
    return true;
  } catch (e) {
    const reason = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    deps.report({ type: 'failed', reason });
    refuseCommands(link, reason);
    return false;
  }
}
