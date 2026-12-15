// SPDX-License-Identifier: Apache-2.0
// `RemotePolicyRuntime` (C11, `kind: 'remote'`): client WebSocket của policy-bridge theo giao thức C13.
//
// - Không giữ hàng đợi action (C11: chỉ runtime giữ). Mỗi `infer` gửi một `obs`, chờ đúng `actions` cùng `seq`.
// - Xác thực trong thông điệp đầu. Khoá chia sẻ chỉ nằm trong bộ nhớ tới khi bridge cấp token lần đầu, rồi bị xoá;
//   token chỉ nằm trong bộ nhớ của đối tượng, dùng để nối lại. Không vào URL, storage, log hay lỗi.
// - Mất kết nối: mọi lời gọi đang chờ bị từ chối ngay bằng `policy.disconnected` và `onConnectionChange` báo ngay,
//   để runtime dừng rollout an toàn (T6.4). Kết nối im lặng quá `staleMs` (không có thông điệp nào, kể cả `pong`
//   của nhịp `ping`) cũng coi là mất. `infer` sau đó tự nối lại bằng token; bridge cũ trả chữ ký khác thì từ chối.
// - Ảnh mặc định gửi PNG (không mất dữ liệu; T6.5 cho thấy JPEG chưa đạt ngưỡng action trên model thử).
import {
  BRIDGE_CLOSE,
  type ActionChunk,
  type BridgeImageEncoding,
  type ContractError,
  type Observation,
  type PolicyConnectionEvent,
  type PolicyErrorCode,
  type PolicyRuntime,
  type PolicySpec,
} from '@faibotic/contracts';
import { BRIDGE_CONNECT_SRC_DEFAULT, checkBridgeUrl } from './bridge-url.ts';
import { PolicyError } from './errors.ts';
import { defaultEncoder, type ImageEncoder } from './image-encoder.ts';
import {
  BridgeProtocolError,
  canonicalSpec,
  decodeBinary,
  decodeText,
  encodeObs,
  helloKey,
  helloToken,
  seqMessage,
  type ActionsMessage,
  type EncodedImage,
} from './protocol.ts';
import { webSocketFactory, type BridgeSocket, type SocketFactory } from './socket.ts';

/** Thông tin xác thực ban đầu: khoá chia sẻ do lab đặt, hoặc token phiên còn hạn. */
export type RemoteCredentials = { readonly key: string } | { readonly token: string };

/** Tuỳ chọn của `RemotePolicyRuntime`. */
export interface RemotePolicyOptions {
  /**
   * `wss://<host>[:cổng]/ws`, hoặc `ws://localhost|127.0.0.1:<cổng>/ws`; kiểm bằng `checkBridgeUrl` trước khi
   * mở kết nối. Không có query, fragment hay user.
   */
  readonly url: string;
  /** Các mục `connect-src` của bản build để so host; mặc định `BRIDGE_CONNECT_SRC_DEFAULT`. */
  readonly connectSrc?: readonly string[];
  readonly credentials: RemoteCredentials;
  /** Cách gửi ảnh; mặc định `png`. */
  readonly imageEncoding?: BridgeImageEncoding;
  /** Chất lượng JPEG 0..1 khi `imageEncoding` là `jpeg`; mặc định 0,9. */
  readonly jpegQuality?: number;
  /** Bộ mã hoá ảnh thay cho mặc định (test, hoặc môi trường không có canvas). */
  readonly encoder?: ImageEncoder;
  /** Hạn mở kết nối và nhận `welcome` (ms); mặc định 10 000. */
  readonly connectTimeoutMs?: number;
  /** Hạn chờ một cụm (ms); mặc định 10 000. */
  readonly inferTimeoutMs?: number;
  /** Chu kỳ `ping` (ms); mặc định 1 000. `0` tắt nhịp. */
  readonly heartbeatMs?: number;
  /** Không nhận gì quá lâu thì coi là mất kết nối (ms); mặc định 3 000. */
  readonly staleMs?: number;
  readonly socketFactory?: SocketFactory;
  readonly now?: () => number;
}

/**
 * Trạng thái kết nối báo cho runtime (C11 `PolicyConnectionEvent`). Khi mất kết nối, `error` là
 * `policy.unauthorized` (bridge đóng 4401, hoặc 4410 token hết hạn: client không còn khoá để nối lại) hoặc
 * `policy.disconnected`.
 */
