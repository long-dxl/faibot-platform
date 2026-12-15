// SPDX-License-Identifier: Apache-2.0
// Phía policy.worker của cổng policy (PLAN mục 3.10). Không nhập ORT: cách mở policy (`opener`) do điểm vào
// worker truyền vào, nên test chạy trong Node bằng policy giả. Mỗi lệnh đúng một `ack` cùng `seq`.
import type {
  ActionChunk,
  PolicyLinkFromPolicy,
  PolicyLinkToPolicy,
  PolicyRuntime,
  PolicySelfTest,
  PolicySpec,
} from '../contracts.ts';
import { POLICY_LINK_VERSION } from '../contracts.ts';
import { PolicyError } from '../errors.ts';
import type { OpenPhase } from '../worker/open.ts';
import { toContractError, type PortLike } from './port.ts';

type OpenMsg = Extract<PolicyLinkToPolicy, { type: 'open' }>;

/** Mở policy cho `open`; worker thật dùng `openBrowserPolicy` với model trong cache. */
export type PolicyOpener = (
  request: Pick<OpenMsg, 'repo' | 'revision' | 'selfTest'>,
  signal: AbortSignal,
  onPhase: (phase: OpenPhase) => void,
) => Promise<{ policy: PolicyRuntime; selfTest: PolicySelfTest }>;

interface Pending {
  readonly ctrl: AbortController;
  replied: boolean;
}

