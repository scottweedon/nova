import asyncio
import json
import math
import time
from dataclasses import dataclass, field
from statistics import mean
from threading import Lock
from typing import Any

import numpy as np

from logger import log
from model_store import ensure_vosk_model


@dataclass
class BufferingStreamState:
    stream_id: str
    audio_buffer: bytearray = field(default_factory=bytearray)
    last_decode_at: float = 0.0
    last_decode_bytes: int = 0
    last_partial_result: dict[str, Any] = field(default_factory=dict)


def _empty_result(language: str | None, is_final: bool, duration_ms: int = 0) -> dict[str, Any]:
    return {
        "text": "",
        "confidence": 0.0,
        "durationMs": duration_ms,
        "language": language,
        "languageProbability": 0.0,
        "words": [],
        "segments": [],
        "wordCount": 0,
        "segmentCount": 0,
        "isFinal": is_final,
    }


class FasterWhisperTranscriber:
    def __init__(
        self,
        *,
        sample_rate: int,
        model_name: str,
        device: str,
        compute_type: str,
        language: str | None,
        task: str,
        beam_size: int,
        best_of: int,
        word_timestamps: bool,
        partial_min_audio_ms: int,
        partial_refresh_ms: int,
        partial_min_new_audio_ms: int,
    ):
        from faster_whisper import WhisperModel

        self.sample_rate = sample_rate
        self.language = language
        self.task = task
        self.beam_size = beam_size
        self.best_of = best_of
        self.word_timestamps = word_timestamps
        self.partial_min_audio_ms = partial_min_audio_ms
        self.partial_refresh_ms = partial_refresh_ms
        self.partial_min_new_audio_ms = partial_min_new_audio_ms
        self.partial_min_audio_bytes = self._duration_ms_to_bytes(partial_min_audio_ms)
        self.partial_min_new_audio_bytes = self._duration_ms_to_bytes(partial_min_new_audio_ms)
        self._streams: dict[str, BufferingStreamState] = {}
        self._streams_lock = Lock()
        self._inference_lock = asyncio.Lock()

        self.model = WhisperModel(model_name, device=device, compute_type=compute_type)
        self.provider_name = "faster-whisper"
        self.provider_details = {
            "model": model_name,
            "device": device,
            "computeType": compute_type,
        }
        log(
            "info",
            "stt-service",
            "faster_whisper_model_loaded",
            model=model_name,
            device=device,
            computeType=compute_type,
            sampleRate=sample_rate,
        )

    def _duration_ms_to_bytes(self, duration_ms: int) -> int:
        return int(self.sample_rate * 2 * (duration_ms / 1000))

    def _pcm16le_to_float32(self, audio_bytes: bytes) -> np.ndarray:
        audio = np.frombuffer(audio_bytes, dtype=np.int16).astype(np.float32)
        if audio.size == 0:
            return np.zeros(0, dtype=np.float32)
        return audio / 32768.0

    def _serialize_words(self, segment_words: Any) -> list[dict[str, Any]]:
        words = []
        for word in segment_words or []:
            words.append(
                {
                    "word": word.word,
                    "start": round(float(word.start), 3),
                    "end": round(float(word.end), 3),
                    "probability": round(float(word.probability), 3),
                }
            )
        return words

    def _serialize_segments(self, segments: list[Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]], float]:
        segment_payload = []
        all_words = []
        fallback_confidences = []

        for segment in segments:
            words = self._serialize_words(segment.words)
            all_words.extend(words)

            avg_logprob = float(getattr(segment, "avg_logprob", 0.0))
            no_speech_prob = float(getattr(segment, "no_speech_prob", 0.0))
            fallback_confidences.append(max(0.0, min(1.0, math.exp(avg_logprob))))

            segment_payload.append(
                {
                    "id": int(segment.id),
                    "start": round(float(segment.start), 3),
                    "end": round(float(segment.end), 3),
                    "text": segment.text.strip(),
                    "avgLogprob": round(avg_logprob, 3),
                    "noSpeechProb": round(no_speech_prob, 3),
                    "words": words,
                }
            )

        if all_words:
            confidence = mean(word["probability"] for word in all_words)
        elif fallback_confidences:
            confidence = mean(fallback_confidences)
        else:
            confidence = 0.0

        return segment_payload, all_words, round(confidence, 3)

    def _run_inference(self, audio_bytes: bytes, is_final: bool) -> dict[str, Any]:
        audio = self._pcm16le_to_float32(audio_bytes)
        segments_iter, info = self.model.transcribe(
            audio,
            language=self.language,
            task=self.task,
            beam_size=self.beam_size,
            best_of=self.best_of,
            condition_on_previous_text=False,
            word_timestamps=self.word_timestamps,
            without_timestamps=False,
            vad_filter=False,
            temperature=0.0,
        )
        segments = list(segments_iter)
        segment_payload, words, confidence = self._serialize_segments(segments)
        text = " ".join(segment["text"] for segment in segment_payload if segment["text"]).strip()
        duration_ms = round((len(audio_bytes) / (self.sample_rate * 2)) * 1000)

        return {
            "text": text,
            "confidence": confidence,
            "durationMs": duration_ms,
            "language": getattr(info, "language", self.language),
            "languageProbability": round(float(getattr(info, "language_probability", 0.0)), 3),
            "words": words,
            "segments": segment_payload,
            "wordCount": len(words),
            "segmentCount": len(segment_payload),
            "isFinal": is_final,
        }

    async def _transcribe_bytes(self, audio_bytes: bytes, *, is_final: bool) -> dict[str, Any]:
        if not audio_bytes:
            return _empty_result(self.language, is_final, 0)

        async with self._inference_lock:
            return await asyncio.to_thread(self._run_inference, audio_bytes, is_final)

    async def transcribe(self, audio_bytes: bytes) -> dict[str, Any]:
        return await self._transcribe_bytes(audio_bytes, is_final=True)

    def start_stream(self, stream_id: str) -> None:
        with self._streams_lock:
            self._streams[stream_id] = BufferingStreamState(stream_id=stream_id)

    async def append_stream(self, stream_id: str, audio_bytes: bytes) -> dict[str, Any]:
        with self._streams_lock:
            state = self._streams.get(stream_id)

        if state is None:
            raise KeyError(f"Unknown STT stream: {stream_id}")

        if audio_bytes:
            state.audio_buffer.extend(audio_bytes)

        total_bytes = len(state.audio_buffer)
        now = time.monotonic()
        enough_audio = total_bytes >= self.partial_min_audio_bytes
        enough_new_audio = (total_bytes - state.last_decode_bytes) >= self.partial_min_new_audio_bytes
        enough_time = (now - state.last_decode_at) * 1000 >= self.partial_refresh_ms

        if not enough_audio or not (enough_new_audio or enough_time):
            return state.last_partial_result or _empty_result(
                self.language,
                False,
                round((total_bytes / (self.sample_rate * 2)) * 1000),
            )

        audio_snapshot = bytes(state.audio_buffer)
        result = await self._transcribe_bytes(audio_snapshot, is_final=False)
        state.last_decode_at = now
        state.last_decode_bytes = total_bytes
        state.last_partial_result = result
        return result

    async def finalize_stream(self, stream_id: str) -> dict[str, Any]:
        with self._streams_lock:
            state = self._streams.pop(stream_id, None)

        if state is None:
            raise KeyError(f"Unknown STT stream: {stream_id}")

        return await self._transcribe_bytes(bytes(state.audio_buffer), is_final=True)

    def abort_stream(self, stream_id: str) -> bool:
        with self._streams_lock:
            state = self._streams.pop(stream_id, None)

        return state is not None

    def active_stream_count(self) -> int:
        with self._streams_lock:
            return len(self._streams)


