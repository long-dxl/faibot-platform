// SPDX-License-Identifier: Apache-2.0
// Kiểu C10 dùng trong gói. Tạm import thẳng file hợp đồng vì `@faibotic/contracts` chưa xuất lại
// `data/hub.ts`; khi điểm vào chính có dòng đó thì đổi thành `from '@faibotic/contracts'`.
// eslint-disable-next-line faibotic/boundaries -- chờ index.ts của contracts xuất lại C10
export * from '../../contracts/src/data/hub.ts';
