# Changesets

Mỗi PR đổi hành vi của một gói thêm một changeset:

```sh
pnpm changeset
```

Chọn gói, mức tăng semver (patch, minor, major) và viết một câu mô tả. Khi phát hành, `pnpm changeset version` gom các changeset thành CHANGELOG và tăng phiên bản.

PR đụng `packages/contracts` luôn cần changeset; thay đổi phá vỡ thì tăng `CONTRACTS_VERSION` và chọn major.
