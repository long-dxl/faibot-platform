// SPDX-License-Identifier: Apache-2.0
// Bản giả dùng chung cho test của gói (không xuất ra ngoài): Cache Storage trong bộ nhớ, Hub giả, ORT thật
// chạy EP wasm thay cho WebGPU (máy ảo không có GPU), model tí hon.
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as ort from 'onnxruntime-web';
import { expect } from 'vitest';
import { PolicyError } from '../errors.ts';
import {
  MODEL_FILE,
  SPEC_FILE,
  type CacheLike,
  type CacheStorageLike,
} from '../onnx/model-cache.ts';
import type { OrtModule } from '../onnx/backend.ts';
import { parsePolicySpec } from '../spec.ts';

ort.env.wasm.numThreads = 1;

const dir = fileURLToPath(new URL('../../../../tools/export-onnx/tiny/', import.meta.url));
export const tinyModel = new Uint8Array(readFileSync(`${dir}tiny-act.onnx`));
export const tinySpecText = readFileSync(`${dir}tiny-act.policy.json`, 'utf8');
export const tinySpec = parsePolicySpec(JSON.parse(tinySpecText));
export const tinyFiles: Record<string, Uint8Array> = {
  [MODEL_FILE]: tinyModel,
  [SPEC_FILE]: new TextEncoder().encode(tinySpecText),
};

export const SHA_A = 'a'.repeat(40);
export const SHA_B = 'b'.repeat(40);
export const REPO = 'lab/act-so101';

/** Mã và detail của lỗi `PolicyError`; không lỗi thì `code = 'không lỗi'`. */
export async function codeOf(p: Promise<unknown>): Promise<{ code: string; detail: unknown }> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(PolicyError);
    return { code: (e as PolicyError).code, detail: (e as PolicyError).detail };
  }
  return { code: 'không lỗi', detail: null };
}

interface Entry {
  body: Uint8Array;
  headers: [string, string][];
}

/** Cache Storage trong bộ nhớ; `put` đọc hết luồng như trình duyệt (lỗi luồng thành lỗi `put`). */
export class MemCaches implements CacheStorageLike {
  readonly store = new Map<string, Map<string, Entry>>();
  failPut: ((req: string, n: number) => Error | null) | null = null;
  private puts = 0;
  open(name: string): Promise<CacheLike> {
    let m = this.store.get(name);
    if (m === undefined) {
      m = new Map();
      this.store.set(name, m);
    }
    const entries = m;
    return Promise.resolve({
      match: (req: string) => {
        const e = entries.get(req);
        return Promise.resolve(
          e === undefined ? undefined : new Response(e.body.slice(), { headers: e.headers }),
        );
      },
      put: async (req: string, res: Response) => {
        const body = new Uint8Array(await res.arrayBuffer());
        const err = this.failPut?.(req, ++this.puts) ?? null;
        if (err !== null) throw err;
        entries.set(req, { body, headers: [...res.headers.entries()] });
      },
    });
  }
  keys(): Promise<string[]> {
    return Promise.resolve([...this.store.keys()]);
  }
  delete(name: string): Promise<boolean> {
    return Promise.resolve(this.store.delete(name));
  }
}

export function chunked(bytes: Uint8Array, n: number): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) c.close();
      else {
        c.enqueue(bytes.slice(i, i + n));
        i += n;
      }
    },
  });
}

/** Hub giả: phục vụ file theo tên; `lie` báo sai content-length; `cutAfter` đứt luồng sau ngần ấy byte. */
export function fakeHub(
  files: Record<string, Uint8Array>,
  opts: { lie?: number; cutAfter?: number; size?: number; pathsInfoStatus?: number } = {},
): {
  fetch: (url: string, init?: { method?: string; body?: string }) => Promise<Response>;
  calls: string[];
} {
  const calls: string[] = [];
  const fetch = (url: string, init?: { method?: string; body?: string }): Promise<Response> => {
    calls.push(url);
    if (url.includes('/api/models/') && url.includes('/paths-info/')) {
      // `paths-info` của Hub: POST với `{ paths }`, trả size và mã LFS.
      if (init?.method !== 'POST') return Promise.resolve(new Response('', { status: 404 }));
      if (opts.pathsInfoStatus !== undefined)
        return Promise.resolve(new Response('err', { status: opts.pathsInfoStatus }));
      const paths = (JSON.parse(init.body ?? '{}') as { paths?: string[] }).paths ?? [];
      const out = paths
        .filter((p) => files[p] !== undefined)
        .map((p) => ({
          type: 'file',
          path: p,
          oid: '0'.repeat(40),
          size: p === MODEL_FILE && opts.size !== undefined ? opts.size : files[p]!.byteLength,
          lfs: { oid: 'e'.repeat(64), size: files[p]!.byteLength, pointerSize: 134 },
        }));
      return Promise.resolve(Response.json(out));
    }
    const file = url.slice(url.lastIndexOf('/') + 1);
    const body = files[file];
    if (body === undefined) return Promise.resolve(new Response('not found', { status: 404 }));
    let stream = chunked(body, 1024);
    if (opts.cutAfter !== undefined && file === MODEL_FILE) {
      let sent = 0;
      const cut = opts.cutAfter;
      stream = stream.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(c, ctl) {
            if (sent >= cut) ctl.error(new TypeError('network error'));
            else {
              sent += c.byteLength;
              ctl.enqueue(c);
            }
          },
        }),
      );
    }
    return Promise.resolve(
      new Response(stream, { headers: { 'content-length': String(opts.lie ?? body.length) } }),
    );
  };
  return { fetch, calls };
}

/** ORT thật, nhưng phiên mở bằng EP wasm; ghi lại EP mà backend xin. */
export function ortOnWasm(): OrtModule & { asked: unknown[] } {
  const asked: unknown[] = [];
  return {
    env: { wasm: {} },
    Tensor: ort.Tensor,
    InferenceSession: {
      create: (m: Uint8Array, o: { executionProviders: unknown }) => {
        asked.push(o.executionProviders);
        return ort.InferenceSession.create(m, { executionProviders: ['wasm'] });
      },
    },
    asked,
  } as unknown as OrtModule & { asked: unknown[] };
}