class _VoskStreamingRecognizer:
    def __init__(self, model: Any, sample_rate: int):
        from vosk import KaldiRecognizer

        self.sample_rate = sample_rate
        self.recognizer = KaldiRecognizer(model, sample_rate)
        self.recognizer.SetWords(True)
        self.bytes_processed = 0

    def _words_from_payload(self, payload: dict[str, Any]) -> list[dict[str, Any]]:
        words = []
        for word in payload.get("result") or []:
            words.append(
                {
                    "word": word.get("word", ""),
                    "start": round(float(word.get("start", 0.0)), 3),
                    "end": round(float(word.get("end", 0.0)), 3),
                    "probability": round(float(word.get("conf", 0.0)), 3),
                }
            )
        return words

    def _result_from_payload(self, payload: dict[str, Any], is_final: bool, partial_override: str | None = None) -> dict[str, Any]:
        text = (partial_override if partial_override is not None else payload.get("text") or "").strip()
        words = self._words_from_payload(payload) if partial_override is None else []
        duration_ms = round((self.bytes_processed / (self.sample_rate * 2)) * 1000)
        confidence = round(mean(word["probability"] for word in words), 3) if words else 0.0
        segment = {
            "id": 0,
            "start": words[0]["start"] if words else 0.0,
            "end": words[-1]["end"] if words else round(duration_ms / 1000, 3),
            "text": text,
            "avgLogprob": None,
            "noSpeechProb": None,
            "words": words,
        } if text else None

        return {
            "text": text,
            "confidence": confidence,
            "durationMs": duration_ms,
            "language": "en",
            "languageProbability": 0.0,
            "words": words,
            "segments": [segment] if segment else [],
            "wordCount": len(words),
            "segmentCount": 1 if segment else 0,
            "isFinal": is_final,
        }

    def append(self, audio_bytes: bytes) -> dict[str, Any]:
        self.bytes_processed += len(audio_bytes)
        accepted = self.recognizer.AcceptWaveform(audio_bytes)

        if accepted:
            payload = json.loads(self.recognizer.Result())
            result = self._result_from_payload(payload, False)
            result["accepted"] = True
            return result

        payload = json.loads(self.recognizer.PartialResult())
        partial_text = (payload.get("partial") or "").strip()
        result = self._result_from_payload({}, False, partial_override=partial_text)
        result["accepted"] = False
        return result

    def finalize(self) -> dict[str, Any]:
        payload = json.loads(self.recognizer.FinalResult())
        return self._result_from_payload(payload, True)


