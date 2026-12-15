// SPDX-License-Identifier: Apache-2.0
// Màn Chạy (WP-505), phần chọn và tải model: đổi nhánh sang commit, tải vào cache có tiến độ, lần sau lấy từ
// cache không gọi mạng, lỗi có mã, huỷ; kiểm chữ ký policy với SO-101, fps và camera.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CacheLike, CacheStorageLike } from '@faibotic/policy/hub-model';
import type { PolicySpec } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { RunController, SO101_POLICY_NAMES, checkCompat } from './run-store.ts';

const TINY = join(import.meta.dirname, '../../../../tools/export-onnx/tiny');
const SPEC_JSON = readFileSync(join(TINY, 'tiny-act.policy.json'), 'utf8');
const ONNX = readFileSync(join(TINY, 'tiny-act.onnx'));
const SHA = 'b'.repeat(40);
const HUB = 'https://huggingface.co';

class MemCaches implements CacheStorageLike {
  readonly stores = new Map<string, Map<string, Response>>();
  open(name: string): Promise<CacheLike> {
    let m = this.stores.get(name);
    if (m === undefined) {
      m = new Map();
      this.stores.set(name, m);
    }
    const store = m;
    return Promise.resolve({
      match: (k: string) => Promise.resolve(store.get(k)?.clone()),
      put: async (k: string, r: Response) => {
        store.set(k, new Response(await r.arrayBuffer(), { headers: r.headers }));
      },
    });
  }
  keys(): Promise<string[]> {
    return Promise.resolve([...this.stores.keys()]);
  }
  delete(name: string): Promise<boolean> {
    return Promise.resolve(this.stores.delete(name));
  }
}

function hub(opts: { status?: number; size?: number } = {}) {
  const urls: string[] = [];
  const fetch = (url: string, init?: RequestInit): Promise<Response> => {
    urls.push(url.replace(HUB, ''));
    if (opts.status !== undefined)
      return Promise.resolve(new Response('x', { status: opts.status }));
    if (url.endsWith('/revision/main')) return Promise.resolve(Response.json({ sha: SHA }));
    // Số byte theo commit như Hub thật: POST, thân `{ paths }` (PLAN 3.12 mục 3).
    if (url.endsWith(`/paths-info/${SHA}`)) {
      if (init?.method !== 'POST') return Promise.resolve(new Response('x', { status: 404 }));
      const paths = (JSON.parse(init.body as string) as { paths: string[] }).paths;
      const size = opts.size ?? ONNX.byteLength;
      return Promise.resolve(
        Response.json(
          paths
            .filter((p) => p === 'model.onnx')
            .map((path) => ({ path, type: 'file', size, lfs: { oid: 'e'.repeat(64) } })),
        ),
      );
    }
    if (url.endsWith(`/resolve/${SHA}/model.policy.json`))
      return Promise.resolve(new Response(SPEC_JSON));
    if (url.endsWith(`/resolve/${SHA}/model.onnx`))
      return Promise.resolve(
        new Response(ONNX, { headers: { 'content-length': String(ONNX.byteLength) } }),
      );
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  return { fetch, urls };
}

describe('RunController (WP-505)', () => {
  it('nhánh main → commit; tải chữ ký và model có tiến độ; lần sau lấy từ cache', async () => {
    const h = hub();
    const caches = new MemCaches();
    const run = new RunController({ fetch: h.fetch, caches });
    const phases: string[] = [];
    run.subscribe(() => phases.push(run.getSnapshot().phase));
    expect(await run.load('lab-robot/act-gap-khoi')).toBe(true);
    const s = run.getSnapshot();
    expect(s.revision).toBe(SHA);
    expect(s.spec?.policyType).toBe('act');
    expect(s.progress?.loaded).toBe(ONNX.byteLength);
    expect(s.fromCache).toBe(false);
    expect(phases).toContain('resolving');
    expect(phases).toContain('downloading');
    expect(h.urls).toEqual([
      '/api/models/lab-robot/act-gap-khoi/revision/main',
      `/lab-robot/act-gap-khoi/resolve/${SHA}/model.policy.json`,
      `/api/models/lab-robot/act-gap-khoi/paths-info/${SHA}`,
      `/lab-robot/act-gap-khoi/resolve/${SHA}/model.onnx`,
    ]);
    h.urls.length = 0;
    expect(await run.load('lab-robot/act-gap-khoi', SHA)).toBe(true);
    expect(run.getSnapshot().fromCache).toBe(true);
    expect(h.urls).toEqual([]);
  });

  it.each([
    [404, 'hub.not_found'],
    [401, 'hub.unauthorized'],
  ])('Hub trả %i khi đổi nhánh: lỗi %s', async (status, code) => {
    const run = new RunController({ fetch: hub({ status }).fetch, caches: new MemCaches() });
    expect(await run.load('lab-robot/khong-co')).toBe(false);
    expect(run.getSnapshot().phase).toBe('error');
    expect(run.getSnapshot().error?.code).toBe(code);
  });

  it('thiếu file model: policy.load_failed', async () => {
    const run = new RunController({ fetch: hub().fetch, caches: new MemCaches() });
    expect(await run.load('lab-robot/act', 'c'.repeat(40))).toBe(false);
    expect(run.getSnapshot().error?.code).toBe('policy.load_failed');
  });

  it('Hub báo số byte khác số byte tải về: policy.load_failed, không lưu cache', async () => {
    const caches = new MemCaches();
    const run = new RunController({ fetch: hub({ size: ONNX.byteLength + 1 }).fetch, caches });
    expect(await run.load('lab-robot/act', SHA)).toBe(false);
    expect(run.getSnapshot().error?.code).toBe('policy.load_failed');
    expect(run.getSnapshot().error?.detail?.['reason']).toBe('size_mismatch');
    const again = new RunController({ fetch: hub().fetch, caches });
    expect(await again.load('lab-robot/act', SHA)).toBe(true);
    expect(again.getSnapshot().fromCache).toBe(false);
  });

  it('kiểm tên trước khi gọi mạng', () => {
    expect(RunController.checkInput('khong-gach', 'main')).toMatch(/namespace/);
    expect(RunController.checkInput('lab/a', 'a..b')).toMatch(/Revision/);
    expect(RunController.checkInput('lab/a', 'main')).toBeNull();
  });
});

describe('checkCompat', () => {
  const spec = JSON.parse(SPEC_JSON) as PolicySpec;

  it('model tí hon cần camera front, wrist: thiếu thì lỗi chặn', () => {
    const issues = checkCompat(spec, { fps: 30, cameras: [] });
    expect(issues.filter((i) => i.level === 'error').map((i) => i.text)).toEqual([
      expect.stringContaining('"front"'),
      expect.stringContaining('"wrist"'),
    ]);
  });

  it('đủ camera nhưng khác cỡ: chỉ cảnh báo đổi cỡ', () => {
    const cams = ['front', 'wrist'].map((name) => ({ name, width: 320, height: 240, fps: 30 }));
    const issues = checkCompat(spec, { fps: 30, cameras: cams });
    expect(issues.every((i) => i.level === 'warning')).toBe(true);
    expect(issues[0]?.text).toContain('320×240');
  });

  it('sai fps hoặc sai khớp: lỗi', () => {
    const bad = { ...spec, fps: 50, actionNames: ['a'], cameras: [] };
    const issues = checkCompat(bad, { fps: 30, cameras: [] });
    expect(issues.map((i) => i.level)).toEqual(['error', 'error']);
    expect(SO101_POLICY_NAMES).toEqual(spec.stateNames);
  });
});
