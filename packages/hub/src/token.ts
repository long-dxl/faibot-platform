// SPDX-License-Identifier: Apache-2.0
// `HubToken` (C10): token bọc kín. In, ghép chuỗi, `JSON.stringify`, `console.log` hay `structuredClone`
// đều không lộ token; chỉ `reveal()` trả token thật.
import { HUB_TOKEN_MASK, type HubToken } from './contracts.ts';

class SealedToken implements HubToken {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return HUB_TOKEN_MASK;
  }

  toJSON(): string {
    return HUB_TOKEN_MASK;
  }

  /** `console.log`/`util.inspect` của Node. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return HUB_TOKEN_MASK;
  }
}

/** Bọc token thật. */
export function sealToken(value: string): HubToken {
  return new SealedToken(value);
}
