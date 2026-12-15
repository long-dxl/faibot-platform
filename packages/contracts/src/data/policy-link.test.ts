// SPDX-License-Identifier: Apache-2.0
// Cổng policy: kiểu thông điệp đúng hình dạng đã chốt, chỉ dùng mã lỗi C11 sẵn có.
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { ContractError } from '../infra/errors.ts';
import { POLICY_ERROR_CODES, type ActionChunk } from './policy.ts';
import {
  POLICY_LINK_VERSION,
  type PolicyLinkFromPolicy,
  type PolicyLinkToPolicy,
  type PolicySelfTest,
} from './policy-link.ts';

describe('policy-link', () => {
  it('phiên bản 1; năm lệnh, hai loại trả lời', () => {
    expect(POLICY_LINK_VERSION).toBe(1);
    expectTypeOf<PolicyLinkToPolicy['type']>().toEqualTypeOf<
      'open' | 'infer' | 'cancel' | 'reset' | 'dispose'
    >();
    expectTypeOf<PolicyLinkFromPolicy['type']>().toEqualTypeOf<'ack' | 'phase'>();
    expectTypeOf<Extract<PolicyLinkFromPolicy, { type: 'phase' }>['phase']>().toEqualTypeOf<
      'session' | 'warmup' | 'self_test'
    >();
  });

  it('ack: thành công mang spec/selfTest/chunk tuỳ lệnh; thất bại mang ContractError', () => {
    const chunk: ActionChunk = {
      tick: 0,
      steps: 1,
      actionDim: 1,
      actions: new Float32Array(1),
      inferenceMs: 1,
    };
    const st: PolicySelfTest = { p95Ms: 40, warmupMs: 972, runs: 20, thresholdMs: 100 };
    const ok: PolicyLinkFromPolicy[] = [
      { type: 'ack', seq: 1, ok: true, selfTest: st },
      { type: 'ack', seq: 2, ok: true, chunk },
      { type: 'ack', seq: 3, ok: true },
    ];
    expect(ok).toHaveLength(3);
    const fail: Extract<PolicyLinkFromPolicy, { ok: false }> = {
      type: 'ack',
      seq: 4,
      ok: false,
      error: { code: 'policy.load_failed', message: 'x', detail: { reason: 'not_cached' } },
    };
    expectTypeOf(fail.error).toEqualTypeOf<ContractError>();
    // Các lý do của cổng đi trong `detail.reason`, không thêm mã lỗi mới.
    for (const c of ['policy.load_failed', 'policy.busy', 'policy.aborted', 'policy.timeout'])
      expect(POLICY_ERROR_CODES).toContain(c);
  });

  it('không có token, URL hay tiến độ tải trên cổng', () => {
    type Open = Extract<PolicyLinkToPolicy, { type: 'open' }>;
    expectTypeOf<keyof Open>().toEqualTypeOf<
      'type' | 'seq' | 'version' | 'repo' | 'revision' | 'selfTest'
    >();
  });
});
