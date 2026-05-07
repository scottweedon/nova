# Self-Hosted Real-Time Voice Assistant MVP

Browser-based voice assistant MVP with modular Docker services for a voice gateway, VAD, STT, LLM, and TTS. It avoids Deepgram and any managed voice-agent orchestration platform. The default setup now runs with real local Vosk STT, Piper TTS, and an Ollama-compatible LLM adapter that can fall back to mock text. `faster-whisper` remains available as an optional STT provider.

## Overview

The browser captures microphone audio, converts it to 16 kHz mono PCM16LE, and streams frames to the `voice-gateway` over WebSocket. The gateway calls the VAD service for speech detection, streams frames into `stt-service` for live partial transcripts, buffers utterances for fallback/final handling, forwards final transcripts to the LLM service, then streams assistant text and Piper audio back to the browser for playback.

## Architecture

```text
Browser UI
  |  WebSocket (JSON + binary PCM16LE)
  v
voice-gateway:3000
  |-- HTTP --> vad-service:7001   POST /detect
  |-- WebSocket --> stt-service:7002/ws   internal streaming STT
  |-- HTTP --> stt-service:7002   POST /transcribe (one-shot / fallback)
  |-- HTTP --> llm-service:7003   POST /chat
  |-- HTTP --> tts-service:7004   POST /synthesize
  |
  `-- binary PCM16LE streamed back to browser

Optional:
llm-service --> Ollama over Docker network or external URL
```

## Services

- `voice-gateway`: Node.js WebSocket gateway, browser UI host, session state machine, turn detection, barge-in control, orchestration, and structured logging.
- `vad-service`: simple energy-based VAD over HTTP. Replaceable later with Silero or WebRTC VAD.
- `stt-service`: provider-selectable local STT service. Default is Vosk for low-latency local transcription. Optional `faster-whisper` mode is available for richer decoding at higher cost.
- `llm-service`: Ollama-compatible adapter with mock fallback.
- `tts-service`: Python Piper wrapper that downloads and caches a local voice, synthesizes assistant speech, and returns raw PCM16LE.
- `ollama`: local Ollama runtime used by default.
- `ollama-pull`: one-shot init container that ensures the configured Ollama model is downloaded before `llm-service` starts.

## Project structure

```text
.
├── .env.example
├── .gitignore
├── docker-compose.yml
├── README.md
└── services/
    ├── voice-gateway/
    │   ├── Dockerfile
    │   ├── package.json
    │   ├── src/
    │   │   ├── audio/
    │   │   │   ├── AudioQueue.js
    │   │   │   └── pcm.js
    │   │   ├── clients/
    │   │   │   ├── LlmClient.js
    │   │   │   ├── SttClient.js
    │   │   │   ├── TtsClient.js
    │   │   │   └── VadClient.js
    │   │   ├── public/
    │   │   │   ├── app.js
    │   │   │   ├── audio-capture-worklet.js
    │   │   │   ├── index.html
    │   │   │   └── styles.css
    │   │   ├── sessions/
    │   │   │   └── VoiceSession.js
    │   │   ├── logger.js
    │   │   └── server.js
    │   └── test/
    │       ├── pcm.test.js
    │       └── voice-session.test.js
    ├── vad-service/
    │   ├── Dockerfile
    │   ├── package.json
    │   ├── src/
    │   │   ├── logger.js
    │   │   ├── server.js
    │   │   └── vad.js
    │   └── test/
    │       └── vad.test.js
    ├── stt-service/
    │   ├── Dockerfile
    │   ├── requirements.txt
    │   └── src/
    │       ├── logger.py
    │       ├── server.py
    │       └── transcriber.py
    ├── llm-service/
    │   ├── Dockerfile
    │   ├── package.json
    │   └── src/
    │       ├── logger.js
    │       └── server.js
    └── tts-service/
        ├── Dockerfile
        ├── requirements.txt
        ├── src/
        │   ├── audio.py
        │   ├── logger.py
        │   ├── model_store.py
        │   ├── server.py
        │   └── synthesizer.py
        └── test/
            ├── test_audio.py
            └── test_model_store.py
