// SPDX-License-Identifier: Apache-2.0
// Hàm lượng giác tất định: sin, cos, atan, atan2, acos cho kết quả trùng bit trên mọi nền tảng.
//
// Lý do: Math.sin/cos/atan2/acos của V8 không trùng bit giữa Mac ARM và Linux x86 (lệch 1 ulp với cùng đối số;
// ví dụ Math.sin(-0.97500157…) = …686c trên macOS Apple Silicon, …686b trên Linux x64). IK của F012 khuếch đại lệch này
// nên golden so từng bit chỉ đạt trên máy đã sinh nó. Cài đặt dưới đây chỉ dùng + − × ÷ và Math.sqrt
// (IEEE 754 bắt buộc làm tròn đúng), không dùng libm của nền tảng.
//
// Port từ fdlibm 5.3 (netlib.org/fdlibm: k_sin.c, k_cos.c, s_sin.c, s_cos.c, e_rem_pio2.c, s_atan.c,
// e_atan2.c, e_acos.c), giữ nguyên hằng số và thứ tự phép tính; atan2 thêm bản sửa |y/x| > 2^60 như V8. Riêng nhánh |x| > 2^19·π/2 của rem_pio2
// thay __kernel_rem_pio2 bằng phép rút gọn BigInt với cùng bảng 2/π.
//
// fdlibm: Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
// Developed at SunSoft, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this software is freely granted, provided that this
// notice is preserved.

const F64 = new Float64Array(1);
const U32 = new Uint32Array(F64.buffer);
// Float64Array theo thứ tự byte của máy; mọi nền tảng JS hiện dùng little-endian nhưng vẫn dò cho chắc.
const HI = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 1 : 0;
const LO = 1 - HI;

/** Word cao (có dấu, như __HI trong fdlibm) */
const hiWord = (x: number): number => {
  F64[0] = x;
  return U32[HI]! | 0;
};
/** Word thấp (không dấu, như __LO) */
const loWord = (x: number): number => {
  F64[0] = x;
  return U32[LO]!;
};
const fromWords = (hi: number, lo: number): number => {
  U32[HI] = hi >>> 0;
  U32[LO] = lo >>> 0;
  return F64[0]!;
};

// ---------- k_sin.c ----------
const S1 = -1.66666666666666324348e-1;
const S2 = 8.33333333332248946124e-3;
const S3 = -1.98412698298579493134e-4;
const S4 = 2.75573137070700676789e-6;
const S5 = -2.50507602534068634195e-8;
const S6 = 1.58969099521155010221e-10;

function kernelSin(x: number, y: number, iy: number): number {
  const ix = hiWord(x) & 0x7fffffff;
  if (ix < 0x3e400000 && Math.trunc(x) === 0) return x;
  const z = x * x;
  const v = z * x;
  const r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
  if (iy === 0) return x + v * (S1 + z * r);
  return x - (z * (0.5 * y - v * r) - y - v * S1);
}

// ---------- k_cos.c ----------
const C1 = 4.16666666666666019037e-2;
const C2 = -1.38888888888741095749e-3;
const C3 = 2.48015872894767294178e-5;
const C4 = -2.75573143513906633035e-7;
const C5 = 2.0875723212981748279e-9;
const C6 = -1.13596475577881948265e-11;

function kernelCos(x: number, y: number): number {
  const ix = hiWord(x) & 0x7fffffff;
  if (ix < 0x3e400000 && Math.trunc(x) === 0) return 1;
  const z = x * x;
  const r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
  if (ix < 0x3fd33333) return 1 - (0.5 * z - (z * r - x * y));
  const qx = ix > 0x3fe90000 ? 0.28125 : fromWords(ix - 0x00200000, 0);
  const hz = 0.5 * z - qx;
  const a = 1 - qx;
  return a - (hz - (z * r - x * y));
}

