// SPDX-License-Identifier: Apache-2.0
// Màn Train trên API giả (FakeHub + FakeJobs): ước chi phí, tạo job, theo dõi pha, log và loss, lỗi trong log,
// huỷ; lỗi 402/403 đi ra đúng mã; token không nằm trong trạng thái giao diện.
import type { HubAuth, TrainSpec } from '@faibotic/contracts';
import { createHubAuth } from '@faibotic/hub';
import { FAKE_HUB_URL, FakeHub } from '@faibotic/hub/testing';
import { createTrainService } from '@faibotic/train';
import { FakeJobs } from '@faibotic/train/testing';
import { describe, expect, it } from 'vitest';
import { HubStore } from '../hub/hub-store.ts';
import { TrainController, defaultOutputRepo, isTerminal } from './train-store.ts';

const TOKEN = 'hf_orgCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';

async function world(grant: 'ok' | 402 | 403 = 'ok') {
  const hub = new FakeHub();
  const jobs = new FakeJobs(FAKE_HUB_URL, hub.fetch);
  const mem = new Map<string, string>();
  const auth: HubAuth = createHubAuth({
    clientId: '',
    hubUrl: FAKE_HUB_URL,
    fetch: jobs.fetch,
    pkceStore: {
      get: (k) => mem.get(k) ?? null,
      set: (k, v) => void mem.set(k, v),
      remove: (k) => void mem.delete(k),
    },
  });
  hub.addOrg('lab', ['alice']);
  hub.addToken(TOKEN, {
    user: 'alice',
    role: 'fineGrained',
    scoped: [{ org: 'lab', permissions: ['repo.content.read', 'repo.write', 'job.write'] }],
  });
  jobs.grant(TOKEN, 'lab', grant);
  const store = new HubStore(auth, false);
  expect(await store.useOrgToken(TOKEN, 'lab')).toBe(true);
  const service = createTrainService({
    auth,
    hubUrl: FAKE_HUB_URL,
    scripts: { type: 'model', repo: 'faibotic/train-job', revision: '0'.repeat(40) },
    logReconnectMs: 5,
    logIdleMs: 30,
    logFollowIdleMs: 200,
  });
  const ctl = new TrainController(service, { pollMs: 10 });
  return { hub, jobs, store, ctl };
}

const SPEC: TrainSpec = {
  policy: 'act',
  dataset: 'lab/gap-khoi',
  outputRepo: 'lab/act-gap-khoi',
  steps: 200,
  batchSize: 8,
  flavor: 't4-small',
  timeoutSeconds: 2400,
};

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('hết giờ chờ');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('TrainController (WP-405) với API giả', () => {
  it('ước chi phí trần từ jobs/hardware: t4-small 40 phút ≈ 0,27 USD', async () => {
    const { ctl } = await world();
    await ctl.load();
    expect(ctl.getSnapshot().hardware?.map((h) => h.name)).toContain('t4-small');
    const est = await ctl.estimate('t4-small', 2400);
    expect(est?.maxCostUsd).toBeCloseTo(0.27, 2);
    ctl.dispose();
  });

  it('tạo job, theo dõi pha, log, loss, mã lỗi trong log; hoàn tất thì dừng theo dõi', async () => {
    const { jobs, ctl } = await world();
    const job = await ctl.create(SPEC);
    expect(job?.stage).toBe('SCHEDULING');
    const id = job!.id;
    expect(ctl.getSnapshot().current?.steps).toBe(200);
    jobs.setStage(id, 'RUNNING');
    jobs.appendLog(id, 'lerobot 0.6.1', 'step:100 smpl:800 ep:3 epch:0.5 loss:1.25 grdn:3.1');
    jobs.appendLog(id, 'step:200 smpl:1K ep:6 epch:1.0 loss:0.50 grdn:2.0');
    await until(() => (ctl.getSnapshot().current?.loss.length ?? 0) === 2);
    expect(ctl.getSnapshot().current?.job.stage).toBe('RUNNING');
    expect(ctl.getSnapshot().current?.loss).toEqual([
      { step: 100, loss: 1.25 },
      { step: 200, loss: 0.5 },
    ]);
    jobs.appendLog(id, 'FAIBOTIC_ERROR train.export_failed lệch 2e-3');
    jobs.setStage(id, 'ERROR', 'Job failed');
    await until(() => ctl.getSnapshot().current?.following === false);
    await until(() => isTerminal(ctl.getSnapshot().current!.job));
    expect(ctl.getSnapshot().current?.logError).toBe('train.export_failed');
    expect(ctl.getSnapshot().current?.job.message).toBe('Job failed');
    expect(JSON.stringify(ctl.getSnapshot())).not.toContain(TOKEN);
    ctl.dispose();
  });

  it('huỷ job đang chạy: pha CANCELED', async () => {
    const { jobs, ctl } = await world();
    const job = await ctl.create(SPEC);
    jobs.setStage(job!.id, 'RUNNING');
    await ctl.cancel();
    expect(ctl.getSnapshot().current?.job.stage).toBe('CANCELED');
    expect(jobs.requests.some((r) => r.method === 'POST' && r.path.endsWith('/cancel'))).toBe(true);
    ctl.dispose();
  });

  it('chọn lại job cũ trong danh sách', async () => {
    const { ctl } = await world();
    const a = await ctl.create(SPEC);
    await ctl.create({ ...SPEC, outputRepo: 'lab/act-2' });
    await ctl.select(a!.id);
    expect(ctl.getSnapshot().current?.job.id).toBe(a!.id);
    await ctl.load();
    expect(ctl.getSnapshot().jobs).toHaveLength(2);
    ctl.dispose();
  });

  it.each([
    [402, 'hub.payment_required'],
    [403, 'hub.forbidden_namespace'],
  ] as const)('tạo job bị %i: lỗi %s, không có job', async (grant, code) => {
    const { ctl } = await world(grant);
    await ctl.load();
    expect(ctl.getSnapshot().hardware).not.toBeNull();
    expect(await ctl.create(SPEC)).toBeNull();
    expect(ctl.getSnapshot().error?.code).toBe(code);
    expect(ctl.getSnapshot().current).toBeNull();
    ctl.dispose();
  });

  it('thiếu timeout: train.timeout_required trước khi gọi Hub', async () => {
    const { jobs, ctl } = await world();
    const before = jobs.requests.length;
    expect(await ctl.create({ ...SPEC, timeoutSeconds: 0 })).toBeNull();
    expect(ctl.getSnapshot().error?.code).toBe('train.timeout_required');
    expect(jobs.requests.length).toBe(before);
    ctl.dispose();
  });

  it('tên repo model mặc định', () => {
    expect(defaultOutputRepo('lab', 'lab/gap-khoi')).toBe('lab/act-gap-khoi');
    expect(defaultOutputRepo('lab', 'khong-co-gach')).toBe('');
  });
});

