import subprocess
import sys
from pathlib import Path


def resolve_voice_paths(voice_name_or_path: str, data_dir: str) -> tuple[Path, Path]:
    candidate = Path(voice_name_or_path)
    if candidate.is_file():
        config_path = candidate.with_suffix(candidate.suffix + ".json")
        if not config_path.is_file():
            raise FileNotFoundError(f"Voice config not found: {config_path}")
        return candidate, config_path

    data_root = Path(data_dir)
    model_name = f"{voice_name_or_path}.onnx"
    model_paths = list(data_root.rglob(model_name))
    if not model_paths:
        raise FileNotFoundError(f"Voice model not found under {data_dir}: {model_name}")

    model_path = model_paths[0]
    config_path = model_path.with_suffix(model_path.suffix + ".json")
    if not config_path.is_file():
        raise FileNotFoundError(f"Voice config not found: {config_path}")

    return model_path, config_path


def ensure_voice_exists(voice_name_or_path: str, data_dir: str):
    candidate = Path(voice_name_or_path)
    if candidate.is_file():
        return

    try:
        resolve_voice_paths(voice_name_or_path, data_dir)
        return
    except FileNotFoundError:
        pass

    data_root = Path(data_dir)
    data_root.mkdir(parents=True, exist_ok=True)
    command = [
        sys.executable,
        "-m",
        "piper.download_voices",
        "--data-dir",
        str(data_root),
        "--download-dir",
        str(data_root),
        voice_name_or_path,
    ]
    subprocess.run(command, check=True)
