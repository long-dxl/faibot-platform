# SPDX-License-Identifier: Apache-2.0
"""Bài thử ONNX (WP-501, T5.0): xuất ACT (LeRobot 0.6.1) kèm chuẩn hoá ra ONNX, đo sai lệch và thời gian.

Đầu vào: một checkpoint ACT đã có trên máy (thư mục `from_pretrained` của LeRobot 0.6.x, có
`policy_preprocessor*.json` và `policy_postprocessor*.json`). Bài thử không tải gì từ mạng.

Đồ thị ONNX = chuẩn hoá vào (MEAN_STD theo thống kê của chính checkpoint) → `ACT.model` (eval, VAE
không dùng) → bỏ chuẩn hoá action. Chữ ký theo `tools/export-onnx/README.md`.

Trọng tài là đường LeRobot nguyên bản: `make_pre_post_processors(..., pretrained_path)` →
`policy.predict_action_chunk` → postprocessor, trên CPU, fp32.

Chạy:  python export_act.py --checkpoint <thư mục> --out <thư mục ra> [--n 100]
Cần: torch, lerobot==0.6.1, onnx, onnxruntime.
"""

from __future__ import annotations

import argparse
import json
import statistics
import time
from pathlib import Path
from typing import Any

import numpy as np
import torch


def load_stats(ckpt: Path) -> dict[str, torch.Tensor]:
    from safetensors.torch import load_file

    files = sorted(ckpt.glob("policy_preprocessor_step_*_normalizer_processor.safetensors"))
    if len(files) != 1:
        raise SystemExit(f"cần đúng một file thống kê chuẩn hoá, thấy {len(files)}")
    return load_file(str(files[0]))


def act_eval_forward(model: Any, state: torch.Tensor, images: list[torch.Tensor]) -> torch.Tensor:
    """Đường suy luận của `ACT.forward` (LeRobot 0.6.1, eval, không VAE), viết lại cho ONNX.

    Toán giống hệt bản gốc; chỉ khác cách ghép token: bản gốc tách đặc trưng ảnh thành từng vị trí
    (`list(cam_features)`) rồi `torch.stack` hàng trăm tensor, ONNX thành một nút Concat cỡ ~600 input mà
    EP WebGPU của ORT Web không chạy được (vượt `maxStorageBuffersPerShaderStage`). Ở đây ghép cả khối bằng
    `torch.cat`. Trọng tài vẫn là đường LeRobot nguyên bản.
    """
    cfg = model.config
    b = state.shape[0]
    latent = torch.zeros([b, cfg.latent_dim], dtype=state.dtype, device=state.device)
    tokens = [model.encoder_latent_input_proj(latent).unsqueeze(0)]
    pos = [model.encoder_1d_feature_pos_embed.weight.unsqueeze(1)]
    if cfg.robot_state_feature:
        tokens.append(model.encoder_robot_state_input_proj(state).unsqueeze(0))
    if cfg.env_state_feature:
        raise SystemExit("bài thử chưa hỗ trợ env_state")
    for img in images:
        feats = model.backbone(img)["feature_map"]
        cam_pos = model.encoder_cam_feat_pos_embed(feats).to(dtype=feats.dtype)
        feats = model.encoder_img_feat_input_proj(feats)
        tokens.append(feats.flatten(2).permute(2, 0, 1))
        pos.append(cam_pos.flatten(2).permute(2, 0, 1))
    enc_in = torch.cat(tokens, dim=0)
    enc_pos = torch.cat(pos, dim=0)
    enc_out = model.encoder(enc_in, pos_embed=enc_pos)
    dec_in = torch.zeros((cfg.chunk_size, b, cfg.dim_model), dtype=enc_pos.dtype, device=enc_pos.device)
    dec_out = model.decoder(
        dec_in,
        enc_out,
        encoder_pos_embed=enc_pos,
        decoder_pos_embed=model.decoder_pos_embed.weight.unsqueeze(1),
    )
    return model.action_head(dec_out.transpose(0, 1))


