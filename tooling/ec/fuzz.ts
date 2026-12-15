// SPDX-License-Identifier: Apache-2.0
// Bộ sinh fuzz dùng chung cho đầu vào JSON (layout, calibration, meta dataset, model.policy.json...): đột biến một
// mẫu hợp lệ (xoá khoá, đổi kiểu, số biên, khoá `__proto__`/`constructor`), văn bản JSON bị cắt hoặc lật byte.
// fast-check (MIT) chỉ là devDependency; không nhập file này từ mã sản phẩm.
import fc from 'fast-check';

type Key = string | number;

/** Mọi đường (dãy khoá) tới nút đối tượng hoặc mảng trong `v`, gồm gốc `[]`. */
function containers(v: unknown, at: Key[] = [], out: Key[][] = []): Key[][] {
  if (typeof v !== 'object' || v === null) return out;
  out.push(at);
  if (Array.isArray(v)) v.forEach((x, i) => containers(x, [...at, i], out));
  else
    for (const k of Object.keys(v)) containers((v as Record<string, unknown>)[k], [...at, k], out);
  return out;
}

/** Mọi đường tới mọi nút (lá và nút trong), trừ gốc. */
function nodes(v: unknown, at: Key[] = [], out: Key[][] = []): Key[][] {
  if (typeof v !== 'object' || v === null) return out;
  const keys: Key[] = Array.isArray(v) ? v.map((_, i) => i) : Object.keys(v);
  for (const k of keys) {
    out.push([...at, k]);
    nodes((v as Record<Key, unknown>)[k], [...at, k], out);
  }
  return out;
}

function get(root: unknown, path: readonly Key[]): unknown {
  let v = root;
  for (const k of path) v = (v as Record<Key, unknown>)[k];
  return v;
}

/** Đặt thuộc tính riêng (kể cả `__proto__`: tạo khoá thật như `JSON.parse`, không đổi prototype). */
function setOwn(obj: object, k: Key, value: unknown): void {
  Object.defineProperty(obj, k, { value, enumerable: true, writable: true, configurable: true });
}

/** Giá trị "khó": số biên, chuỗi rỗng, tên khoá nguy hiểm, cấu trúc rỗng, chuỗi dài. */
export const nastyJson: fc.Arbitrary<unknown> = fc.constantFrom<unknown>(
  null,
  true,
  false,
  0,
  -0,
  -1,
  0.5,
  -2.5,
  255,
  256,
  4095,
  4096,
  32767,
  32768,
  65535,
  65536,
  2 ** 31,
  -(2 ** 31),
  Number.MAX_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER + 2,
  1e308,
  -1e308,
  5e-324,
  '',
  ' ',
  '0',
  '1',
  'NaN',
  'null',
  '__proto__',
  'x'.repeat(4096),
  'đ\u0000￿',
  [],
  {},
  [[]],
  [null],
  { '': null },
);

/** Giá trị không biểu diễn được bằng văn bản JSON, cho đích nhận đối tượng đã parse (đi qua postMessage...). */
export const nonJsonValue: fc.Arbitrary<unknown> = fc.constantFrom<unknown>(
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  undefined,
);

/** `bigint`: không có trong JSON lẫn `postMessage` của dữ liệu cấu hình, chỉ thêm khi đích nhận giá trị JS bất kỳ. */
const bigintValue: fc.Arbitrary<unknown> = fc.constantFrom<unknown>(10n, -(2n ** 70n));

const dangerousKey = fc.constantFrom('__proto__', 'constructor', 'prototype', 'toString', '');

/** Một phép đột biến; chỉ số chọn đường được lấy theo modulo số đường lúc áp. */
type Op =
  | { readonly op: 'delete'; readonly at: number }
  | { readonly op: 'replace'; readonly at: number; readonly value: unknown }
  | { readonly op: 'add'; readonly at: number; readonly key: string; readonly value: unknown }
  | { readonly op: 'wrap' }
  | { readonly op: 'root'; readonly value: unknown };

export interface MutantOptions {
  /** Thêm NaN, vô cực, `undefined` (đích nhận đối tượng, không nhận văn bản). Mặc định `false`. */
  readonly nonJson?: boolean;
  /** Thêm bigint (cần `nonJson`). Mặc định `false`: bigint không đi qua đường JSON nào của core. */
  readonly bigint?: boolean;
  /** Số phép đột biến tối đa mỗi ca. Mặc định 3. */
  readonly maxOps?: number;
}