class VoskTranscriber:
    def __init__(self, *, sample_rate: int, model_path: str, model_url: str):
        from vosk import Model, SetLogLevel

        self.sample_rate = sample_rate
        resolved_path = ensure_vosk_model(model_path, model_url)
        SetLogLevel(-1)
        self.model = Model(resolved_path)
        self._streams: dict[str, _VoskStreamingRecognizer] = {}
        self._streams_lock = Lock()
        self.provider_name = "vosk"
        self.provider_details = {
            "modelPath": resolved_path,
        }
        log("info", "stt-service", "vosk_model_loaded", model_path=resolved_path, sample_rate=sample_rate)

    async def transcribe(self, audio_bytes: bytes) -> dict[str, Any]:
        recognizer = _VoskStreamingRecognizer(self.model, self.sample_rate)

        chunk_size = 4000
        for offset in range(0, len(audio_bytes), chunk_size):
            recognizer.append(audio_bytes[offset:offset + chunk_size])

        return recognizer.finalize()

    def start_stream(self, stream_id: str) -> None:
        with self._streams_lock:
            self._streams[stream_id] = _VoskStreamingRecognizer(self.model, self.sample_rate)

    async def append_stream(self, stream_id: str, audio_bytes: bytes) -> dict[str, Any]:
        with self._streams_lock:
            recognizer = self._streams.get(stream_id)

        if recognizer is None:
            raise KeyError(f"Unknown STT stream: {stream_id}")

        return recognizer.append(audio_bytes)

    async def finalize_stream(self, stream_id: str) -> dict[str, Any]:
        with self._streams_lock:
            recognizer = self._streams.pop(stream_id, None)

        if recognizer is None:
            raise KeyError(f"Unknown STT stream: {stream_id}")

        return recognizer.finalize()

    def abort_stream(self, stream_id: str) -> bool:
        with self._streams_lock:
            recognizer = self._streams.pop(stream_id, None)

        return recognizer is not None

    def active_stream_count(self) -> int:
        with self._streams_lock:
            return len(self._streams)


def create_transcriber(*, provider: str, sample_rate: int, config: dict[str, Any]):
    normalized = provider.strip().lower()

    if normalized == "vosk":
        return VoskTranscriber(
            sample_rate=sample_rate,
            model_path=config["vosk_model_path"],
            model_url=config["vosk_model_url"],
        )

    if normalized == "faster-whisper":
        return FasterWhisperTranscriber(
            sample_rate=sample_rate,
            model_name=config["faster_whisper_model"],
            device=config["faster_whisper_device"],
            compute_type=config["faster_whisper_compute_type"],
            language=config["stt_language"],
            task=config["stt_task"],
            beam_size=config["stt_beam_size"],
            best_of=config["stt_best_of"],
            word_timestamps=True,
            partial_min_audio_ms=config["stt_partial_min_audio_ms"],
            partial_refresh_ms=config["stt_partial_refresh_ms"],
            partial_min_new_audio_ms=config["stt_partial_min_new_audio_ms"],
        )

    raise ValueError(f"Unsupported STT provider: {provider}")