```

## How to run

```bash
cp .env.example .env
docker compose up --build
```

Then open `http://localhost:3000`.

The first `stt-service` startup downloads the configured model for the active provider into a Docker volume:

- `vosk` uses `vosk-model-data`
- `faster-whisper` uses `whisper-model-cache`

The first `tts-service` startup downloads the configured Piper voice into `piper-voice-data`.
The default Compose startup also starts Ollama and pulls the configured model into `ollama-data` before `llm-service` comes up.

If Ollama runs outside Docker instead, set `OLLAMA_BASE_URL` in `.env` to the reachable host URL. You can leave `LLM_USE_OLLAMA=true`.

## Browser flow

1. Open the UI and click `Start`.
2. The browser asks for microphone permission.
3. Audio frames are captured with an `AudioWorklet` when available, with `ScriptProcessorNode` fallback for compatibility, then downsampled to 16 kHz PCM16LE and sent as binary WebSocket frames.
4. The gateway sends each frame to VAD and tracks the turn state.
5. While the user is speaking, the gateway streams PCM chunks into STT and forwards partial transcripts to the browser.
6. After `SILENCE_MS` of silence, the utterance is finalized and STT returns the final transcript.
7. The transcript is sent to the LLM service.
8. The LLM reply is streamed back from `llm-service`.
9. As complete sentence-sized chunks become available, the gateway sends them to TTS.
10. Piper synthesizes each chunk, the service resamples it if needed, and streams raw PCM16LE back.
11. The gateway forwards assistant audio to the browser for playback while still listening for barge-in.

## WebSocket protocol

Client to gateway:

- binary frame: PCM16LE mono 16 kHz audio
- `{ "type": "start" }`
- `{ "type": "stop" }`
- `{ "type": "clear" }`

Gateway to client:

- `{ "type": "state", "state": "idle" | "listening" | "user_speaking" | "user_silence_pending" | "assistant_thinking" | "assistant_speaking" }`
- `{ "type": "partial_transcript", "text": "...", "confidence": 0.81, "language": "en", "words": [...] }`
- `{ "type": "final_transcript", "text": "...", "confidence": 0.89, "language": "en", "words": [...], "segments": [...] }`
- `{ "type": "assistant_text", "text": "...", "final": false }`
- `{ "type": "assistant_text", "text": "...", "final": true }`
- `{ "type": "clear_audio" }`
- `{ "type": "error", "message": "..." }`
- binary frame: assistant PCM16LE audio

## Internal service APIs

### `vad-service`

`POST /detect`

- Request: raw PCM16LE body
- Response:

```json
{
  "speech": true,
  "confidence": 0.82,
  "energy": 1234
}
```

### `stt-service`

`POST /transcribe`

- Request: raw PCM16LE utterance buffer
- Implementation: provider-selectable local STT engine. Default is Vosk.
- Response:

```json
{
  "text": "What is the status of the firewall?",
  "confidence": 0.91,
  "durationMs": 1480,
  "language": "en",
  "languageProbability": 0.99,
  "wordCount": 6,
  "words": [
    { "word": "what", "start": 0.02, "end": 0.28, "probability": 0.98 }
  ],
  "segments": [
    {
      "id": 0,
      "start": 0.0,
      "end": 1.48,
      "text": "what is the status of the firewall",
      "avgLogprob": -0.14,
      "noSpeechProb": 0.01,
      "words": []
    }
  ]
}
```

Internal WebSocket endpoint used by `voice-gateway`:

- `GET /ws`

Gateway-to-STT messages:

```json
{ "requestId": "uuid", "type": "start", "streamId": "session-1" }
{ "requestId": "uuid", "type": "finalize", "streamId": "session-1" }
{ "requestId": "uuid", "type": "abort", "streamId": "session-1" }
```

Gateway-to-STT binary frames:

- binary frame: raw PCM16LE audio for the currently active STT stream on that WebSocket

Example partial response:

