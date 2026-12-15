# SPDX-License-Identifier: Apache-2.0
"""Kịch bản job train ACT trên HF Jobs (C15, `tools/train-job/SPEC.md`).

Lệnh khởi động inline của Studio đã kiểm SHA-256 của file này rồi mới chạy nó. Các bước:

1. `pip install` LeRobot 0.6.1 và bản ghim của `onnx`, `onnxruntime` (bỏ qua khi `FAIBOTIC_SKIP_INSTALL=1`).
2. Tự kiểm `lerobot.__version__ == "0.6.1"` trong một tiến trình mới, và `codebase_version == "v3.0"`
   của dataset; lệch thì dừng với `FAIBOTIC_ERROR <mã> <lý do>`.
3. `lerobot-train` nguyên bản của LeRobot 0.6.1.
4. Xuất ONNX bằng `tools/export-onnx/export_act.py` (khi `FAIBOTIC_EXPORT_ONNX=1`).
5. Đẩy checkpoint, `model.onnx`, `model.policy.json`, `faibotic_train.json` lên repo model trong một commit,
   bằng token nhận qua `secrets` (`HF_TOKEN`).

Token không bao giờ được in: mọi dòng ra log đi qua `redact`.
Chỉ dùng thư viện chuẩn ở mức module; `huggingface_hub` chỉ import sau khi đã cài LeRobot.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path

LEROBOT_VERSION = "0.6.1"
CODEBASE_VERSION = "v3.0"
JOB_SPEC_VERSION = "1"
PINNED_PACKAGES = ("lerobot==0.6.1", "onnx==1.23.2", "onnxruntime==1.32.0")
EXPORTER = "tools/export-onnx/export_act.py"
METADATA_FILE = "faibotic_train.json"
EXIT_JOB_ERROR = 3

_TOKEN_RE = re.compile(r"hf_[A-Za-z0-9]{8,}")
_METRIC_RE = re.compile(r"\bstep:(\d+(?:\.\d+)?)([KMBTQ]?)\b.*?\bloss:(-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)")
_SUFFIX = {"": 1, "K": 10**3, "M": 10**6, "B": 10**9, "T": 10**12, "Q": 10**15}


class JobError(Exception):
    """Lỗi có mã `train.*` (C12); in thành `FAIBOTIC_ERROR <mã> <lý do>`."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class Redactor:
    """Che token: đúng giá trị `HF_TOKEN` và mọi chuỗi dạng token HF."""

    def __init__(self, secrets: Sequence[str]) -> None:
        self._secrets = [s for s in secrets if s]

    def __call__(self, text: str) -> str:
        for s in self._secrets:
            text = text.replace(s, "hf_***")
        return _TOKEN_RE.sub("hf_***", text)


