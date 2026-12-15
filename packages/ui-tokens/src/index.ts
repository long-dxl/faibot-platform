// SPDX-License-Identifier: Apache-2.0
// Token giao diện Faibotic, hai lớp theo design system web bản lean (F019):
//   Lớp 1, primitive: giá trị thô (`--p-*`), thành phần KHÔNG dùng trực tiếp.
//   Lớp 2, semantic: tên theo chức năng, theo chế độ sáng/tối, trỏ về primitive.
// `tokens.css` là bản CSS của cùng bộ số; test kiểm hai bản khớp nhau và đạt tương phản WCAG AA.
// Chữ phụ dùng màu đặc (đã trộn sẵn) thay cho rgba để tương phản đo được và ổn định trên mọi nền.
import './fonts.css';
import './tokens.css';

/** Lớp 1: primitive. Tên là biến CSS `--p-<tên>`. */
export const primitives = {
  'blue-900': '#032d6b',
  'blue-700': '#0849ac',
  'blue-400': '#4d8fe8',
  'blue-100': '#e8f0fe',
  'blue-tint-dark': '#18263f',

  'orange-800': '#9a3412',
  'orange-700': '#c2410c',
  'orange-400': '#fb923c',
  'orange-300': '#fdba74',
  'orange-50': '#fff1e8',
  'orange-tint-dark': '#2a1a10',

  'navy-950': '#0b0d18',
  'navy-900': '#0d1117',
  'navy-800': '#131824',
  'navy-700': '#1a1a2e',
  'navy-600': '#1a2438',
  white: '#ffffff',
  'gray-50': '#f5f5f7',
  'gray-100': '#ebebef',
  'gray-500': '#8a8a9e',
  'gray-600': '#60606e',
  'ink-400': '#999ba7',
  'ink-500': '#6b7183',
  'ink-100': '#dee0ed',
  'line-light': '#dcdde6',
  'line-dark': '#262c3b',

  'red-700': '#b91c1c',
  'red-400': '#f87171',
  'red-50': '#fef2f2',
  'red-tint-dark': '#2a1215',
  'amber-700': '#b45309',
  'amber-400': '#fbbf24',
  'amber-50': '#fffbeb',
  'amber-tint-dark': '#2a2010',
  'green-700': '#15803d',
  'green-400': '#4ade80',
  'green-50': '#f0fdf4',
  'green-tint-dark': '#0f2a1a',
} as const;

/** Một primitive màu. */
export type PrimitiveName = keyof typeof primitives;

/** Lớp 2: tên các token semantic; mỗi tên là một biến CSS `--<tên>`. */
export const COLOR_NAMES = [
  'primary',
  'on-primary',
  'primary-tint',
  'secondary',
  'accent',
  'accent-hover',
  'on-accent',
  'accent-tint',
  'bg',
  'surface',
  'fg',
  'muted',
  'muted-fg',
  'border',
  'border-strong',
  'danger',
  'on-danger',
  'danger-tint',
  'warn',
  'warn-tint',
  'success',
  'success-tint',
  'focus',
  'scene-bg',
] as const;

/** Một token semantic màu. */
export type ColorName = (typeof COLOR_NAMES)[number];

/** Hai chế độ màu. */
export type ColorScheme = 'light' | 'dark';

/** Ánh xạ semantic → primitive của một chế độ. */
export type SemanticMap = Readonly<Record<ColorName, PrimitiveName>>;

/** Bảng màu đã giải về mã hex. */
export type Palette = Readonly<Record<ColorName, string>>;

const lightMap: SemanticMap = {
  primary: 'blue-700',
  'on-primary': 'white',
  'primary-tint': 'blue-100',
  secondary: 'blue-700',
  accent: 'orange-700',
  'accent-hover': 'orange-800',
  'on-accent': 'white',
  'accent-tint': 'orange-50',
  bg: 'gray-50',
  surface: 'white',
  fg: 'navy-700',
  muted: 'gray-100',
  'muted-fg': 'gray-600',
  border: 'line-light',
  'border-strong': 'gray-500',
  danger: 'red-700',
  'on-danger': 'white',
  'danger-tint': 'red-50',
  warn: 'amber-700',
  'warn-tint': 'amber-50',
  success: 'green-700',
  'success-tint': 'green-50',
  focus: 'blue-700',
  'scene-bg': 'navy-600',
};

const darkMap: SemanticMap = {
  primary: 'blue-400',
  'on-primary': 'navy-950',
  'primary-tint': 'blue-tint-dark',
  secondary: 'blue-400',
  accent: 'orange-400',
  'accent-hover': 'orange-300',
  'on-accent': 'navy-950',
  'accent-tint': 'orange-tint-dark',
  bg: 'navy-950',
  surface: 'navy-800',
  fg: 'ink-100',
  muted: 'navy-900',
  'muted-fg': 'ink-400',
  border: 'line-dark',
  'border-strong': 'ink-500',
  danger: 'red-400',
  'on-danger': 'navy-950',
  'danger-tint': 'red-tint-dark',
  warn: 'amber-400',
  'warn-tint': 'amber-tint-dark',
  success: 'green-400',
  'success-tint': 'green-tint-dark',
  focus: 'blue-400',
  'scene-bg': 'navy-600',
};