```json
{
  "requestId": "uuid",
  "type": "partial",
  "streamId": "session-1",
  "transcript": {
    "text": "what is the",
    "confidence": 0.84,
    "durationMs": 980,
    "language": "en",
    "languageProbability": 0.99,
    "wordCount": 3,
    "words": [
      { "word": "what", "start": 0.02, "end": 0.28, "probability": 0.98 }
    ],
    "segments": [],
    "isFinal": false
  }
}
```

### `llm-service`

`POST /chat`

```json
{
  "messages": [
    { "role": "system", "content": "You are a helpful voice assistant." },
    { "role": "user", "content": "..." }
  ],
  "stream": false
}
```

MVP response:

```json
{
  "text": "The firewall is currently online.",
  "provider": "mock"
}
```

If `stream=true`, the service now returns NDJSON events:

```json
{ "type": "delta", "delta": "The ", "text": "The ", "provider": "mock" }
{ "type": "done", "text": "The firewall is currently online.", "provider": "mock" }
```

### `tts-service`

`POST /synthesize`

```json
{
  "text": "The firewall is currently online.",
  "format": {
    "encoding": "pcm16le",
    "sampleRate": 16000,
    "channels": 1
  }
}
```

Response body: raw PCM16LE bytes synthesized by Piper. The service accepts the requested sample rate and resamples from the voice's native rate when needed.

If `stream=true`, the service returns the same audio as a chunked binary response so the gateway can forward audio earlier.

## Environment variables

- `PORT=3000`
- `VAD_SERVICE_URL=http://vad-service:7001`
- `STT_SERVICE_URL=http://stt-service:7002`
- `STT_STREAM_URL=ws://stt-service:7002/ws`
- `LLM_SERVICE_URL=http://llm-service:7003`
- `TTS_SERVICE_URL=http://tts-service:7004`
- `AUDIO_SAMPLE_RATE=16000`
- `AUDIO_CHANNELS=1`
- `AUDIO_FRAME_MS=20`
- `STT_STREAM_BATCH_MS=200`
- `PRE_SPEECH_MS=240`
- `VAD_START_FRAMES=2`
- `VAD_END_FRAMES=3`
- `BARGE_IN_FRAMES=3`
- `ASSISTANT_BARGE_IN_IGNORE_MS=200`
- `ASSISTANT_SEGMENT_MIN_CHARS=24`
- `ASSISTANT_SEGMENT_SOFT_MAX_CHARS=72`
- `SILENCE_MS=750`
- `VAD_ENERGY_THRESHOLD=500`
- `OLLAMA_BASE_URL=http://ollama:11434`
- `OLLAMA_MODEL=qwen2.5:0.5b`
- `LLM_USE_OLLAMA=true`
- `OLLAMA_AUTO_PULL=true`
- `SYSTEM_PROMPT=You are a concise helpful voice assistant.`
- `STT_MAX_BODY_BYTES=20971520`
- `TTS_MAX_BODY_BYTES=1048576`
- `STT_PROVIDER=vosk`
- `VOSK_MODEL_PATH=/models/vosk/vosk-model-small-en-us-0.15`
- `VOSK_MODEL_URL=https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip`
- `FASTER_WHISPER_MODEL=small.en`
- `FASTER_WHISPER_DEVICE=cpu`
- `FASTER_WHISPER_COMPUTE_TYPE=int8`
- `STT_LANGUAGE=en`
- `STT_TASK=transcribe`
- `STT_BEAM_SIZE=1`
- `STT_BEST_OF=1`
- `STT_PARTIAL_MIN_AUDIO_MS=500`
- `STT_PARTIAL_REFRESH_MS=350`
- `STT_PARTIAL_MIN_NEW_AUDIO_MS=240`
- `PIPER_VOICE=en_US-lessac-low`
- `PIPER_DATA_DIR=/models/piper`
- `PIPER_USE_CUDA=false`
- `PIPER_SPEAKER_ID=`
- `PIPER_LENGTH_SCALE=1.0`
- `PIPER_NOISE_SCALE=0.667`
- `PIPER_NOISE_W_SCALE=0.8`
- `PIPER_VOLUME=1.0`
- `PIPER_NORMALIZE_AUDIO=true`
- `TTS_STREAM_CHUNK_BYTES=4096`

