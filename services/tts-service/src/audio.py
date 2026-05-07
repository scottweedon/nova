import io
import wave

import numpy as np


def wav_bytes_to_pcm(wav_bytes: bytes) -> tuple[bytes, int, int]:
    with wave.open(io.BytesIO(wav_bytes), "rb") as wav_file:
        sample_rate = wav_file.getframerate()
        channels = wav_file.getnchannels()
        sample_width = wav_file.getsampwidth()
        if sample_width != 2:
            raise ValueError(f"Unsupported sample width from Piper: {sample_width}")
        return wav_file.readframes(wav_file.getnframes()), sample_rate, channels


def pcm_bytes_to_int16(audio_bytes: bytes) -> np.ndarray:
    if not audio_bytes:
        return np.empty(0, dtype=np.int16)
    return np.frombuffer(audio_bytes, dtype=np.int16)


def int16_to_pcm_bytes(samples: np.ndarray) -> bytes:
    clipped = np.clip(np.rint(samples), -32768, 32767).astype(np.int16)
    return clipped.tobytes()


def resample_pcm16le(audio_bytes: bytes, source_rate: int, target_rate: int) -> bytes:
    if source_rate == target_rate or not audio_bytes:
        return audio_bytes

    samples = pcm_bytes_to_int16(audio_bytes).astype(np.float32)
    if samples.size == 0:
        return b""

    source_positions = np.arange(samples.size, dtype=np.float32)
    target_length = max(1, int(round(samples.size * (target_rate / source_rate))))
    target_positions = np.linspace(0, samples.size - 1, num=target_length, dtype=np.float32)
    resampled = np.interp(target_positions, source_positions, samples)
    return int16_to_pcm_bytes(resampled)