describe('HubStore', () => {
  it('token thiếu quyền tạo job: hub.missing_permission kèm quyền thiếu, không giữ phiên', async () => {
    const hub = new FakeHub();
    hub.addOrg('lab', ['bob']);
    hub.addToken(TOKEN, {
      user: 'bob',
      role: 'fineGrained',
      scoped: [{ org: 'lab', permissions: ['repo.content.read', 'repo.write'] }],
    });
    const auth = createHubAuth({
      clientId: '',
      hubUrl: FAKE_HUB_URL,
      fetch: hub.fetch,
      pkceStore: { get: () => null, set: () => undefined, remove: () => undefined },
    });
    const store = new HubStore(auth, false);
    expect(await store.useOrgToken(TOKEN, 'lab')).toBe(false);
    const s = store.getSnapshot();
    expect(s.session).toBeNull();
    expect(s.error?.code).toBe('hub.missing_permission');
    expect(String(s.error?.detail?.['missing'])).toContain('jobs.write');
    expect(JSON.stringify(s)).not.toContain(TOKEN);
  });
});

describe('TrainController: danh sách job (WP-U01, trạng thái đang tải, rỗng, lỗi)', () => {
  it('đang đọc → lỗi (có mã) → đọc lại → rỗng', async () => {
    let fail = true;
    let resolveList!: (v: []) => void;
    const service = {
      hardware: () => Promise.resolve([]),
      list: () =>
        fail
          ? Promise.reject(new Error('mạng'))
          : new Promise<[]>((r) => {
              resolveList = r;
            }),
    } as unknown as ConstructorParameters<typeof TrainController>[0];
    const ctl = new TrainController(service);
    expect(ctl.getSnapshot().jobsLoad).toBe('loading');
    await ctl.load();
    expect(ctl.getSnapshot().jobsLoad).toBe('failed');
    expect(ctl.getSnapshot().jobs).toBeNull();
    expect(ctl.getSnapshot().error?.code).toMatch(/^[a-z]+\.[a-z_]+$/);
    fail = false;
    const again = ctl.loadJobs();
    expect(ctl.getSnapshot().jobsLoad).toBe('loading');
    resolveList([]);
    await again;
    expect(ctl.getSnapshot()).toMatchObject({ jobsLoad: 'ready', jobs: [] });
  });
});
