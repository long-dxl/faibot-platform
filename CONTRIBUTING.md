# Đóng góp

Cảm ơn bạn quan tâm. Repo này là phần mềm chạy trên trình duyệt cho tay robot SO-101, tương thích LeRobot 0.6.1.

## Cài và kiểm

Cần Node 26 và pnpm 12.21.0.

```sh
npm i -g pnpm@12.21.0
pnpm i
pnpm verify      # lint, typecheck, SPDX, file nội bộ, unit test: đúng các bước CI chạy cho PR
```

Không cần phần cứng: mọi test chạy trên bus servo ảo và camera giả.

## Quy ước

- TypeScript `strict`; test viết cùng code; `pnpm verify` xanh trước khi mở PR.
- File nguồn mới có dòng `// SPDX-License-Identifier: Apache-2.0` ở đầu.
- Phụ thuộc giữa các gói đi một chiều (bảng `ALLOW` trong `tooling/eslint/configs.js`). Lint từ chối import ngược.
- `packages/contracts` chỉ chứa kiểu và hằng. Thay đổi phá vỡ thì tăng `CONTRACTS_VERSION`.
- Dependency mới: ghi license trong PR. Chỉ nhận MIT, BSD, ISC, Apache-2.0, MPL-2.0 cho dependency trực tiếp.
- Định dạng dữ liệu (calibration, dataset v3, tên khớp, quy đổi độ) phải giống LeRobot 0.6.1 từng bit, có test đối chiếu với LeRobot Python.

## Ký DCO

Mọi commit phải có dòng `Signed-off-by` khớp tác giả, nghĩa là bạn đồng ý với Developer Certificate of Origin 1.1 bên dưới. Dùng:

```sh
git commit -s
```

```
Developer Certificate of Origin
Version 1.1

Copyright (C) 2004, 2006 The Linux Foundation and its contributors.

Everyone is permitted to copy and distribute verbatim copies of this
license document, but changing it is not allowed.


Developer's Certificate of Origin 1.1

By making a contribution to this project, I certify that:

(a) The contribution was created in whole or in part by me and I
    have the right to submit it under the open source license
    indicated in the file; or

(b) The contribution is based upon previous work that, to the best
    of my knowledge, is covered under an appropriate open source
    license and I have the right under that license to submit that
    work with modifications, whether created in whole or in part
    by me, under the same open source license (unless I am
    permitted to submit under a different license), as indicated
    in the file; or

(c) The contribution was provided directly to me by some other
    person who certified (a), (b) or (c) and I have not modified
    it.

(d) I understand and agree that this project and the contribution
    are public and that a record of the contribution (including all
    personal information I submit with it, including my sign-off) is
    maintained indefinitely and may be redistributed consistent with
    this project or the open source license(s) involved.
```

## Báo lỗi bảo mật

Không mở issue công khai. Xem `SECURITY.md`.