@dataclass(frozen=True)
class Config:
    """Tham số job, đọc từ biến môi trường (bảng trong SPEC.md)."""

    policy: str
    dataset: str
    output_repo: str
    steps: int
    batch_size: int
    export_onnx: bool
    scripts_dir: Path
    workdir: Path
    dataset_revision: str | None = None
    dataset_root: Path | None = None
    seed: int | None = None
    skip_install: bool = False
    push: bool = True
    fake_hub_dir: Path | None = None
    provenance: Mapping[str, str] = field(default_factory=dict)

    @staticmethod
    def from_env(env: Mapping[str, str]) -> Config:
        def need(name: str) -> str:
            v = env.get(name, "")
            if not v:
                raise JobError("train.invalid_spec", f"thiếu biến môi trường {name}")
            return v

        def positive(name: str) -> int:
            raw = need(name)
            if not raw.isdigit() or int(raw) <= 0:
                raise JobError("train.invalid_spec", f"{name} phải là số nguyên dương, nhận {raw!r}")
            return int(raw)

        spec = env.get("FAIBOTIC_JOB_SPEC", JOB_SPEC_VERSION)
        if spec != JOB_SPEC_VERSION:
            raise JobError("train.invalid_spec", f"FAIBOTIC_JOB_SPEC={spec}, kịch bản này hiểu {JOB_SPEC_VERSION}")
        policy = need("FAIBOTIC_POLICY")
        if policy != "act":
            raise JobError("train.invalid_spec", f"policy {policy!r} chưa hỗ trợ (chỉ act)")
        seed_raw = env.get("FAIBOTIC_SEED")
        if seed_raw is not None and not seed_raw.isdigit():
            raise JobError("train.invalid_spec", f"FAIBOTIC_SEED phải là số nguyên không âm, nhận {seed_raw!r}")
        root = env.get("FAIBOTIC_DATASET_ROOT")
        fake = env.get("FAIBOTIC_FAKE_HUB_DIR")
        return Config(
            policy=policy,
            dataset=need("FAIBOTIC_DATASET"),
            output_repo=need("FAIBOTIC_OUTPUT_REPO"),
            steps=positive("FAIBOTIC_STEPS"),
            batch_size=positive("FAIBOTIC_BATCH_SIZE"),
            export_onnx=env.get("FAIBOTIC_EXPORT_ONNX", "1") == "1",
            scripts_dir=Path(env.get("FAIBOTIC_SCRIPTS_DIR") or Path(__file__).resolve().parents[3]),
            workdir=Path(env.get("FAIBOTIC_WORKDIR", "/tmp/faibotic-train")),
            dataset_revision=env.get("FAIBOTIC_DATASET_REVISION") or None,
            dataset_root=Path(root) if root else None,
            seed=int(seed_raw) if seed_raw is not None else None,
            skip_install=env.get("FAIBOTIC_SKIP_INSTALL") == "1",
            push=env.get("FAIBOTIC_PUSH", "1") == "1",
            fake_hub_dir=Path(fake) if fake else None,
            provenance={k: env.get(f"FAIBOTIC_{k.upper()}", "") for k in ("image", "scripts_repo", "scripts_revision")},
        )


def parse_metric(line: str) -> tuple[int, float] | None:
    """Đọc `step` và `loss` từ dòng số liệu của `lerobot-train` (`step:200 smpl:... loss:0.512 ...`)."""
    m = _METRIC_RE.search(line)
    if m is None:
        return None
    step = round(float(m.group(1)) * _SUFFIX[m.group(2)])
    return step, float(m.group(3))


def run_streaming(
    cmd: Sequence[str],
    redact: Redactor,
    emit: Callable[[str], None],
    env: Mapping[str, str] | None = None,
    on_line: Callable[[str], None] | None = None,
) -> int:
    """Chạy lệnh, chuyển từng dòng stdout+stderr qua `redact` rồi `emit`. Trả mã thoát."""
    proc = subprocess.Popen(
        list(cmd),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors="replace",
        env=dict(env) if env is not None else None,
    )
    assert proc.stdout is not None
    for raw in proc.stdout:
        line = redact(raw.rstrip("\n"))
        emit(line)
        if on_line is not None:
            on_line(line)
    return proc.wait()


def installed_lerobot_version(python: str, env: Mapping[str, str]) -> str:
    """Phiên bản LeRobot thấy được từ một tiến trình Python mới (sau `pip install`)."""
    out = subprocess.run(
        [python, "-c", "import lerobot; print(lerobot.__version__)"],
        capture_output=True,
        text=True,
        env=dict(env),
        check=False,
    )
    if out.returncode != 0:
        raise JobError("train.lerobot_version", "không import được lerobot trong job")
    return out.stdout.strip().splitlines()[-1] if out.stdout.strip() else ""


def check_lerobot_version(version: str) -> None:
    if version != LEROBOT_VERSION:
        raise JobError(
            "train.lerobot_version",
            f"LeRobot trong job là {version or '?'}, cần đúng {LEROBOT_VERSION}; job dừng",
        )