export interface ConnectionEvent extends PolicyConnectionEvent {
  /** Mã đóng WebSocket khi mất kết nối; `0` khi do client phát hiện im lặng quá lâu. */
  readonly closeCode?: number;
}

/** Bản `ContractError` thuần (không phải `Error`) để đi qua ranh giới worker trong sự kiện. */
function plainError(e: PolicyError): ContractError {
  return { code: e.code, message: e.message, retryable: e.retryable, detail: e.detail };
}

/** Mã đóng nghĩa là bridge từ chối xác thực của client này. */
function isAuthClose(code: number): boolean {
  return code === BRIDGE_CLOSE.unauthorized || code === BRIDGE_CLOSE.session_expired;
}

type Pending = {
  readonly resolve: (m: ActionsMessage | null) => void;
  readonly reject: (e: PolicyError) => void;
};

const CLOSE_NAMES = new Map<number, string>(Object.entries(BRIDGE_CLOSE).map(([k, c]) => [c, k]));

function sameSpec(a: PolicySpec, b: PolicySpec): boolean {
  return JSON.stringify(canonicalSpec(a)) === JSON.stringify(canonicalSpec(b));
}

/** Kiểm quan sát theo chữ ký; trả mô tả lỗi hoặc `null`. */
export function checkObservation(spec: PolicySpec, o: Observation): string | null {
  if (o.state.length !== spec.stateNames.length) return 'state sai chiều';
  const names = Object.keys(o.images);
  if (names.length !== spec.cameras.length) return 'thiếu hoặc thừa camera';
  for (const c of spec.cameras) {
    const img = o.images[c.name];
    if (img === undefined) return `thiếu ảnh ${c.name}`;
    if (img.width !== c.width || img.height !== c.height) return `ảnh ${c.name} sai cỡ`;
    if (img.data.length !== c.width * c.height * 3) return `ảnh ${c.name} sai số byte`;
  }
  if (spec.needsTask && (o.task === undefined || o.task === '')) return 'thiếu task';
  if (!Number.isSafeInteger(o.tick) || o.tick < 0) return 'tick phải là số nguyên không âm';
  return null;
}

/** Client policy-bridge theo C11. */
export class RemotePolicyRuntime implements PolicyRuntime {
  readonly kind = 'remote' as const;

  readonly #url: string;
  readonly #connectSrc: readonly string[];
  #key: string | null;
  #token: string | null;
  #expiresAtMs = 0;
  readonly #encoding: BridgeImageEncoding;
  readonly #encoder: ImageEncoder;
  readonly #connectTimeoutMs: number;
  readonly #inferTimeoutMs: number;
  readonly #heartbeatMs: number;
  readonly #staleMs: number;
  readonly #factory: SocketFactory;
  readonly #now: () => number;

  #spec: PolicySpec | null = null;
  #maxMessageBytes = 0;
  #socket: BridgeSocket | null = null;
  #connected = false;
  #connecting: Promise<void> | null = null;
  #pending = new Map<number, Pending>();
  #seq = 0;
  #busy = false;
  #disposed = false;
  #lastRx = 0;
  #heartbeat: ReturnType<typeof setInterval> | null = null;
  #listeners = new Set<(e: ConnectionEvent) => void>();
  #lastRoundTripMs: number | null = null;

  constructor(options: RemotePolicyOptions) {
    this.#url = options.url;
    this.#connectSrc = options.connectSrc ?? BRIDGE_CONNECT_SRC_DEFAULT;
    this.#key = 'key' in options.credentials ? options.credentials.key : null;
    this.#token = 'token' in options.credentials ? options.credentials.token : null;
    this.#encoding = options.imageEncoding ?? 'png';
    this.#encoder = options.encoder ?? defaultEncoder(this.#encoding, options.jpegQuality ?? 0.9);
    this.#connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.#inferTimeoutMs = options.inferTimeoutMs ?? 10_000;
    this.#heartbeatMs = options.heartbeatMs ?? 1_000;
    this.#staleMs = options.staleMs ?? 3_000;
    this.#factory = options.socketFactory ?? webSocketFactory;
    this.#now = options.now ?? (() => performance.timeOrigin + performance.now());
  }

  /** Đang có phiên đã xác thực với bridge. */
  get connected(): boolean {
    return this.#connected;
  }