// ---------- e_rem_pio2.c ----------
const TWO_OVER_PI = [
  0xa2f983, 0x6e4e44, 0x1529fc, 0x2757d1, 0xf534dd, 0xc0db62, 0x95993c, 0x439041, 0xfe5163,
  0xabdebb, 0xc561b7, 0x246e3a, 0x424dd2, 0xe00649, 0x2eea09, 0xd1921c, 0xfe1deb, 0x1cb129,
  0xa73ee8, 0x8235f5, 0x2ebb44, 0x84e99c, 0x7026b4, 0x5f7e41, 0x3991d6, 0x398353, 0x39f49c,
  0x845f8b, 0xbdf928, 0x3b1ff8, 0x97ffde, 0x05980f, 0xef2f11, 0x8b5a0a, 0x6d1f6d, 0x367ecf,
  0x27cb09, 0xb74f46, 0x3f669e, 0x5fea2d, 0x7527ba, 0xc7ebe5, 0xf17b3d, 0x0739f7, 0x8a5292,
  0xea6bfb, 0x5fb11f, 0x8d5d08, 0x560330, 0x46fc7b, 0x6babf0, 0xcfbc20, 0x9af436, 0x1da9e3,
  0x91615e, 0xe61b08, 0x659985, 0x5f14a0, 0x68408d, 0xffd880, 0x4d7327, 0x310606, 0x1556ca,
  0x73a8c9, 0x60e27b, 0xc08c6b,
];
const NPIO2_HW = [
  0x3ff921fb, 0x400921fb, 0x4012d97c, 0x401921fb, 0x401f6a7a, 0x4022d97c, 0x4025fdbb, 0x402921fb,
  0x402c463a, 0x402f6a7a, 0x4031475c, 0x4032d97c, 0x40346b9c, 0x4035fdbb, 0x40378fdb, 0x403921fb,
  0x403ab41b, 0x403c463a, 0x403dd85a, 0x403f6a7a, 0x40407e4c, 0x4041475c, 0x4042106c, 0x4042d97c,
  0x4043a28c, 0x40446b9c, 0x404534ac, 0x4045fdbb, 0x4046c6cb, 0x40478fdb, 0x404858eb, 0x404921fb,
];
const INVPIO2 = 6.36619772367581382433e-1;
const PIO2_1 = 1.57079632673412561417;
const PIO2_1T = 6.07710050650619224932e-11;
const PIO2_2 = 6.0771005063039659766e-11;
const PIO2_2T = 2.02226624879595063154e-21;
const PIO2_3 = 2.0222662487111664558e-21;
const PIO2_3T = 8.47842766036889956997e-32;

/** Phần dư x − n·π/2 dạng y0 + y1; trả về n. y là mảng 2 phần tử nhận kết quả. */
function remPio2(x: number, y: [number, number]): number {
  const hx = hiWord(x);
  const ix = hx & 0x7fffffff;
  if (ix <= 0x3fe921fb) {
    y[0] = x;
    y[1] = 0;
    return 0;
  }
  if (ix < 0x4002d97c) {
    if (hx > 0) {
      let z = x - PIO2_1;
      if (ix !== 0x3ff921fb) {
        y[0] = z - PIO2_1T;
        y[1] = z - y[0] - PIO2_1T;
      } else {
        z -= PIO2_2;
        y[0] = z - PIO2_2T;
        y[1] = z - y[0] - PIO2_2T;
      }
      return 1;
    }
    let z = x + PIO2_1;
    if (ix !== 0x3ff921fb) {
      y[0] = z + PIO2_1T;
      y[1] = z - y[0] + PIO2_1T;
    } else {
      z += PIO2_2;
      y[0] = z + PIO2_2T;
      y[1] = z - y[0] + PIO2_2T;
    }
    return -1;
  }
  if (ix <= 0x413921fb) {
    let t = Math.abs(x);
    const n = Math.trunc(t * INVPIO2 + 0.5);
    const fn = n;
    let r = t - fn * PIO2_1;
    let w = fn * PIO2_1T;
    if (n < 32 && ix !== NPIO2_HW[n - 1]) {
      y[0] = r - w;
    } else {
      const j = ix >> 20;
      y[0] = r - w;
      let i = j - ((hiWord(y[0]) >> 20) & 0x7ff);
      if (i > 16) {
        t = r;
        w = fn * PIO2_2;
        r = t - w;
        w = fn * PIO2_2T - (t - r - w);
        y[0] = r - w;
        i = j - ((hiWord(y[0]) >> 20) & 0x7ff);
        if (i > 49) {
          t = r;
          w = fn * PIO2_3;
          r = t - w;
          w = fn * PIO2_3T - (t - r - w);
          y[0] = r - w;
        }
      }
    }
    y[1] = r - y[0] - w;
    if (hx < 0) {
      y[0] = -y[0];
      y[1] = -y[1];
      return -n;
    }
    return n;
  }
  if (ix >= 0x7ff00000) {
    y[0] = y[1] = x - x;
    return 0;
  }
  const n = remPio2Large(Math.abs(x), y);
  if (hx < 0) {
    y[0] = -y[0];
    y[1] = -y[1];
    return -n;
  }
  return n;
}

