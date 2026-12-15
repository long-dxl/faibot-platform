// SPDX-License-Identifier: Apache-2.0
// Bridge giả trong bộ nhớ (cùng giao thức C13, không mạng) để test `RemotePolicyRuntime` và e2e của Studio.
// Policy giả: a[i][j] = state[j] + 0,1 (i + 1), giống `FakePolicy` của bridge Python khi ảnh đen.
import { BRIDGE_CLOSE, BRIDGE_MAX_MESSAGE_BYTES, type PolicySpec } from '@faibotic/contracts';
import {
  BridgeProtocolError,
  decodeBinary,
  decodeText,
  encodeActions,
  encodeText,
  type ObsMessage,
} from '../protocol.ts';
import type { BridgeSocket, BridgeSocketHandlers, SocketFactory } from '../socket.ts';

/** Tuỳ chọn của bridge giả. */
export interface FakeBridgeOptions {
  readonly key: string;
  readonly spec: PolicySpec;
  /** Thời gian suy luận giả (ms). */
  readonly inferMs?: number;
  /** Trễ mỗi chiều (ms), giả mạng. */
  readonly oneWayMs?: number;
}

type Conn = {
  readonly h: BridgeSocketHandlers;
  authed: boolean;
  open: boolean;
  busy: boolean;
};

/** Bridge giả; `factory` dùng làm `socketFactory` của `RemotePolicyRuntime`. */
export class FakeBridge {
  readonly options: FakeBridgeOptions;
  /** Mọi thông điệp văn bản client gửi (để kiểm không lộ khoá ở chỗ khác). */
  readonly received: (string | Uint8Array)[] = [];
  readonly urls: string[] = [];
  resets = 0;
  /** `true`: nuốt mọi thông điệp, không trả lời (giả mạng treo). */
  silent = false;
  #spec: PolicySpec;
  #conns = new Set<Conn>();
  #tokens = new Set<string>();
  #n = 0;

  constructor(options: FakeBridgeOptions) {
    this.options = options;
    this.#spec = options.spec;
  }

  /** Đổi chữ ký (giả bridge khởi động lại với model khác). */
  setSpec(spec: PolicySpec): void {
    this.#spec = spec;
  }

  /** Số kết nối đang mở. */
  get openConnections(): number {
    return [...this.#conns].filter((c) => c.open).length;
  }

  /** Đóng mọi kết nối từ phía bridge. */
  closeAll(code = 1001): void {
    for (const c of this.#conns) this.#close(c, code);
  }

  /** Quên mọi token (giả đổi khoá). */
  revokeTokens(): void {
    this.#tokens.clear();
  }

  readonly factory: SocketFactory = (url, h) => {
    this.urls.push(url);
    const conn: Conn = { h, authed: false, open: true, busy: false };
    this.#conns.add(conn);
    setTimeout(() => {
      if (conn.open) h.onOpen();
    }, 0);
    const socket: BridgeSocket = {
      send: (data) => {
        if (!conn.open) throw new Error('socket đã đóng');
        this.received.push(data);
        this.#later(() => {
          this.#onClient(conn, data);
        });
      },
      close: () => {
        conn.open = false;
        this.#conns.delete(conn);
      },
    };
    return socket;
  };

  #later(fn: () => void, extra = 0): void {
    setTimeout(fn, (this.options.oneWayMs ?? 0) + extra);
  }

  #send(c: Conn, data: string | Uint8Array, extra = 0): void {
    this.#later(() => {
      if (c.open && !this.silent) c.h.onMessage(data);
    }, extra);
  }

  #close(c: Conn, code: number): void {
    if (!c.open) return;
    c.open = false;
    this.#conns.delete(c);
    c.h.onClose(code);
  }

  #onClient(c: Conn, data: string | Uint8Array): void {
    if (!c.open || this.silent) return;
    try {
      if (!c.authed) {
        if (typeof data !== 'string') return this.#close(c, BRIDGE_CLOSE.unauthorized);
        const m = decodeText(data);
        const ok =
          m.type === 'hello' &&
          ('key' in m ? m.key === this.options.key : this.#tokens.has(m.token));
        if (!ok) return this.#close(c, BRIDGE_CLOSE.unauthorized);
        const token = 'token' in m ? m.token : `tok-${++this.#n}`;
        this.#tokens.add(token);
        for (const other of [...this.#conns]) {
          if (other !== c && other.authed) this.#close(other, BRIDGE_CLOSE.replaced);
        }
        c.authed = true;
        this.resets++;
        this.#send(
          c,
          encodeText({
            type: 'welcome',
            v: 1,
            token,
            expiresAtMs: 8 * 3600 * 1000,
            spec: this.#spec,
            maxMessageBytes: BRIDGE_MAX_MESSAGE_BYTES,
          }),
        );
        return;
      }
      if (typeof data === 'string') {
        const m = decodeText(data);
        if (m.type === 'ping') this.#send(c, encodeText({ type: 'pong', v: 1, seq: m.seq }));
        else if (m.type === 'reset') {
          this.resets++;
          this.#send(c, encodeText({ type: 'reset_ok', v: 1, seq: m.seq }));
        } else this.#close(c, BRIDGE_CLOSE.protocol_error);
        return;
      }
      const m = decodeBinary(data);
      if (m.type !== 'obs') return this.#close(c, BRIDGE_CLOSE.protocol_error);
      if (c.busy) {
        this.#send(
          c,
          encodeText({ type: 'error', v: 1, seq: m.seq, code: 'policy.busy', message: 'bận' }),
        );
        return;
      }
      c.busy = true;
      setTimeout(() => {
        c.busy = false;
        this.#reply(c, m);
      }, this.options.inferMs ?? 0);
    } catch (e) {
      this.#close(
        c,
        e instanceof BridgeProtocolError ? BRIDGE_CLOSE[e.close] : BRIDGE_CLOSE.protocol_error,
      );
    }
  }

  #reply(c: Conn, m: ObsMessage): void {
    const steps = this.#spec.chunkSize;
    const dim = this.#spec.actionNames.length;
    const actions = new Float32Array(steps * dim);
    for (let i = 0; i < steps; i++) {
      for (let j = 0; j < dim; j++) actions[i * dim + j] = (m.state[j] ?? 0) + 0.1 * (i + 1);
    }
    this.#send(
      c,
      encodeActions({
        seq: m.seq,
        tick: m.tick,
        steps,
        actionDim: dim,
        inferenceMs: this.options.inferMs ?? 0,
        actions,
      }),
    );
  }
}