  /** Mốc hết hạn token (ms Unix theo đồng hồ bridge); `0` khi chưa có. */
  get tokenExpiresAtMs(): number {
    return this.#expiresAtMs;
  }

  /** Thời gian đi-về của lần `infer` gần nhất (ms), gồm mã hoá ảnh, mạng và suy luận. */
  get lastRoundTripMs(): number | null {
    return this.#lastRoundTripMs;
  }

  /**
   * Nghe thay đổi kết nối (C11); trả hàm huỷ đăng ký. Báo ngay khi mất kết nối, trước cả khi có `infer` tiếp
   * theo; `error` không chứa khoá hay token.
   */
  onConnectionChange(listener: (e: ConnectionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  spec(): PolicySpec | null {
    return this.#spec;
  }

  async load(signal?: AbortSignal): Promise<PolicySpec> {
    this.#assertNotDisposed();
    if (this.#spec !== null) return this.#spec;
    const bad = checkBridgeUrl(this.#url, this.#connectSrc);
    if (bad !== null) {
      // C11 `load` chỉ ném `policy.*`; lý do cụ thể ở `urlReason`. Không đưa URL vào lỗi.
      throw new PolicyError('policy.load_failed', bad.message, {
        detail: { reason: 'bad_url', urlReason: bad.detail.reason },
      });
    }
    await this.#connect(signal, 'policy.load_failed');
    if (this.#spec === null) throw new PolicyError('policy.load_failed', 'bridge không gửi chữ ký');
    return this.#spec;
  }

  async infer(observation: Observation, signal?: AbortSignal): Promise<ActionChunk> {
    this.#assertNotDisposed();
    const spec = this.#spec;
    if (spec === null) throw new PolicyError('policy.not_loaded', 'chưa nạp policy');
    if (signal?.aborted === true) throw new PolicyError('policy.aborted', 'đã huỷ');
    if (this.#busy) throw new PolicyError('policy.busy', 'đang có một lần infer');
    const problem = checkObservation(spec, observation);
    if (problem !== null) throw new PolicyError('policy.shape_mismatch', problem);
    this.#busy = true;
    const t0 = this.#now();
    try {
      if (!this.#connected) await this.#connect(signal, 'policy.disconnected');
      const images: EncodedImage[] = [];
      for (const c of spec.cameras) {
        const img = observation.images[c.name];
        if (img === undefined)
          throw new PolicyError('policy.shape_mismatch', `thiếu ảnh ${c.name}`);
        images.push({
          name: c.name,
          encoding: this.#encoding,
          width: c.width,
          height: c.height,
          data: await this.#encoder(img),
        });
      }
      const seq = ++this.#seq;
      const frame = encodeObs({
        seq,
        tick: observation.tick,
        tMs: observation.tMs,
        state: observation.state,
        images,
        ...(spec.needsTask && observation.task !== undefined ? { task: observation.task } : {}),
      });
      if (frame.length > this.#maxMessageBytes) {
        throw new PolicyError('policy.inference_failed', 'quan sát vượt cỡ bridge nhận', {
          detail: { reason: 'too_large', bytes: frame.length, max: this.#maxMessageBytes },
        });
      }
      const reply = await this.#request(seq, frame, this.#inferTimeoutMs, signal);
      if (reply === null) throw new PolicyError('policy.inference_failed', 'bridge trả sai loại');
      if (
        reply.tick !== observation.tick ||
        reply.steps !== spec.chunkSize ||
        reply.actionDim !== spec.actionNames.length
      ) {
        throw new PolicyError('policy.inference_failed', 'cụm sai hình dạng', {
          detail: { steps: reply.steps, actionDim: reply.actionDim },
        });
      }
      this.#lastRoundTripMs = this.#now() - t0;
      return {
        tick: reply.tick,
        steps: reply.steps,
        actionDim: reply.actionDim,
        actions: reply.actions,
        inferenceMs: reply.inferenceMs,
      };
    } finally {
      this.#busy = false;
    }
  }

  async reset(): Promise<void> {
    this.#assertNotDisposed();
    // Mất kết nối thì không cần gửi: phiên mới trên bridge luôn bắt đầu với trạng thái đã xoá.
    if (!this.#connected || this.#socket === null) return;
    const seq = ++this.#seq;
    await this.#request(seq, seqMessage('reset', seq), this.#inferTimeoutMs);
  }

  dispose(): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    this.#disposed = true;
    this.#key = null;
    this.#token = null;
    this.#spec = null;
    this.#drop(1000, new PolicyError('policy.disposed', 'đã giải phóng'));
    this.#listeners.clear();
    return Promise.resolve();
  }

  // ------------------------------------------------------------ nội bộ

  #assertNotDisposed(): void {
    if (this.#disposed) throw new PolicyError('policy.disposed', 'đã giải phóng');
  }

  #emit(e: ConnectionEvent): void {
    for (const l of [...this.#listeners]) {
      try {
        l(e);
      } catch {
        // Lỗi của bên nghe không làm hỏng client.
      }
    }
  }

  /** Đóng socket hiện tại, từ chối mọi lời gọi đang chờ, báo mất kết nối. */
  #drop(code: number, reason: PolicyError): void {
    const socket = this.#socket;
    const wasConnected = this.#connected;
    this.#socket = null;
    this.#connected = false;
    if (this.#heartbeat !== null) clearInterval(this.#heartbeat);
    this.#heartbeat = null;
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const p of pending) p.reject(reason);
    if (socket !== null) {
      try {
        socket.close(code);
      } catch {
        // Socket đã đóng.
      }
    }
    if (wasConnected) this.#emit({ connected: false, closeCode: code, error: plainError(reason) });
  }

  #connect(signal: AbortSignal | undefined, failCode: PolicyErrorCode): Promise<void> {
    if (this.#connecting !== null) return this.#connecting;
    const p = this.#open(signal, failCode).finally(() => {
      this.#connecting = null;
    });
    this.#connecting = p;
    return p;
  }

  #open(signal: AbortSignal | undefined, failCode: PolicyErrorCode): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let welcomed = false;
      const fail = (e: PolicyError): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(e);
      };
      const timer = setTimeout(() => {
        socket.close(1000);
        fail(
          new PolicyError(failCode, 'nối bridge quá hạn', {
            retryable: true,
            detail: { reason: 'timeout' },
          }),
        );
      }, this.#connectTimeoutMs);
      const onAbort = (): void => {
        socket.close(1000);
        fail(new PolicyError('policy.aborted', 'đã huỷ'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted === true) queueMicrotask(onAbort);

      const socket = this.#factory(this.#url, {
        onOpen: () => {
          const hello =
            this.#token !== null
              ? helloToken(this.#token)
              : this.#key !== null
                ? helloKey(this.#key)
                : null;
          if (hello === null) {
            socket.close(1000);
            fail(
              new PolicyError('policy.unauthorized', 'không còn khoá hay token hợp lệ', {
                detail: { reason: 'unauthorized' },
              }),
            );
            return;
          }
          socket.send(hello);
        },
        onMessage: (data) => {
          if (this.#socket === socket) {
            this.#onMessage(data);
            return;
          }
          if (welcomed || settled) return;
          if (typeof data !== 'string') {
            socket.close(BRIDGE_CLOSE.protocol_error);
            fail(
              new PolicyError(failCode, 'bridge trả sai thứ tự', {
                detail: { reason: 'protocol_error' },
              }),
            );
            return;
          }
          let msg;
          try {
            msg = decodeText(data);
          } catch (e) {
            const reason = e instanceof BridgeProtocolError ? e.close : 'protocol_error';
            socket.close(BRIDGE_CLOSE[reason]);
            fail(
              new PolicyError(failCode, 'thông điệp đầu của bridge sai dạng', {
                detail: { reason },
              }),
            );
            return;
          }
          if (msg.type !== 'welcome') {
            socket.close(BRIDGE_CLOSE.protocol_error);
            fail(
              new PolicyError(failCode, 'bridge chưa gửi welcome', {
                detail: { reason: 'protocol_error' },
              }),
            );
            return;
          }
          if (this.#disposed) {
            socket.close(1000);
            fail(new PolicyError('policy.disposed', 'đã giải phóng'));
            return;
          }
          if (this.#spec !== null && !sameSpec(this.#spec, msg.spec)) {
            // Bridge đã đổi model giữa hai lần nối: không chạy tiếp với chữ ký khác.
            socket.close(1000);
            fail(
              new PolicyError('policy.disconnected', 'bridge đổi model', {
                detail: { reason: 'spec_changed' },
              }),
            );
            return;
          }
          welcomed = true;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          this.#key = null;
          this.#token = msg.token;
          this.#expiresAtMs = msg.expiresAtMs;
          this.#spec = this.#spec ?? msg.spec;
          this.#maxMessageBytes = msg.maxMessageBytes;
          this.#socket = socket;
          this.#connected = true;
          this.#lastRx = this.#now();
          this.#startHeartbeat();
          this.#emit({ connected: true });
          resolve();
        },
        onClose: (code) => {
          if (this.#socket === socket) {
            this.#socket = null; // socket đã đóng; #drop không đóng lại mà chỉ dọn và báo
            const auth = isAuthClose(code);
            if (auth) this.#token = null;
            this.#drop(
              code,
              new PolicyError(
                auth ? 'policy.unauthorized' : 'policy.disconnected',
                auth ? 'bridge từ chối xác thực' : 'mất kết nối bridge',
                {
                  retryable: !auth,
                  detail: { closeCode: code, reason: CLOSE_NAMES.get(code) ?? 'closed' },
                },
              ),
            );
            return;
          }
          const auth = isAuthClose(code);
          if (auth) this.#token = null;
          fail(
            new PolicyError(
              auth ? 'policy.unauthorized' : failCode,
              auth ? 'bridge từ chối xác thực' : 'bridge đóng kết nối',
              {
                retryable: !auth && code !== BRIDGE_CLOSE.version_mismatch,
                detail: { closeCode: code, reason: CLOSE_NAMES.get(code) ?? 'closed' },
              },
            ),
          );
        },
      });
    });
  }

  #startHeartbeat(): void {
    if (this.#heartbeatMs <= 0) return;
    this.#heartbeat = setInterval(() => {
      const socket = this.#socket;
      if (socket === null) return;
      if (this.#now() - this.#lastRx > this.#staleMs) {
        this.#drop(
          1000,
          new PolicyError('policy.disconnected', 'bridge im lặng quá lâu', {
            retryable: true,
            detail: { closeCode: 0, reason: 'stale' },
          }),
        );
        return;
      }
      const seq = ++this.#seq;
      socket.send(seqMessage('ping', seq));
    }, this.#heartbeatMs);
  }

  #onMessage(data: string | Uint8Array): void {
    this.#lastRx = this.#now();
    try {
      if (typeof data === 'string') {
        const m = decodeText(data);
        if (m.type === 'pong') return;
        if (m.type === 'reset_ok') {
          this.#take(m.seq)?.resolve(null);
          return;
        }
        if (m.type === 'error') {
          this.#take(m.seq)?.reject(
            new PolicyError(m.code, m.message, { retryable: m.code === 'policy.busy' }),
          );
          return;
        }
        throw new BridgeProtocolError('loại thông điệp không mong đợi');
      }
      const m = decodeBinary(data);
      if (m.type !== 'actions') throw new BridgeProtocolError('loại khung không mong đợi');
      this.#take(m.seq)?.resolve(m);
    } catch (e) {
      const reason = e instanceof BridgeProtocolError ? e.close : 'protocol_error';
      this.#drop(
        BRIDGE_CLOSE[reason],
        new PolicyError('policy.disconnected', 'bridge gửi thông điệp sai dạng', {
          detail: { reason },
        }),
      );
    }
  }

  #take(seq: number): Pending | undefined {
    const p = this.#pending.get(seq);
    this.#pending.delete(seq);
    return p;
  }

  #request(
    seq: number,
    frame: string | Uint8Array,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ActionsMessage | null> {
    const socket = this.#socket;
    if (socket === null) {
      return Promise.reject(
        new PolicyError('policy.disconnected', 'chưa nối bridge', { retryable: true }),
      );
    }
    // Signal có thể bị huỷ trong lúc mã hoá ảnh, trước khi đăng ký nghe `abort`.
    if (signal?.aborted === true)
      return Promise.reject(new PolicyError('policy.aborted', 'đã huỷ'));
    return new Promise<ActionsMessage | null>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.#pending.delete(seq);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new PolicyError('policy.timeout', 'bridge trả lời quá hạn', { retryable: true }));
      }, timeoutMs);
      const onAbort = (): void => {
        cleanup();
        reject(new PolicyError('policy.aborted', 'đã huỷ'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#pending.set(seq, {
        resolve: (m) => {
          cleanup();
          resolve(m);
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
      });
      try {
        socket.send(frame);
      } catch {
        cleanup();
        reject(new PolicyError('policy.disconnected', 'gửi thất bại', { retryable: true }));
      }
    });
  }
}
