// SPDX-License-Identifier: Apache-2.0
// C13: hằng của giao thức bridge nhất quán; kiểu thông điệp dựng được đúng như đặc tả.
import { describe, expect, expectTypeOf, it } from 'vitest';
import { POLICY_ERROR_CODES, type PolicySpec } from '../data/policy.ts';
import {
  BRIDGE_AUTH_TIMEOUT_MS,
  BRIDGE_BINARY_MAGIC,
  BRIDGE_CLOSE,
  BRIDGE_ERROR_CODES,
  BRIDGE_HELLO_MAX_BYTES,
  BRIDGE_MAX_HEADER_BYTES,
  BRIDGE_MAX_MESSAGE_BYTES,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_TOKEN_TTL_S,
  type BridgeHello,
  type BridgeObsHeader,
  type BridgeServerText,
  type BridgeWelcome,
} from './bridge.ts';

const spec: PolicySpec = {
  policyType: 'act',
  stateNames: ['a.pos'],
  actionNames: ['a.pos'],
  cameras: [{ name: 'front', width: 4, height: 2 }],
  chunkSize: 10,
  nActionSteps: 10,
  fps: 30,
  needsTask: false,
};

describe('contracts.bridge (C13)', () => {
  it('mã đóng nằm trong dải ứng dụng 4000–4999 và không trùng nhau', () => {
    const codes = Object.values(BRIDGE_CLOSE);
    for (const c of codes) {
      expect(c).toBeGreaterThanOrEqual(4000);
      expect(c).toBeLessThan(5000);
    }
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('mã lỗi bridge là tập con của mã C11', () => {
    for (const c of BRIDGE_ERROR_CODES) expect(POLICY_ERROR_CODES).toContain(c);
  });

  it('giới hạn hợp lý: hello nhỏ, đóng trong 5 s, token 8 giờ', () => {
    expect(BRIDGE_PROTOCOL_VERSION).toBe(1);
    expect(BRIDGE_HELLO_MAX_BYTES).toBeLessThan(BRIDGE_MAX_HEADER_BYTES);
    expect(BRIDGE_MAX_HEADER_BYTES).toBeLessThan(BRIDGE_MAX_MESSAGE_BYTES);
    expect(BRIDGE_AUTH_TIMEOUT_MS).toBeLessThanOrEqual(5000);
    expect(BRIDGE_TOKEN_TTL_S).toBe(8 * 3600);
    expect(BRIDGE_BINARY_MAGIC).toHaveLength(4);
  });

  it('hello chỉ nhận đúng một trong key hoặc token', () => {
    const byKey: BridgeHello = { type: 'hello', v: 1, key: 'k' };
    const byToken: BridgeHello = { type: 'hello', v: 1, token: 't' };
    expect('key' in byKey && !('token' in byKey)).toBe(true);
    expect('token' in byToken).toBe(true);
    const welcome: BridgeWelcome = {
      type: 'welcome',
      v: 1,
      token: 't',
      expiresAtMs: 0,
      spec,
      maxMessageBytes: BRIDGE_MAX_MESSAGE_BYTES,
    };
    expectTypeOf(welcome).toMatchTypeOf<BridgeServerText>();
    const obs: BridgeObsHeader = {
      type: 'obs',
      v: 1,
      seq: 0,
      tick: 0,
      tMs: 0,
      state: 1,
      images: [{ name: 'front', encoding: 'raw', width: 4, height: 2, bytes: 24 }],
    };
    expect(obs.images[0]?.bytes).toBe(4 * 2 * 3);
  });
});
