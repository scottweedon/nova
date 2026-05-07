import io
import wave
from asyncio import Lock, to_thread

from piper import PiperVoice, SynthesisConfig

from audio import resample_pcm16le, wav_bytes_to_pcm
from logger import log
from model_store import ensure_voice_exists, resolve_voice_paths


SERVICE = "tts-service"


class PiperSynthesizer:
    provider_name = "piper"

    def __init__(
        self,
        *,
        voice_name_or_path: str,
        data_dir: str,
        use_cuda: bool = False,
        speaker_id: int | None = None,
        length_scale: float = 1.0,
        noise_scale: float = 0.667,
        noise_w_scale: float = 0.8,
        volume: float = 1.0,
        normalize_audio: bool = True,
    ):
        ensure_voice_exists(voice_name_or_path, data_dir)
        self.model_path, self.config_path = resolve_voice_paths(voice_name_or_path, data_dir)
        self.voice = PiperVoice.load(
            str(self.model_path),
            config_path=str(self.config_path),
            use_cuda=use_cuda,
        )
        self.lock = Lock()
        self.synthesis_config = SynthesisConfig(
            speaker_id=speaker_id,
            length_scale=length_scale,
            noise_scale=noise_scale,
            noise_w_scale=noise_w_scale,
            volume=volume,
            normalize_audio=normalize_audio,
        )
        self.native_sample_rate = getattr(self.voice.config, "sample_rate", None)
        self.use_cuda = use_cuda
        log(
            "info",
            SERVICE,
            "piper_voice_loaded",
            voice=str(self.model_path),
            config=str(self.config_path),
            nativeSampleRate=self.native_sample_rate,
            useCuda=use_cuda,
        )

    @property
    def provider_details(self):
        return {
            "voice": self.model_path.stem,
            "voicePath": str(self.model_path),
            "nativeSampleRate": self.native_sample_rate,
            "useCuda": self.use_cuda,
        }

    async def synthesize(self, text: str, sample_rate: int, channels: int) -> bytes:
        normalized_text = str(text or "").strip()
        if not normalized_text:
            return b""

        async with self.lock:
            wav_bytes = await to_thread(self._synthesize_wav_sync, normalized_text)

        pcm_bytes, source_rate, source_channels = wav_bytes_to_pcm(wav_bytes)
        if source_channels != channels:
            if source_channels == 1 and channels == 1:
                pass
            else:
                raise ValueError(f"Unsupported channel conversion: {source_channels} -> {channels}")

        return resample_pcm16le(pcm_bytes, source_rate, sample_rate)

    def _synthesize_wav_sync(self, text: str) -> bytes:
        output = io.BytesIO()
        with wave.open(output, "wb") as wav_file:
            self.voice.synthesize_wav(text, wav_file, syn_config=self.synthesis_config)
        return output.getvalue()
