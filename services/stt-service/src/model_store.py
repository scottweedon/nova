import shutil
import urllib.request
import zipfile
from pathlib import Path

from logger import log


def _is_model_ready(model_path: Path) -> bool:
    return model_path.exists() and any(model_path.iterdir())


def ensure_vosk_model(model_path: str, model_url: str) -> str:
    target_path = Path(model_path)

    if _is_model_ready(target_path):
        log("info", "stt-service", "vosk_model_present", model_path=str(target_path))
        return str(target_path)

    target_path.parent.mkdir(parents=True, exist_ok=True)
    archive_path = target_path.parent / "vosk-model.zip"
    extract_root = target_path.parent / "extract"

    log("info", "stt-service", "downloading_vosk_model", model_url=model_url, model_path=str(target_path))
    urllib.request.urlretrieve(model_url, archive_path)

    if extract_root.exists():
        shutil.rmtree(extract_root)
    extract_root.mkdir(parents=True, exist_ok=True)

    with zipfile.ZipFile(archive_path, "r") as archive:
        archive.extractall(extract_root)

    extracted_dirs = [child for child in extract_root.iterdir() if child.is_dir()]
    if not extracted_dirs:
        raise RuntimeError("Downloaded Vosk archive did not contain a model directory.")

    extracted_model_dir = extracted_dirs[0]
    if target_path.exists():
        shutil.rmtree(target_path)
    shutil.move(str(extracted_model_dir), str(target_path))

    shutil.rmtree(extract_root, ignore_errors=True)
    archive_path.unlink(missing_ok=True)

    log("info", "stt-service", "vosk_model_ready", model_path=str(target_path))
    return str(target_path)

