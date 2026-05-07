import pathlib
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
sys.path.insert(0, str(SRC))

from audio import pcm_bytes_to_int16, resample_pcm16le


class AudioTests(unittest.TestCase):
    def test_resample_preserves_pcm_alignment(self):
        original = bytes.fromhex("0000ff7f00800000")
        resampled = resample_pcm16le(original, 16000, 22050)
        self.assertGreater(len(resampled), 0)
        self.assertEqual(len(resampled) % 2, 0)

    def test_pcm_bytes_to_int16_empty(self):
        samples = pcm_bytes_to_int16(b"")
        self.assertEqual(samples.size, 0)


if __name__ == "__main__":
    unittest.main()
