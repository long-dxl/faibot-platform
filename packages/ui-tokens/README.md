# @faibotic/ui-tokens

Token giao diện Faibotic theo design system web bản lean, hai lớp:

- Lớp 1, primitive (`--p-*`): giá trị thô (xanh `#0849AC`, cam `#C2410C`, nền `#F5F5F7`, chữ `#1A1A2E`…). Thành phần không dùng trực tiếp.
- Lớp 2, semantic (`--primary`, `--accent`, `--bg`, `--fg`, `--muted-fg`, `--border-strong`…): tên theo chức năng, trỏ về primitive, có sáng và tối. Mặc định theo hệ thống; đặt `data-theme="light"` hoặc `"dark"` trên `<html>` để ép.

Bo góc `--radius` 0.875rem (`--radius-sm`, `--radius-lg`, `--radius-pill`). Phông: Montserrat (chữ) và JetBrains Mono (số, nhãn trạng thái), tự đóng gói trong `fonts/`, bộ ký tự vietnamese, latin-ext, latin, chỉ woff2; không gọi CDN.

Cách dùng:

- Ứng dụng Vite: `import '@faibotic/ui-tokens'` nạp `fonts.css` và `tokens.css`.
- Web hoặc công cụ khác: `@faibotic/ui-tokens/tokens.css`, `@faibotic/ui-tokens/fonts.css`, hoặc `@faibotic/ui-tokens/tokens.json` (primitive, ánh xạ semantic, màu đã giải về hex).
- `colors.light` / `colors.dark` trong TypeScript dùng cho canvas và đồ thị.

Test kiểm CSS, JSON khớp TypeScript, semantic chỉ trỏ về primitive, mọi cặp chữ/nền đạt WCAG AA 4,5:1 và viền/focus đạt 3:1.

```sh
pnpm vitest run --project @faibotic/ui-tokens
```

## Giấy phép phông

Montserrat (The Montserrat Project Authors) và JetBrains Mono (The JetBrains Mono Project Authors), SIL Open Font License 1.1. Văn bản giấy phép đi kèm: `fonts/montserrat/OFL.txt`, `fonts/jetbrains-mono/OFL.txt`. Phông phân phối nguyên bản, không bán riêng.