let twoOverPiBig: bigint | undefined;
const TWO_OVER_PI_BITS = 24 * TWO_OVER_PI.length;
const PIO2_HI = 1.570796326794896558; // 0x3FF921FB54442D18
const PIO2_LO = 6.12323399573676603587e-17; // 0x3C91A62633145C07

/** 2^k chính xác, k nguyên trong khoảng chuẩn hoá. */
const pow2 = (k: number): number => fromWords((k + 1023) << 20, 0);
const ldexp = (v: number, k: number): number => {
  while (k > 1000) {
    v *= pow2(1000);
    k -= 1000;
  }
  while (k < -1000) {
    v *= pow2(-1000);
    k += 1000;
  }
  return v * pow2(k);
};
/** Tách Dekker: a = hi + lo, hi có 26 bit; dùng để nhân chính xác không cần FMA. */
const split = (a: number): [number, number] => {
  const c = 134217729 * a; // 2^27 + 1
  const hi = c - (c - a);
  return [hi, a - hi];
};

/** |x| > 2^19·π/2, hữu hạn: rút gọn chính xác bằng BigInt và 1584 bit của 2/π (cùng bảng của fdlibm). */
function remPio2Large(ax: number, y: [number, number]): number {
  if (twoOverPiBig === undefined) {
    let b = 0n;
    for (const w of TWO_OVER_PI) b = (b << 24n) | BigInt(w);
    twoOverPiBig = b;
  }
  // ax = m · 2^e, m nguyên 53 bit
  const hx = hiWord(ax);
  const e = ((hx >> 20) & 0x7ff) - 1075;
  const m = (BigInt((hx & 0xfffff) | 0x100000) << 32n) | BigInt(loWord(ax));
  // ax·2/π = m·T·2^(e − 1584); lấy phần lẻ theo mod 1 với tử số P, mẫu 2^shift
  const shift = BigInt(TWO_OVER_PI_BITS - e);
  const P = m * twoOverPiBig;
  let n = Number((P >> shift) & 3n);
  const one = 1n << shift;
  let f = P & (one - 1n);
  if (f >= one >> 1n) {
    f -= one;
    n = (n + 1) & 3;
  }
  // f·2^-shift ∈ [−1/2, 1/2): đưa về double-double (fh, fl) rồi nhân π/2
  const neg = f < 0n;
  const af = neg ? -f : f;
  const L = af.toString(2).length;
  const s = L - 110;
  const top = s >= 0 ? af >> BigInt(s) : af << BigInt(-s);
  const h = Number(top);
  const rest = top - BigInt(h);
  const sc = s - Number(shift);
  let fh = ldexp(h, sc);
  let fl = ldexp(Number(rest), sc);
  if (neg) {
    fh = -fh;
    fl = -fl;
  }
  // r = (fh + fl)·(PIO2_HI + PIO2_LO), phần chính fh·PIO2_HI tính chính xác bằng tách Dekker
  const p = fh * PIO2_HI;
  const [ah, al] = split(fh);
  const [bh, bl] = split(PIO2_HI);
  const pe = ah * bh - p + ah * bl + al * bh + al * bl;
  const t = pe + (fh * PIO2_LO + fl * PIO2_HI);
  y[0] = p + t;
  y[1] = t - (y[0] - p);
  return n;
}

// ---------- s_sin.c, s_cos.c ----------
const Y: [number, number] = [0, 0];

export function sin(x: number): number {
  const ix = hiWord(x) & 0x7fffffff;
  if (ix <= 0x3fe921fb) return kernelSin(x, 0, 0);
  if (ix >= 0x7ff00000) return x - x;
  const n = remPio2(x, Y);
  switch (n & 3) {
    case 0:
      return kernelSin(Y[0], Y[1], 1);
    case 1:
      return kernelCos(Y[0], Y[1]);
    case 2:
      return -kernelSin(Y[0], Y[1], 1);
    default:
      return -kernelCos(Y[0], Y[1]);
  }
}