function valueArb(o: MutantOptions): fc.Arbitrary<unknown> {
  const parts: fc.Arbitrary<unknown>[] = [nastyJson, fc.jsonValue({ maxDepth: 2 })];
  if (o.nonJson) parts.push(nonJsonValue);
  if (o.nonJson && o.bigint) parts.push(bigintValue);
  return fc.oneof(...parts);
}

function opArb(o: MutantOptions): fc.Arbitrary<Op> {
  const v = valueArb(o);
  return fc.oneof(
    { weight: 3, arbitrary: fc.record({ op: fc.constant('delete' as const), at: fc.nat() }) },
    {
      weight: 5,
      arbitrary: fc.record({ op: fc.constant('replace' as const), at: fc.nat(), value: v }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        op: fc.constant('add' as const),
        at: fc.nat(),
        key: fc.oneof(dangerousKey, fc.string({ maxLength: 8 })),
        value: v,
      }),
    },
    { weight: 1, arbitrary: fc.constant({ op: 'wrap' as const }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant('root' as const), value: v }) },
  );
}

/** Giá trị chèn được sao sâu: hằng dùng chung (`[]`, `{}`) không bị đột biến tại chỗ làm bẩn các ca sau. */
function fresh<T>(v: T): T {
  return structuredClone(v);
}

function apply(root: unknown, op: Op): unknown {
  switch (op.op) {
    case 'wrap':
      return [root];
    case 'root':
      return fresh(op.value);
    case 'delete':
    case 'replace': {
      const all = nodes(root);
      const path = all[op.at % Math.max(1, all.length)];
      if (path === undefined) return op.op === 'replace' ? fresh(op.value) : root;
      const parent = get(root, path.slice(0, -1)) as Record<Key, unknown> | unknown[];
      const k = path[path.length - 1]!;
      if (op.op === 'replace') setOwn(parent, k, fresh(op.value));
      else if (Array.isArray(parent)) parent.splice(Number(k), 1);
      else delete parent[k];
      return root;
    }
    case 'add': {
      const all = containers(root);
      const path = all[op.at % Math.max(1, all.length)];
      if (path === undefined) return root;
      const target = get(root, path) as object;
      if (Array.isArray(target)) target.push(fresh(op.value));
      else setOwn(target, op.key, fresh(op.value));
      return root;
    }
  }
}

/** Bản sao sâu giữ khoá `__proto__` là khoá riêng (structuredClone làm được; JSON không bị đụng). */
function clone<T>(v: T): T {
  return structuredClone(v);
}

/**
 * Đối tượng đột biến từ mẫu hợp lệ `valid` (1 tới `maxOps` phép). Mẫu không bị sửa. Kết quả có thể vẫn hợp lệ:
 * đích phải hoặc nhận, hoặc từ chối bằng lỗi đúng hợp đồng.
 */
export function jsonMutant(valid: unknown, o: MutantOptions = {}): fc.Arbitrary<unknown> {
  return fc
    .array(opArb(o), { minLength: 1, maxLength: o.maxOps ?? 3 })
    .map((ops) => ops.reduce<unknown>((acc, op) => apply(acc, op), clone(valid)));
}

/**
 * Văn bản JSON cho đích nhận chuỗi: đột biến cấu trúc rồi `JSON.stringify` (khoá `__proto__` vẫn nằm trong văn bản),
 * cắt cụt văn bản hợp lệ, lật một ký tự, hoặc chuỗi bất kỳ.
 */
export function jsonTextMutant(valid: unknown, o: MutantOptions = {}): fc.Arbitrary<string> {
  const text = JSON.stringify(valid, null, 2);
  return fc.oneof(
    { weight: 6, arbitrary: jsonMutant(valid, o).map((v) => JSON.stringify(v) ?? 'undefined') },
    { weight: 2, arbitrary: fc.nat({ max: text.length }).map((n) => text.slice(0, n)) },
    {
      weight: 2,
      arbitrary: fc
        .tuple(fc.nat({ max: Math.max(0, text.length - 1) }), fc.integer({ min: 0, max: 0xffff }))
        .map(([i, c]) => text.slice(0, i) + String.fromCharCode(c) + text.slice(i + 1)),
    },
    { weight: 1, arbitrary: fc.string({ maxLength: 64 }) },
  );
}

export { fc };
