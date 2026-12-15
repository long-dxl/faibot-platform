---
'@faibotic/contracts': minor
---

C5 rollout, chỉ thêm: `RuntimeRemotePolicyApi.loadRemotePolicy({ url, credentials })` để nạp policy chạy trên bridge (C13), kèm `RemotePolicyLoadRequest`, `BridgeCredentials`, `PolicySource` và `PolicyStatus.source?`. C13 thêm kiểu `BridgeUrl` và hằng `BRIDGE_LOCAL_HOSTS`. `RuntimeApi`, `RuntimeRolloutApi`, `PolicyLoadRequest` giữ nguyên; `CONTRACTS_VERSION` giữ 2, `BRIDGE_PROTOCOL_VERSION` giữ 1.
