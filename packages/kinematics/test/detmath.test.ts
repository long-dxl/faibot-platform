// SPDX-License-Identifier: Apache-2.0
// DMath (port fdlibm): sai ≤ 1 ulp so với Math.*, trùng bit trên mọi nền tảng (băm cố định),
// và mã FK/IK, cảnh bàn không gọi Math.sin/cos/atan/atan2/acos trực tiếp.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DMath } from '../src/index.ts';

const F = new Float64Array(1);
const U = new BigUint64Array(F.buffer);
const bits = (x: number) => {
  F[0] = x;
  return U[0]!;
};
const fromBits = (b: bigint) => {
  U[0] = b;
  return F[0]!;
};
const ulp = (a: number, b: number) => {
  if (Number.isNaN(a) && Number.isNaN(b)) return 0;
  const d = BigInt.asIntN(64, bits(a)) - BigInt.asIntN(64, bits(b));
  return Number(d < 0n ? -d : d);
};

/** Đầu vào chỉ tạo bằng phép nguyên và ghép bit, không phụ thuộc libm. */
function inputs(n: number): number[] {
  let s = 0x9e3779b97f4a7c15n;
  const next = () => {
    s ^= s << 13n;
    s &= 0xffffffffffffffffn;
    s ^= s >> 7n;
    s ^= s << 17n;
    s &= 0xffffffffffffffffn;
    return s;
  };
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const r = next();
    const mant = r & 0xfffffffffffffn;
    const sign = (r >> 63n) << 63n;
    // số mũ: phần lớn quanh |x| ∈ [2^-8, 2^6] (góc khớp), một phần trải rộng tới 2^±200
    const k = i % 8 === 7 ? Number((r >> 52n) % 401n) - 200 : Number((r >> 52n) % 15n) - 8;
    out.push(fromBits(sign | (BigInt(k + 1023) << 52n) | mant));
  }
  return out;
}

const SPECIAL = [
  0,
  -0,
  1,
  -1,
  0.5,
  -0.5,
  Math.PI,
  -Math.PI,
  Math.PI / 2,
  Math.PI / 4,
  1e-300,
  -5e-324,
];
const SPECIAL_ALL = [...SPECIAL, Infinity, -Infinity, NaN, 1.7976931348623157e308, 1e22, 823549.6];

describe('DMath tất định', () => {
  it('kinematics.detmath-ulp: sin/cos/atan/atan2/acos lệch Math.* không quá 1 ulp', () => {
    const xs = inputs(20000);
    let worst = 0;
    for (let i = 0; i < xs.length; i++) {
      const x = xs[i]!;
      const y = xs[(i * 7 + 3) % xs.length]!;
      const c = x - Math.trunc(x); // (-1, 1) cho acos
      worst = Math.max(
        worst,
        ulp(DMath.sin(x), Math.sin(x)),
        ulp(DMath.cos(x), Math.cos(x)),
        ulp(DMath.atan(x), Math.atan(x)),
        ulp(DMath.atan2(y, x), Math.atan2(y, x)),
        ulp(DMath.acos(c), Math.acos(c)),
      );
    }
    expect(worst).toBeLessThanOrEqual(1);
    for (const x of SPECIAL_ALL) {
      for (const f of ['sin', 'cos', 'atan', 'acos'] as const)
        expect(ulp(DMath[f](x), Math[f](x)), `${f}(${x})`).toBeLessThanOrEqual(1);
      for (const y of SPECIAL_ALL)
        expect(ulp(DMath.atan2(y, x), Math.atan2(y, x)), `atan2(${y}, ${x})`).toBeLessThanOrEqual(
          1,
        );
    }
    // dấu của 0 và giá trị đặc biệt giữ như Math.*
    expect(Object.is(DMath.sin(-0), -0)).toBe(true);
    expect(Object.is(DMath.atan2(-0, 1), -0)).toBe(true);
    expect(DMath.atan2(0, -1)).toBe(Math.PI);
    expect(DMath.cos(0)).toBe(1);
  });

  it('kinematics.detmath-bits: băm kết quả trùng giá trị chốt (giống nhau trên Mac ARM và Linux x86)', () => {
    const h = createHash('sha256');
    const xs = inputs(20000);
    const buf = new Float64Array(5);
    for (let i = 0; i < xs.length; i++) {
      const x = xs[i]!;
      const y = xs[(i * 7 + 3) % xs.length]!;
      buf[0] = DMath.sin(x);
      buf[1] = DMath.cos(x);
      buf[2] = DMath.atan(x);
      buf[3] = DMath.atan2(y, x);
      buf[4] = DMath.acos(x - Math.trunc(x));
      h.update(new Uint8Array(buf.buffer));
    }
    expect(h.digest('hex')).toBe(
      'c78a0b46b4b572b5487966dd4ac9d825b9212bcee55396eed0f9a9a0169dd2ae',
    );
  });

  it('kinematics.detmath-guard: FK/IK và cảnh bàn không gọi Math.sin/cos/tan/atan/atan2/acos/asin/exp/pow/log', () => {
    const banned =
      /(?<![\w$])Math\.(sin|cos|tan|atan2?|acos|asin|exp|expm1|pow|log|log1p|log2|log10|cbrt|sinh|cosh|tanh)\(/;
    const dirs = [
      resolve(import.meta.dirname, '../src'),
      resolve(import.meta.dirname, '../../sim/src/tabletop'),
    ];
    for (const dir of dirs)
      for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts') && n !== 'detmath.ts')) {
        const lines = readFileSync(resolve(dir, f), 'utf8').split('\n');
        lines.forEach((l, i) => {
          if (!l.trimStart().startsWith('//'))
            expect(banned.test(l), `${f}:${i + 1}: ${l.trim()}`).toBe(false);
        });
      }
  });
});