/** Lớp 2 theo chế độ, ở dạng tên primitive (khớp `var(--p-…)` trong `tokens.css`). */
export const semantic: Readonly<Record<ColorScheme, SemanticMap>> = {
  light: lightMap,
  dark: darkMap,
};

function resolve(map: SemanticMap): Palette {
  const out = {} as Record<ColorName, string>;
  for (const name of COLOR_NAMES) out[name] = primitives[map[name]];
  return out;
}

/** Màu đã giải về hex theo chế độ sáng và tối; dùng cho canvas, đồ thị và phiên web. */
export const colors: Readonly<Record<ColorScheme, Palette>> = {
  light: resolve(lightMap),
  dark: resolve(darkMap),
};

/**
 * Token hiệu ứng theo chế độ, ngoài bộ màu chữ/nền (không kiểm tương phản): lưới nền, nền mờ của thanh nổi và panel
 * (`glass`), viền của chúng, bóng đổ. Chữ đặt trên `glass` dùng `fg`/`muted-fg`; `glass` gần đục (0,86) nên tương phản
 * gần bằng trên `surface`.
 */
export const effects = {
  light: {
    'grid-line': 'rgba(8, 73, 172, 0.06)',
    glass: 'rgba(255, 255, 255, 0.86)',
    'glass-border': 'rgba(26, 26, 46, 0.12)',
    'shadow-sm': '0 1px 3px rgba(8, 73, 172, 0.08), 0 1px 2px rgba(0, 0, 0, 0.04)',
    'shadow-md': '0 4px 16px rgba(8, 73, 172, 0.12), 0 2px 4px rgba(0, 0, 0, 0.06)',
    'shadow-lg': '0 20px 60px rgba(8, 73, 172, 0.16), 0 4px 12px rgba(0, 0, 0, 0.08)',
  },
  dark: {
    'grid-line': 'rgba(77, 143, 232, 0.07)',
    glass: 'rgba(19, 24, 36, 0.86)',
    'glass-border': 'rgba(255, 255, 255, 0.1)',
    'shadow-sm': '0 1px 3px rgba(0, 0, 0, 0.3)',
    'shadow-md': '0 4px 16px rgba(0, 0, 0, 0.4)',
    'shadow-lg': '0 20px 60px rgba(0, 0, 0, 0.6)',
  },
} as const satisfies Readonly<Record<ColorScheme, Readonly<Record<string, string>>>>;

/** Họ phông; tệp phông nằm trong gói (`fonts/`), nạp qua `fonts.css`. */
export const fonts = {
  sans: "'Montserrat', system-ui, -apple-system, 'Segoe UI', sans-serif",
  mono: "'JetBrains Mono', ui-monospace, SFMono-Regular, monospace",
} as const;

/** Khoảng cách, bội số 8 px. */
export const space = {
  s1: '8px',
  s2: '16px',
  s3: '24px',
  s4: '32px',
  s5: '40px',
  s6: '48px',
  s8: '64px',
} as const;

/** Bo góc: chuẩn 0.875rem; nút và ô nhỏ bớt 4 px; nhãn tròn hẳn. */
export const radius = {
  base: '0.875rem',
  sm: 'calc(0.875rem - 4px)',
  lg: 'calc(0.875rem + 6px)',
  pill: '999px',
} as const;

/** Cặp chữ/nền phải đạt WCAG AA 4,5:1 ở cả hai chế độ. */
export const TEXT_PAIRS: readonly (readonly [fg: ColorName, bg: ColorName])[] = [
  ['fg', 'bg'],
  ['fg', 'surface'],
  ['fg', 'muted'],
  ['muted-fg', 'bg'],
  ['muted-fg', 'surface'],
  ['muted-fg', 'muted'],
  ['primary', 'surface'],
  ['primary', 'bg'],
  ['primary', 'muted'],
  ['primary', 'primary-tint'],
  ['on-primary', 'primary'],
  ['on-accent', 'accent'],
  ['on-danger', 'danger'],
  ['danger', 'surface'],
  ['danger', 'danger-tint'],
  ['warn', 'surface'],
  ['warn', 'warn-tint'],
  ['success', 'surface'],
  ['success', 'success-tint'],
  ['secondary', 'surface'],
  ['fg', 'accent-tint'],
  ['fg', 'primary-tint'],
];

/** Cặp không phải chữ (viền ô nhập, vòng focus) phải đạt 3:1 theo WCAG 1.4.11. */
export const UI_PAIRS: readonly (readonly [fg: ColorName, bg: ColorName])[] = [
  ['focus', 'bg'],
  ['focus', 'surface'],
  ['border-strong', 'surface'],
  ['border-strong', 'bg'],
  ['accent', 'surface'],
];

/** Độ sáng tương đối theo WCAG 2.x của màu `#rrggbb`. */
export function relativeLuminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (m === null || m[1] === undefined) throw new Error(`Màu không hợp lệ: ${hex}`);
  const n = Number.parseInt(m[1], 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const [r = 0, g = 0, b = 0] = ch;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Tỉ lệ tương phản WCAG giữa hai màu `#rrggbb`, từ 1 tới 21. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