class ExportedAct(torch.nn.Module):
    """ACT kèm chuẩn hoá; vào/ra theo chữ ký ONNX của Faibotic."""

    def __init__(self, policy: Any, stats: dict[str, torch.Tensor], image_keys: list[str], eps: float):
        super().__init__()
        self.model = policy.model
        self.image_keys = image_keys
        self.register_buffer("state_mean", stats["observation.state.mean"].float())
        self.register_buffer("state_den", stats["observation.state.std"].float() + eps)
        self.register_buffer("action_mean", stats["action.mean"].float())
        self.register_buffer("action_std", stats["action.std"].float())
        for i, k in enumerate(image_keys):
            self.register_buffer(f"img_mean_{i}", stats[f"{k}.mean"].float().unsqueeze(0))
            self.register_buffer(f"img_den_{i}", stats[f"{k}.std"].float().unsqueeze(0) + eps)

    def forward(self, state: torch.Tensor, *images: torch.Tensor) -> torch.Tensor:
        s = (state - self.state_mean) / self.state_den
        imgs = [
            (img - getattr(self, f"img_mean_{i}")) / getattr(self, f"img_den_{i}")
            for i, img in enumerate(images)
        ]
        actions = act_eval_forward(self.model, s, imgs)
        return actions * self.action_std + self.action_mean


