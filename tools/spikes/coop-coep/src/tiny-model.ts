// SPDX-License-Identifier: Apache-2.0
// Model ONNX tí hon y = relu(x · W + b), x [1,4], W [4,3], b [3], ghi tay bằng mã hoá protobuf,
// để bài thử không cần tải model hay cài gói onnx. Dưới 1 KB.

/** Trọng số cố định, hàng = đầu vào, cột = đầu ra. */
export const W: readonly (readonly number[])[] = [
  [0.5, -1, 0.25],
  [1.5, 0.5, -0.75],
  [-2, 0.125, 1],
  [0.0625, 2, -0.5],
];
/** Bias cố định. */
export const B: readonly number[] = [0.1, -0.2, 0.3];

/** Kết quả mong đợi, tính bằng số thực 32 bit như ORT. */
export function expected(x: readonly number[]): number[] {
  return B.map((b, j) => {
    let acc = 0;
    for (let i = 0; i < 4; i += 1)
      acc = Math.fround(acc + Math.fround((x[i] ?? 0) * (W[i]?.[j] ?? 0)));
    return Math.max(0, Math.fround(acc + b));
  });
}

const enc = new TextEncoder();

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

const tagVarint = (field: number, n: number): number[] => [...varint(field << 3), ...varint(n)];
function tagBytes(field: number, bytes: ArrayLike<number>): number[] {
  return [...varint((field << 3) | 2), ...varint(bytes.length), ...Array.from(bytes)];
}
const tagStr = (field: number, s: string): number[] => tagBytes(field, enc.encode(s));

const FLOAT = 1; // TensorProto.DataType.FLOAT

function tensor(name: string, dims: number[], values: number[]): number[] {
  const raw = new Uint8Array(new Float32Array(values).buffer);
  return [
    ...dims.flatMap((d) => tagVarint(1, d)),
    ...tagVarint(2, FLOAT),
    ...tagStr(8, name),
    ...tagBytes(9, raw),
  ];
}

function valueInfo(name: string, dims: number[]): number[] {
  const shape = dims.flatMap((d) => tagBytes(1, tagVarint(1, d)));
  const tensorType = [...tagVarint(1, FLOAT), ...tagBytes(2, shape)];
  return [...tagStr(1, name), ...tagBytes(2, tagBytes(1, tensorType))];
}

function node(op: string, inputs: string[], output: string): number[] {
  return [
    ...inputs.flatMap((i) => tagStr(1, i)),
    ...tagStr(2, output),
    ...tagStr(3, op.toLowerCase()),
    ...tagStr(4, op),
  ];
}

/** Byte của model (ModelProto, IR 8, opset 17). */
export function tinyModel(): Uint8Array {
  const graph = [
    ...tagBytes(1, node('MatMul', ['x', 'W'], 'xw')),
    ...tagBytes(1, node('Add', ['xw', 'b'], 'xwb')),
    ...tagBytes(1, node('Relu', ['xwb'], 'y')),
    ...tagStr(2, 'tiny'),
    ...tagBytes(5, tensor('W', [4, 3], W.flat())),
    ...tagBytes(5, tensor('b', [3], [...B])),
    ...tagBytes(11, valueInfo('x', [1, 4])),
    ...tagBytes(12, valueInfo('y', [1, 3])),
  ];
  const model = [
    ...tagVarint(1, 8),
    ...tagStr(2, 'faibotic-spike'),
    ...tagBytes(7, graph),
    ...tagBytes(8, [...tagStr(1, ''), ...tagVarint(2, 17)]),
  ];
  return new Uint8Array(model);
}