export function cos(x: number): number {
  const ix = hiWord(x) & 0x7fffffff;
  if (ix <= 0x3fe921fb) return kernelCos(x, 0);
  if (ix >= 0x7ff00000) return x - x;
  const n = remPio2(x, Y);
  switch (n & 3) {
    case 0:
      return kernelCos(Y[0], Y[1]);
    case 1:
      return -kernelSin(Y[0], Y[1], 1);
    case 2:
      return -kernelCos(Y[0], Y[1]);
    default:
      return kernelSin(Y[0], Y[1], 1);
  }
}

// ---------- s_atan.c ----------
const ATANHI = [
  4.63647609000806093515e-1, 7.85398163397448278999e-1, 9.82793723247329054082e-1,
  1.570796326794896558,
];
const ATANLO = [
  2.26987774529616870924e-17, 3.06161699786838301793e-17, 1.39033110312309984516e-17,
  6.12323399573676603587e-17,
];
const AT = [
  3.33333333333329318027e-1, -1.99999999998764832476e-1, 1.42857142725034663711e-1,
  -1.1111110405462355788e-1, 9.09088713343650656196e-2, -7.69187620504482999495e-2,
  6.66107313738753120669e-2, -5.83357013379057348645e-2, 4.97687799461593236017e-2,
  -3.6531572744216915527e-2, 1.62858201153657823623e-2,
];

export function atan(x: number): number {
  const hx = hiWord(x);
  const ix = hx & 0x7fffffff;
  let id: number;
  if (ix >= 0x44100000) {
    if (ix > 0x7ff00000 || (ix === 0x7ff00000 && loWord(x) !== 0)) return x + x;
    return hx > 0 ? ATANHI[3]! + ATANLO[3]! : -ATANHI[3]! - ATANLO[3]!;
  }
  if (ix < 0x3fdc0000) {
    if (ix < 0x3e200000) return x;
    id = -1;
  } else {
    x = Math.abs(x);
    if (ix < 0x3ff30000) {
      if (ix < 0x3fe60000) {
        id = 0;
        x = (2 * x - 1) / (2 + x);
      } else {
        id = 1;
        x = (x - 1) / (x + 1);
      }
    } else if (ix < 0x40038000) {
      id = 2;
      x = (x - 1.5) / (1 + 1.5 * x);
    } else {
      id = 3;
      x = -1 / x;
    }
  }
  const z = x * x;
  const w = z * z;
  const s1 = z * (AT[0]! + w * (AT[2]! + w * (AT[4]! + w * (AT[6]! + w * (AT[8]! + w * AT[10]!)))));
  const s2 = w * (AT[1]! + w * (AT[3]! + w * (AT[5]! + w * (AT[7]! + w * AT[9]!))));
  if (id < 0) return x - x * (s1 + s2);
  const r = ATANHI[id]! - (x * (s1 + s2) - ATANLO[id]! - x);
  return hx < 0 ? -r : r;
}

// ---------- e_atan2.c ----------
const TINY = 1.0e-300;
const PI_O_4 = 7.85398163397448279e-1;
const PI_O_2 = 1.570796326794896558;
const PI = 3.141592653589793; // 0x400921FB54442D18
const PI_LO = 1.2246467991473532e-16; // 0x3CA1A62633145C07