def check_codebase_version(info: Mapping[str, object]) -> None:
    found = info.get("codebase_version")
    if found != CODEBASE_VERSION:
        raise JobError(
            "train.dataset_version",
            f"dataset có codebase_version={found!r}, cần {CODEBASE_VERSION} (LeRobotDataset v3.0); job dừng",
        )


def read_dataset_info(cfg: Config) -> Mapping[str, object]:
    """`meta/info.json` của dataset: từ thư mục cục bộ khi có `FAIBOTIC_DATASET_ROOT`, không thì từ Hub."""
    if cfg.dataset_root is not None:
        path = cfg.dataset_root / "meta" / "info.json"
    else:
        from huggingface_hub import hf_hub_download

        try:
            path = Path(
                hf_hub_download(
                    cfg.dataset,
                    "meta/info.json",
                    repo_type="dataset",
                    revision=cfg.dataset_revision,
                )
            )
        except Exception as e:
            raise JobError("train.dataset_version", f"không đọc được meta/info.json: {type(e).__name__}") from e
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError) as e:
        raise JobError("train.dataset_version", f"meta/info.json hỏng hoặc thiếu: {type(e).__name__}") from e
    if not isinstance(data, dict):
        raise JobError("train.dataset_version", "meta/info.json không phải object")
    return data


def train_command(cfg: Config, python: str) -> list[str]:
    """Lệnh `lerobot-train` nguyên bản. Không đẩy lên Hub ở đây: bước đẩy gộp checkpoint và ONNX một commit."""
    exe = Path(python).parent / "lerobot-train"
    cmd = [str(exe) if exe.exists() else (shutil.which("lerobot-train") or "lerobot-train")]
    cmd += [
        f"--policy.type={cfg.policy}",
        f"--dataset.repo_id={cfg.dataset}",
        f"--output_dir={cfg.workdir / 'out'}",
        f"--steps={cfg.steps}",
        f"--batch_size={cfg.batch_size}",
        f"--save_freq={cfg.steps}",
        f"--log_freq={max(1, cfg.steps // 20)}",
        "--policy.push_to_hub=false",
        "--wandb.enable=false",
        "--job_name=faibotic-train",
    ]
    if cfg.dataset_revision:
        cmd.append(f"--dataset.revision={cfg.dataset_revision}")
    if cfg.dataset_root is not None:
        cmd.append(f"--dataset.root={cfg.dataset_root}")
    if cfg.seed is not None:
        cmd.append(f"--seed={cfg.seed}")
    return cmd


def upload(cfg: Config, folder: Path, message: str) -> str:
    """Đẩy cả thư mục lên repo model trong một commit; trả URL repo. Có FAIBOTIC_FAKE_HUB_DIR: chép (test)."""
    if cfg.fake_hub_dir is not None:
        dest = cfg.fake_hub_dir / cfg.output_repo
        if dest.exists():
            shutil.rmtree(dest)
        shutil.copytree(folder, dest)
        return f"file://{dest}"
    from huggingface_hub import HfApi

    try:
        api = HfApi()  # token đọc từ HF_TOKEN (secret của job)
        api.create_repo(cfg.output_repo, repo_type="model", private=True, exist_ok=True)
        api.upload_folder(repo_id=cfg.output_repo, repo_type="model", folder_path=str(folder), commit_message=message)
    except Exception as e:
        raise JobError("train.push_failed", f"đẩy lên {cfg.output_repo} lỗi: {type(e).__name__}") from e
    return f"https://huggingface.co/{cfg.output_repo}"