/** Phục vụ cổng; trả hàm gỡ. */
export function servePolicyLink(port: PortLike, opener: PolicyOpener): () => void {
  let disposed = false;
  let opening: { repo: string; revision: string } | null = null;
  let opened: {
    repo: string;
    revision: string;
    policy: PolicyRuntime;
    spec: PolicySpec;
    selfTest: PolicySelfTest;
  } | null = null;
  let inferRunning = false;
  const pending = new Map<number, Pending>();

  const post = (m: PolicyLinkFromPolicy, transfer: Transferable[] = []): void =>
    port.postMessage(m, transfer);
  const fail = (seq: number, e: unknown, fallback: Parameters<typeof toContractError>[1]): void =>
    post({ type: 'ack', seq, ok: false, error: toContractError(e, fallback) });
  const err = (code: ConstructorParameters<typeof PolicyError>[0], msg: string): PolicyError =>
    new PolicyError(code, msg);

  /** Trả lời một lệnh dài đúng một lần (lệnh có thể đã bị huỷ và trả lời trước). */
  const settle = (seq: number, reply: () => void): void => {
    const p = pending.get(seq);
    pending.delete(seq);
    if (p !== undefined && !p.replied) reply();
  };

  function onOpen(m: OpenMsg): void {
    if (disposed)
      return fail(m.seq, err('policy.disposed', 'policy đã giải phóng'), 'policy.load_failed');
    if (m.version !== POLICY_LINK_VERSION) {
      return fail(
        m.seq,
        new PolicyError(
          'policy.load_failed',
          `cổng policy phiên bản ${m.version}, worker cần ${POLICY_LINK_VERSION}`,
          { detail: { reason: 'link_version', version: m.version, expected: POLICY_LINK_VERSION } },
        ),
        'policy.load_failed',
      );
    }
    if (opened !== null) {
      if (opened.repo === m.repo && opened.revision === m.revision) {
        return post({
          type: 'ack',
          seq: m.seq,
          ok: true,
          spec: opened.spec,
          selfTest: opened.selfTest,
        });
      }
      return fail(
        m.seq,
        err('policy.busy', 'đang mở model khác; dispose trước'),
        'policy.load_failed',
      );
    }
    if (opening !== null)
      return fail(m.seq, err('policy.busy', 'đang mở model'), 'policy.load_failed');
    const ctrl = new AbortController();
    pending.set(m.seq, { ctrl, replied: false });
    opening = { repo: m.repo, revision: m.revision };
    const req = {
      repo: m.repo,
      revision: m.revision,
      ...(m.selfTest === undefined ? {} : { selfTest: m.selfTest }),
    };
    opener(req, ctrl.signal, (phase) => {
      if (pending.get(m.seq)?.replied === false) post({ type: 'phase', seq: m.seq, phase });
    }).then(
      async (r) => {
        opening = null;
        if (disposed || ctrl.signal.aborted) {
          await r.policy.dispose();
          settle(m.seq, () =>
            fail(
              m.seq,
              disposed
                ? err('policy.disposed', 'policy đã giải phóng')
                : err('policy.aborted', 'đã huỷ'),
              'policy.load_failed',
            ),
          );
          return;
        }
        const spec = r.policy.spec();
        if (spec === null) {
          await r.policy.dispose();
          settle(m.seq, () =>
            fail(m.seq, err('policy.load_failed', 'policy chưa nạp'), 'policy.load_failed'),
          );
          return;
        }
        opened = {
          repo: m.repo,
          revision: m.revision,
          policy: r.policy,
          spec,
          selfTest: r.selfTest,
        };
        settle(m.seq, () =>
          post({ type: 'ack', seq: m.seq, ok: true, spec, selfTest: r.selfTest }),
        );
      },
      (e: unknown) => {
        opening = null;
        settle(m.seq, () => fail(m.seq, e, 'policy.load_failed'));
      },
    );
  }

  function onInfer(m: Extract<PolicyLinkToPolicy, { type: 'infer' }>): void {
    if (disposed)
      return fail(m.seq, err('policy.disposed', 'policy đã giải phóng'), 'policy.inference_failed');
    if (opened === null)
      return fail(m.seq, err('policy.not_loaded', 'chưa open'), 'policy.inference_failed');
    if (inferRunning)
      return fail(m.seq, err('policy.busy', 'đang suy luận'), 'policy.inference_failed');
    inferRunning = true;
    const ctrl = new AbortController();
    pending.set(m.seq, { ctrl, replied: false });
    opened.policy.infer(m.observation, ctrl.signal).then(
      (chunk: ActionChunk) => {
        inferRunning = false;
        settle(m.seq, () =>
          post({ type: 'ack', seq: m.seq, ok: true, chunk }, [chunk.actions.buffer as ArrayBuffer]),
        );
      },
      (e: unknown) => {
        inferRunning = false;
        settle(m.seq, () => fail(m.seq, e, 'policy.inference_failed'));
      },
    );
  }

  function onCancel(m: Extract<PolicyLinkToPolicy, { type: 'cancel' }>): void {
    const p = pending.get(m.target);
    if (p !== undefined && !p.replied) {
      p.replied = true;
      p.ctrl.abort();
      fail(m.target, err('policy.aborted', 'đã huỷ'), 'policy.aborted');
    }
    post({ type: 'ack', seq: m.seq, ok: true });
  }

  async function onReset(seq: number): Promise<void> {
    if (disposed)
      return fail(seq, err('policy.disposed', 'policy đã giải phóng'), 'policy.inference_failed');
    try {
      await opened?.policy.reset();
      post({ type: 'ack', seq, ok: true });
    } catch (e) {
      fail(seq, e, 'policy.inference_failed');
    }
  }

  async function onDispose(seq: number): Promise<void> {
    if (!disposed) {
      disposed = true;
      for (const [target, p] of pending) {
        if (p.replied) continue;
        p.replied = true;
        p.ctrl.abort();
        fail(target, err('policy.disposed', 'policy đã giải phóng'), 'policy.disposed');
      }
      const o = opened;
      opened = null;
      await o?.policy.dispose().catch(() => undefined);
    }
    post({ type: 'ack', seq, ok: true });
  }

  const listener = (ev: MessageEvent): void => {
    const m = ev.data as PolicyLinkToPolicy | null;
    if (typeof m !== 'object' || m === null || typeof m.seq !== 'number') return;
    switch (m.type) {
      case 'open':
        return onOpen(m);
      case 'infer':
        return onInfer(m);
      case 'cancel':
        return onCancel(m);
      case 'reset':
        void onReset(m.seq);
        return;
      case 'dispose':
        void onDispose(m.seq);
        return;
    }
  };
  port.addEventListener('message', listener);
  port.start?.();
  return () => port.removeEventListener('message', listener);
}