def observations(
    n: int, stats: dict[str, torch.Tensor], image_keys: list[str], shape: tuple[int, int, int], seed: int
):
    """Quan sát thử: state quanh phân bố của dataset, ảnh nhiễu mịn RGB8 → [0, 1]."""
    g = torch.Generator().manual_seed(seed)
    mean, std = stats["observation.state.mean"], stats["observation.state.std"]
    out = []
    for _ in range(n):
        state = (mean + std * torch.randn(mean.shape, generator=g)).unsqueeze(0).float()
        imgs = {}
        for k in image_keys:
            low = torch.rand((1, 3, shape[1] // 16, shape[2] // 16), generator=g)
            img = torch.nn.functional.interpolate(low, size=shape[1:], mode="bilinear", align_corners=False)
            imgs[k] = (img * 255).round().clamp(0, 255) / 255.0
        out.append((state, imgs))
    return out


def pct(xs: list[float], q: float) -> float:
    xs = sorted(xs)
    return xs[min(len(xs) - 1, round(q * (len(xs) - 1)))]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--checkpoint", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--n", type=int, default=100)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--reuse", action="store_true", help="dùng lại ref.npz và act_fp32.onnx đã có")
    args = ap.parse_args()

    import lerobot
    import onnxruntime as ort
    from lerobot.policies.act.modeling_act import ACTPolicy
    from lerobot.policies.factory import make_pre_post_processors

    if lerobot.__version__ != "0.6.1":
        raise SystemExit(f"cần lerobot 0.6.1, có {lerobot.__version__}")
    torch.set_num_threads(args.threads)
    args.out.mkdir(parents=True, exist_ok=True)
    ckpt = args.checkpoint

    policy = ACTPolicy.from_pretrained(str(ckpt))
    policy.config.device = "cpu"
    policy.to("cpu").eval()
    pre, post = make_pre_post_processors(
        policy.config,
        pretrained_path=str(ckpt),
        preprocessor_overrides={"device_processor": {"device": "cpu"}},
        postprocessor_overrides={"device_processor": {"device": "cpu"}},
    )
    cfg = policy.config
    image_keys = list(cfg.image_features)
    shape = tuple(cfg.image_features[image_keys[0]].shape)
    stats = load_stats(ckpt)
    eps = 1e-8
    obs = observations(args.n, stats, image_keys, shape, args.seed)

    # Trọng tài: đường LeRobot nguyên bản. Lưu lại để chạy lại phần ONNX mà không tính lại.
    cache = args.out / "ref.npz"
    if args.reuse and cache.exists():
        z = np.load(cache)
        ref = [z["ref"][i : i + 1] for i in range(args.n)]
        t_ref = list(z["t_ref"])
    else:
        ref = []
        t_ref = []
        with torch.no_grad():
            for state, imgs in obs:
                batch = {"observation.state": state[0], **{k: v[0] for k, v in imgs.items()}, "task": ""}
                t0 = time.perf_counter()
                b = pre(batch)
                a = policy.predict_action_chunk(b)
                a = post(a)
                t_ref.append((time.perf_counter() - t0) * 1000)
                ref.append(a.detach().float().numpy().reshape(1, cfg.chunk_size, -1))
        np.savez(cache, ref=np.concatenate(ref), t_ref=np.array(t_ref))

    input_names = ["observation.state", *image_keys]
    results: dict[str, Any] = {
        "checkpoint": ckpt.name,
        "lerobot": lerobot.__version__,
        "torch": torch.__version__,
        "onnxruntime": ort.__version__,
        "n": args.n,
        "chunk_size": cfg.chunk_size,
        "image_keys": image_keys,
        "image_shape": list(shape),
        "torch_ref_ms": {"p50": statistics.median(t_ref), "p95": pct(t_ref, 0.95)},
        "variants": {},
    }
    state0, imgs0 = obs[0]
    example = (state0, *[imgs0[k] for k in image_keys])
    wrapped = ExportedAct(policy, stats, image_keys, eps).eval()
    fp32_path = args.out / "act_fp32.onnx"
    if not (args.reuse and fp32_path.exists()):
        with torch.no_grad():
            torch.onnx.export(
                wrapped,
                example,
                str(fp32_path),
                input_names=input_names,
                output_names=["action"],
                opset_version=17,
                dynamo=False,
            )
    # fp16: đổi trọng số và phép tính sang half, giữ vào/ra float32 (onnxconverter-common, MIT).
    import onnx
    from onnxconverter_common import float16

    fp16_path = args.out / "act_fp16.onnx"
    m32 = onnx.load(str(fp32_path))
    # Giữ nguyên các nút Cast sẵn có: bộ đổi của onnxconverter-common 1.16 đổi kiểu ra của Cast→float
    # thành float16 mà không sửa thuộc tính `to`, làm hỏng đồ thị.
    casts = [n.name for n in m32.graph.node if n.op_type == "Cast"]
    m16 = float16.convert_float_to_float16(m32, keep_io_types=True, node_block_list=casts)
    onnx.save(m16, str(fp16_path))
    for name, path in (("fp32", fp32_path), ("fp16", fp16_path)):
        so = ort.SessionOptions()
        so.intra_op_num_threads = args.threads
        sess = ort.InferenceSession(str(path), so, providers=["CPUExecutionProvider"])
        diffs = []
        times = []
        for (state, imgs), r in zip(obs, ref):
            feeds = {"observation.state": state.numpy(), **{k: imgs[k].numpy() for k in image_keys}}
            t0 = time.perf_counter()
            (out,) = sess.run(["action"], feeds)
            times.append((time.perf_counter() - t0) * 1000)
            diffs.append(float(np.abs(out - r).max()))
        results["variants"][name] = {
            "file_mb": round(path.stat().st_size / 1e6, 1),
            "max_abs_diff": max(diffs),
            "p95_abs_diff": pct(diffs, 0.95),
            "ort_cpu_ms": {"p50": statistics.median(times), "p95": pct(times, 0.95)},
        }
        print(name, json.dumps(results["variants"][name]))
    # Quan sát mẫu và action trọng tài (float32 thô, little-endian) để đo lại trong trình duyệt.
    samples = args.out / "samples"
    samples.mkdir(exist_ok=True)
    k = min(args.n, 20)
    np.concatenate([o[0].numpy() for o in obs[:k]]).astype("<f4").tofile(samples / "state.bin")
    for key in image_keys:
        np.concatenate([o[1][key].numpy() for o in obs[:k]]).astype("<f4").tofile(samples / f"{key}.bin")
    np.concatenate(ref[:k]).astype("<f4").tofile(samples / "action.bin")
    (samples / "meta.json").write_text(
        json.dumps(
            {
                "count": k,
                "state_dim": int(obs[0][0].shape[1]),
                "image_keys": image_keys,
                "image_shape": list(shape),
                "chunk_size": cfg.chunk_size,
                "action_dim": int(ref[0].shape[2]),
            }
        )
        + "\n",
        encoding="utf-8",
    )
    (args.out / "result.json").write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