export function atan2(y: number, x: number): number {
  const hx = hiWord(x);
  const ix = hx & 0x7fffffff;
  const lx = loWord(x);
  const hy = hiWord(y);
  const iy = hy & 0x7fffffff;
  const ly = loWord(y);
  if (
    (ix | ((lx | -lx) >>> 31)) >>> 0 > 0x7ff00000 ||
    (iy | ((ly | -ly) >>> 31)) >>> 0 > 0x7ff00000
  )
    return x + y;
  if (((hx - 0x3ff00000) | lx) === 0) return atan(y);
  const m = ((hy >> 31) & 1) | ((hx >> 30) & 2);
  if ((iy | ly) === 0) {
    switch (m) {
      case 0:
      case 1:
        return y;
      case 2:
        return PI + TINY;
      default:
        return -PI - TINY;
    }
  }
  if ((ix | lx) === 0) return hy < 0 ? -PI_O_2 - TINY : PI_O_2 + TINY;
  if (ix === 0x7ff00000) {
    if (iy === 0x7ff00000) {
      switch (m) {
        case 0:
          return PI_O_4 + TINY;
        case 1:
          return -PI_O_4 - TINY;
        case 2:
          return 3 * PI_O_4 + TINY;
        default:
          return -3 * PI_O_4 - TINY;
      }
    }
    switch (m) {
      case 0:
        return 0;
      case 1:
        return -0;
      case 2:
        return PI + TINY;
      default:
        return -PI - TINY;
    }
  }
  if (iy === 0x7ff00000) return hy < 0 ? -PI_O_2 - TINY : PI_O_2 + TINY;
  const k = (iy - ix) >> 20;
  let z: number;
  let mm = m;
  if (k > 60) {
    // Như V8 và FreeBSD msun (sửa sau fdlibm 5.3): |y/x| > 2^60 thì kết quả ±π/2, bỏ nhánh x < 0
    z = PI_O_2 + 0.5 * PI_LO;
    mm &= 1;
  } else if (hx < 0 && k < -60) z = 0;
  else z = atan(Math.abs(y / x));
  switch (mm) {
    case 0:
      return z;
    case 1:
      return -z;
    case 2:
      return PI - (z - PI_LO);
    default:
      return z - PI_LO - PI;
  }
}

// ---------- e_acos.c ----------
const PIO2_HI_A = 1.570796326794896558;
const PIO2_LO_A = 6.12323399573676603587e-17;
const PS0 = 1.66666666666666657415e-1;
const PS1 = -3.25565818622400915405e-1;
const PS2 = 2.01212532134862925881e-1;
const PS3 = -4.00555345006794114027e-2;
const PS4 = 7.91534994289814532176e-4;
const PS5 = 3.4793310759602116757e-5;
const QS1 = -2.40339491173441421878;
const QS2 = 2.02094576023350569471;
const QS3 = -6.8828397160545329303e-1;
const QS4 = 7.70381505559019352791e-2;

export function acos(x: number): number {
  const hx = hiWord(x);
  const ix = hx & 0x7fffffff;
  if (ix >= 0x3ff00000) {
    if (((ix - 0x3ff00000) | loWord(x)) === 0) return hx > 0 ? 0 : PI + 2 * PIO2_LO_A;
    return (x - x) / (x - x);
  }
  if (ix < 0x3fe00000) {
    if (ix <= 0x3c600000) return PIO2_HI_A + PIO2_LO_A;
    const z = x * x;
    const p = z * (PS0 + z * (PS1 + z * (PS2 + z * (PS3 + z * (PS4 + z * PS5)))));
    const q = 1 + z * (QS1 + z * (QS2 + z * (QS3 + z * QS4)));
    const r = p / q;
    return PIO2_HI_A - (x - (PIO2_LO_A - x * r));
  }
  if (hx < 0) {
    const z = (1 + x) * 0.5;
    const p = z * (PS0 + z * (PS1 + z * (PS2 + z * (PS3 + z * (PS4 + z * PS5)))));
    const q = 1 + z * (QS1 + z * (QS2 + z * (QS3 + z * QS4)));
    const s = Math.sqrt(z);
    const r = p / q;
    const w = r * s - PIO2_LO_A;
    return PI - 2 * (s + w);
  }
  const z = (1 - x) * 0.5;
  const s = Math.sqrt(z);
  const df = fromWords(hiWord(s), 0);
  const c = (z - df * df) / (s + df);
  const p = z * (PS0 + z * (PS1 + z * (PS2 + z * (PS3 + z * (PS4 + z * PS5)))));
  const q = 1 + z * (QS1 + z * (QS2 + z * (QS3 + z * QS4)));
  const r = p / q;
  const w = r * s + c;
  return 2 * (df + w);
}

/** Thay cho Math.* ở mọi chỗ cần trùng bit giữa các nền tảng (FK/IK, mô phỏng bàn). */
export const DMath = { sin, cos, atan, atan2, acos } as const;
