import pathlib
import tempfile
import unittest

import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
sys.path.insert(0, str(SRC))

from model_store import resolve_voice_paths


class ModelStoreTests(unittest.TestCase):
    def test_resolve_voice_paths_finds_voice_in_data_dir(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = pathlib.Path(temp_dir)
            voice_dir = root / "en" / "en_US" / "lessac" / "low"
            voice_dir.mkdir(parents=True, exist_ok=True)
            model_path = voice_dir / "en_US-lessac-low.onnx"
            config_path = voice_dir / "en_US-lessac-low.onnx.json"
            model_path.write_bytes(b"model")
            config_path.write_text("{}")

            resolved_model, resolved_config = resolve_voice_paths("en_US-lessac-low", temp_dir)

            self.assertEqual(resolved_model, model_path)
            self.assertEqual(resolved_config, config_path)


if __name__ == "__main__":
    unittest.main()