def run(cfg: Config, env: Mapping[str, str], emit: Callable[[str], None]) -> dict[str, object]:
    """Chạy đủ các bước; trả metadata đã ghi. Lỗi thì ném `JobError`."""
    started = time.monotonic()
    redact = Redactor([env.get("HF_TOKEN", "")])
    python = sys.executable

    if not cfg.skip_install:
        emit("FAIBOTIC step=install " + " ".join(PINNED_PACKAGES))
        code = run_streaming(
            [python, "-m", "pip", "install", "--no-cache-dir", "--quiet", *PINNED_PACKAGES], redact, emit, env
        )
        if code != 0:
            raise JobError("train.lerobot_version", f"pip install {LEROBOT_VERSION} lỗi (mã {code})")

    version = installed_lerobot_version(python, env)
    emit(f"FAIBOTIC lerobot_version={version}")
    check_lerobot_version(version)

    info = read_dataset_info(cfg)
    emit(f"FAIBOTIC codebase_version={info.get('codebase_version')}")
    check_codebase_version(info)

    if cfg.workdir.exists():
        shutil.rmtree(cfg.workdir)
    cfg.workdir.mkdir(parents=True)
    losses: list[tuple[int, float]] = []

    def collect(line: str) -> None:
        metric = parse_metric(line)
        if metric is not None:
            losses.append(metric)

    emit("FAIBOTIC step=train")
    code = run_streaming(train_command(cfg, python), redact, emit, env, collect)
    if code != 0:
        raise JobError("train.train_failed", f"lerobot-train thoát mã {code}")
    ckpt = cfg.workdir / "out" / "checkpoints" / "last" / "pretrained_model"
    if not (ckpt / "model.safetensors").is_file():
        raise JobError("train.train_failed", "không thấy checkpoint cuối (checkpoints/last/pretrained_model)")

    stage = cfg.workdir / "upload"
    shutil.copytree(ckpt, stage)
    if cfg.export_onnx:
        exporter = cfg.scripts_dir / EXPORTER
        if not exporter.is_file():
            raise JobError("train.export_failed", f"thiếu {EXPORTER} trong repo kịch bản")
        emit("FAIBOTIC step=export_onnx")
        onnx_dir = cfg.workdir / "onnx"
        code = run_streaming(
            [python, str(exporter), "--checkpoint", str(ckpt), "--out", str(onnx_dir)], redact, emit, env
        )
        if code != 0:
            raise JobError("train.export_failed", f"xuất ONNX thoát mã {code}")
        for name in ("model.onnx", "model.policy.json"):
            if not (onnx_dir / name).is_file():
                raise JobError("train.export_failed", f"công cụ xuất không tạo {name}")
            shutil.copy2(onnx_dir / name, stage / name)

    meta: dict[str, object] = {
        "job_spec": JOB_SPEC_VERSION,
        "lerobot_version": version,
        "codebase_version": info.get("codebase_version"),
        "policy": cfg.policy,
        "dataset": cfg.dataset,
        "dataset_revision": cfg.dataset_revision,
        "steps": cfg.steps,
        "batch_size": cfg.batch_size,
        "seed": cfg.seed,
        "onnx": cfg.export_onnx,
        "losses": [[s, v] for s, v in losses],
        "loss_first": losses[0][1] if losses else None,
        "loss_last": losses[-1][1] if losses else None,
        "duration_s": round(time.monotonic() - started, 1),
        **{k: v for k, v in cfg.provenance.items() if v},
    }
    (stage / METADATA_FILE).write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n")
    if cfg.push:
        emit("FAIBOTIC step=push")
        url = upload(cfg, stage, f"Faibotic train: {cfg.policy} {cfg.steps} bước trên {cfg.dataset}")
        emit(f"FAIBOTIC pushed {url}")
    emit("FAIBOTIC_RESULT " + json.dumps({k: meta[k] for k in ("loss_first", "loss_last", "onnx", "duration_s")}))
    return meta


def main() -> int:
    env = dict(os.environ)
    redact = Redactor([env.get("HF_TOKEN", "")])

    def emit(line: str) -> None:
        print(redact(line), flush=True)

    emit(f"FAIBOTIC train-job spec={JOB_SPEC_VERSION} has_token={'yes' if env.get('HF_TOKEN') else 'no'}")
    try:
        cfg = Config.from_env(env)
        run(cfg, env, emit)
    except JobError as e:
        emit(f"FAIBOTIC_ERROR {e.code} {e.message}")
        return EXIT_JOB_ERROR
    return 0


if __name__ == "__main__":
    sys.exit(main())