## Choosing the STT provider

The gateway is already isolated behind `stt-service`, so provider changes only need to preserve `POST /transcribe` and the internal `/ws` message contract.

Default:

- `STT_PROVIDER=vosk`

Optional:

- `STT_PROVIDER=faster-whisper`

- `vosk`: fastest startup and lower CPU cost. Good default for the MVP.
- `faster-whisper`: better transcript quality and richer metadata potential, but slower and heavier on CPU.
- `Whisper.cpp`: wrap the CLI or library inside `stt-service` and keep the same response shape.

Recommended next upgrade:

1. Add STT alternative hypotheses and speaker-aware metadata.
2. Tune the chosen provider for your hardware and latency budget.
3. Move the STT WebSocket protocol to gRPC streaming if you want stronger schema enforcement.

## Using Piper TTS

`tts-service` now wraps Piper directly and preserves the same `POST /synthesize` contract expected by the gateway.

- Default voice: `en_US-lessac-low`
- Voice files are downloaded on first startup into `piper-voice-data`
- The gateway requests 16 kHz mono PCM16LE, and `tts-service` resamples from the voice's native rate if needed

To change voices, set `PIPER_VOICE` to another Piper voice name supported by `piper.download_voices`, then restart `tts-service`.

For GPU-backed Piper later, set `PIPER_USE_CUDA=true` and use a CUDA-capable base/runtime if your host setup supports it.

If you want a different engine later:

- `Kokoro`: expose an HTTP wrapper that returns PCM16LE
- `XTTS` or `Coqui`: synthesize server-side, resample to 16 kHz mono, and keep the same response contract

## Using Ollama locally

Three options:

1. Use the default Compose setup, which starts `ollama`, pulls `OLLAMA_MODEL`, and points `llm-service` at `http://ollama:11434`.
2. Run Ollama on the host and set `OLLAMA_BASE_URL` to that host URL reachable from `llm-service`.
3. Set `LLM_USE_OLLAMA=false` if you intentionally want the mock response path.

If you use Ollama:

- set `OLLAMA_MODEL=qwen2.5:0.5b`
- leave `LLM_USE_OLLAMA=true`

The default stack uses Ollama's `/api/pull` endpoint to download the configured model before `llm-service` starts, and `llm-service` can also auto-pull on demand if `OLLAMA_AUTO_PULL=true`. The default `qwen2.5:0.5b` model is chosen because it fits constrained local Docker memory budgets more reliably than larger variants. Inference uses `/api/chat`. If Ollama later fails at request time, `llm-service` still falls back to a mock response instead of taking down the whole pipeline.

## Known limitations

- VAD is still energy-based, even though the gateway now applies start/end frame hysteresis and barge-in guards on top of it.
- Vosk remains the default because `faster-whisper` is significantly slower on CPU in this stack.
- STT now emits partial transcripts and metadata over a binary-audio WebSocket, but it is still one active utterance stream per session.
- LLM responses are token streamed, but the gateway currently chunks them into phrase-sized TTS requests rather than true incremental speech synthesis.
- Piper still synthesizes each text chunk before that chunk is streamed, so true phoneme-level live TTS is not implemented yet.
- Browser capture prefers `AudioWorklet`, but still falls back to `ScriptProcessorNode` on older browsers.
- The gateway keeps a short pre-speech buffer to avoid clipping utterance onsets, but onset quality still depends on browser capture timing and VAD sensitivity.
- The gateway currently calls VAD via HTTP per audio frame, which is easy to swap later but not optimal for latency.

## Next steps

1. Replace HTTP-per-frame VAD with a streaming VAD service or move VAD into the gateway process.
2. Make Piper chunking even more incremental, for example on phrase timing or punctuation confidence rather than simple character thresholds.
3. Add persistent conversation storage and authentication.
4. Add integration tests that exercise the full WebSocket-to-service pipeline.
5. Add observability for latency breakdowns across VAD, STT, LLM, and TTS.
