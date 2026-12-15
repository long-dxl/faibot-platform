# SPDX-License-Identifier: Apache-2.0
"""T6.5: sai lệch do gửi ảnh JPEG thay cho ảnh gốc.

Ngưỡng: sai lệch trung bình của tensor ảnh sau bước chuẩn bị của LeRobot (giá trị trong [0, 1], trước chuẩn hoá theo
thống kê; chuẩn hoá là phép affine theo kênh nên tỉ lệ giữ nguyên) ≤ 2/255, và action lệch ≤ 1e-2 so với chạy bằng ảnh
gốc. Ảnh thử là cảnh bàn tổng hợp 640x480 có nhiễu cảm biến; policy là ACT tí hon khởi tạo ngẫu nhiên, nên con số
action chỉ là chặn trên thô và phải đo lại với model đã train (WP-605).

Mã hoá JPEG bằng Pillow (libjpeg-turbo, 4:2:0) như canvas của trình duyệt, chất lượng 90 (95 và 80 in kèm để so).
Kết quả 21/11: ảnh đạt, action không đạt, nên `RemotePolicyRuntime` mặc định gửi PNG (không mất dữ liệu, đúng từng bit
như ảnh gốc, kiểm ở test cuối); JPEG chỉ bật khi đã đo lại đạt trên model thật.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import numpy.typing as npt
import pytest
from conftest import build_tiny_act, needs_lerobot

from policy_bridge.images import decode_image, encode_jpeg
from policy_bridge.policies import PolicyInput
from policy_bridge.protocol import ImagePart

pytestmark = needs_lerobot

H, W = 480, 640
IMAGE_TOL = 2 / 255
ACTION_TOL = 1e-2
CLIENT_QUALITY = 90


def scene(seed: int, noise_seed: int | None = None) -> npt.NDArray[np.uint8]:
    """Cảnh bàn: nền chuyển màu, vài khối màu cạnh mềm, nhiễu cảm biến sigma 2 (`noise_seed` đổi riêng phần nhiễu)."""
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:H, 0:W].astype(np.float32)
    img = np.stack([90 + 60 * y / H, 80 + 50 * y / H, 70 + 30 * x / W], axis=-1)
    for _ in range(6):
        cy, cx = rng.uniform(0.2, 0.9) * H, rng.uniform(0.1, 0.9) * W
        r = rng.uniform(20, 70)
        color = rng.uniform(20, 235, 3)
        d = np.sqrt((y - cy) ** 2 + (x - cx) ** 2)
        alpha = np.clip(r - d, 0, 1.5)[..., None] / 1.5
        img = img * (1 - alpha) + color * alpha
    noise = rng if noise_seed is None else np.random.default_rng(noise_seed)
    img += noise.normal(0, 2, img.shape)
    out: npt.NDArray[np.uint8] = np.clip(np.rint(img), 0, 255).astype(np.uint8)
    return out


@pytest.fixture(scope="module")
def policy(tmp_path_factory: pytest.TempPathFactory):  # type: ignore[no-untyped-def]  # noqa: ANN201
    from policy_bridge.lerobot_policy import LeRobotPolicy

    ckpt: Path = build_tiny_act(tmp_path_factory.mktemp("act") / "pretrained_model", H, W, chunk=20, seed=2)
    return LeRobotPolicy(ckpt)


def measure(policy, quality: int, seeds: range) -> tuple[float, float, float, float]:  # type: ignore[no-untyped-def]  # noqa: ANN001
    """Trả: lệch ảnh TB, lệch action max do JPEG, lệch action max giữa hai khung chỉ khác nhiễu cảm biến, cỡ JPEG TB."""
    img_err, act_err, noise_err, sizes = [], [], [], []
    rng = np.random.default_rng(7)
    for s in seeds:
        raw = scene(s)
        data = encode_jpeg(raw, quality)
        sizes.append(len(data))
        jpg = decode_image(ImagePart("front", "jpeg", W, H, data))
        state = rng.normal(0, 20, 6).astype(np.float32)
        o_raw = policy.observation(PolicyInput(state, {"front": raw}, None))
        o_jpg = policy.observation(PolicyInput(state, {"front": jpg}, None))
        key = "observation.images.front"
        img_err.append(float((o_raw[key] - o_jpg[key]).abs().mean()))
        a_raw = policy.infer(PolicyInput(state, {"front": raw}, None))
        a_jpg = policy.infer(PolicyInput(state, {"front": jpg}, None))
        act_err.append(float(np.abs(a_raw - a_jpg).max()))
        other = scene(s, noise_seed=1000 + s)
        a_other = policy.infer(PolicyInput(state, {"front": other}, None))
        noise_err.append(float(np.abs(a_raw - a_other).max()))
    return float(np.mean(img_err)), float(np.max(act_err)), float(np.max(noise_err)), float(np.mean(sizes))


@pytest.fixture(scope="module")
def rows(policy):  # type: ignore[no-untyped-def]  # noqa: ANN001, ANN201
    out = {q: measure(policy, q, range(5)) for q in (95, CLIENT_QUALITY, 80)}
    for q, (ie, ae, ne, size) in out.items():
        print(
            f"\nT6.5 JPEG q{q}: ảnh lệch TB {ie * 255:.3f}/255, action lệch max {ae:.2e} "
            f"(khung khác nhiễu cảm biến: {ne:.2e}), {size / 1024:.0f} KiB/ảnh"
        )
    return out


def test_t6_5_anh_lech_trong_nguong(rows) -> None:  # type: ignore[no-untyped-def]  # noqa: ANN001
    assert rows[CLIENT_QUALITY][0] <= IMAGE_TOL


@pytest.mark.xfail(
    strict=True,
    reason="JPEG không đạt ngưỡng action 1e-2 trên ACT tí hon (lệch ~0,4, gấp ~3 lần lệch giữa hai khung chỉ khác "
    "nhiễu cảm biến); vì vậy client mặc định gửi PNG. Đo lại với model đã train trước khi bật JPEG",
)
def test_t6_5_action_lech_duoi_1e_2(rows) -> None:  # type: ignore[no-untyped-def]  # noqa: ANN001
    assert rows[CLIENT_QUALITY][1] <= ACTION_TOL


def test_t6_5_png_dung_tung_bit(policy) -> None:  # type: ignore[no-untyped-def]  # noqa: ANN001
    """Mặc định của client: PNG qua bridge giải mã ra đúng ảnh gốc, nên action trùng tuyệt đối."""
    import io

    from PIL import Image

    raw = scene(0)
    buf = io.BytesIO()
    Image.fromarray(raw, "RGB").save(buf, format="PNG")
    png = decode_image(ImagePart("front", "png", W, H, buf.getvalue()))
    assert np.array_equal(png, raw)
    state = np.zeros(6, np.float32)
    a_raw = policy.infer(PolicyInput(state, {"front": raw}, None))
    a_png = policy.infer(PolicyInput(state, {"front": png}, None))
    assert np.array_equal(a_raw, a_png)
    print(f"\nT6.5 PNG: {len(buf.getvalue()) / 1024:.0f} KiB/ảnh 640x480, lệch 0")
