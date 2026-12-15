// SPDX-License-Identifier: Apache-2.0
// WP-505 (PLAN 3.12 mục 1): main trao cổng policy và cổng camera cho control.worker; policy.worker chỉ tạo khi
// nạp lần đầu; đổi model thì worker và cổng mới, worker cũ bị kết thúc.
import { POLICY_WORKER_PORT as POLICY_SIDE } from '@faibotic/policy/link';
import { describe, expect, it } from 'vitest';
import { POLICY_WORKER_PORT, connectCamera, policyLinks, type WorkerLike } from './policy-links.ts';

class FakeWorker implements WorkerLike {
  readonly posted: { message: unknown; transfer: Transferable[] }[] = [];
  terminated = 0;
  postMessage(message: unknown, transfer: Transferable[]): void {
    this.posted.push({ message, transfer });
  }
  terminate(): void {
    this.terminated++;
  }
}

function setup() {
  const control = new FakeWorker();
  const spawned: FakeWorker[] = [];
  const channels: MessageChannel[] = [];
  const links = policyLinks(
    control,
    () => {
      const w = new FakeWorker();
      spawned.push(w);
      return w;
    },
    () => {
      const ch = new MessageChannel();
      channels.push(ch);
      return ch;
    },
  );
  return { control, spawned, channels, links };
}

describe('policyLinks', () => {
  it('chưa tạo policy.worker trước khi nạp; ensure tạo một lần và trao hai đầu cổng', () => {
    const { control, spawned, channels, links } = setup();
    expect(spawned).toHaveLength(0);
    links.ensure();
    links.ensure();
    expect(spawned).toHaveLength(1);
    const ch = channels[0]!;
    expect(spawned[0]!.posted).toEqual([
      { message: { type: POLICY_WORKER_PORT }, transfer: [ch.port2] },
    ]);
    expect(control.posted).toEqual([
      { message: { type: 'policy-port', port: ch.port1 }, transfer: [ch.port1] },
    ]);
    for (const c of channels) c.port1.close();
  });

  it('renew kết thúc worker cũ, tạo worker và cổng mới; dispose kết thúc worker hiện tại', () => {
    const { control, spawned, channels, links } = setup();
    links.ensure();
    links.renew();
    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.terminated).toBe(1);
    expect(spawned[1]!.terminated).toBe(0);
    expect(control.posted.map((p) => (p.message as { port: MessagePort }).port)).toEqual([
      channels[0]!.port1,
      channels[1]!.port1,
    ]);
    links.dispose();
    links.dispose();
    expect(spawned[1]!.terminated).toBe(1);
    for (const c of channels) c.port1.close();
  });

  it('khớp loại thông điệp mà policy.worker đợi', () => {
    expect(POLICY_WORKER_PORT).toBe(POLICY_SIDE);
  });
});

describe('connectCamera', () => {
  it('trao một đầu cho control.worker, đầu kia cho camera.worker', () => {
    const control = new FakeWorker();
    const got: MessagePort[] = [];
    const ch = new MessageChannel();
    connectCamera(
      control,
      (p) => got.push(p),
      () => ch,
    );
    expect(control.posted).toEqual([
      { message: { type: 'camera-port', port: ch.port1 }, transfer: [ch.port1] },
    ]);
    expect(got).toEqual([ch.port2]);
    ch.port1.close();
  });
});
