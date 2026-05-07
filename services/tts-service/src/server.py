import os

from aiohttp import web

from logger import log
from synthesizer import PiperSynthesizer


SERVICE = "tts-service"
PORT = int(os.getenv("PORT", "7004"))
DEFAULT_SAMPLE_RATE = int(os.getenv("AUDIO_SAMPLE_RATE", "16000"))
DEFAULT_CHANNELS = int(os.getenv("AUDIO_CHANNELS", "1"))
MAX_BODY_BYTES = int(os.getenv("TTS_MAX_BODY_BYTES", "1048576"))
VOICE_NAME = os.getenv("PIPER_VOICE", "en_US-lessac-low")
DATA_DIR = os.getenv("PIPER_DATA_DIR", "/models/piper")
USE_CUDA = os.getenv("PIPER_USE_CUDA", "false").lower() == "true"
SPEAKER_ID = os.getenv("PIPER_SPEAKER_ID")
LENGTH_SCALE = float(os.getenv("PIPER_LENGTH_SCALE", "1.0"))
NOISE_SCALE = float(os.getenv("PIPER_NOISE_SCALE", "0.667"))
NOISE_W_SCALE = float(os.getenv("PIPER_NOISE_W_SCALE", "0.8"))
VOLUME = float(os.getenv("PIPER_VOLUME", "1.0"))
NORMALIZE_AUDIO = os.getenv("PIPER_NORMALIZE_AUDIO", "true").lower() == "true"
STREAM_CHUNK_BYTES = int(os.getenv("TTS_STREAM_CHUNK_BYTES", "4096"))

synthesizer = PiperSynthesizer(
    voice_name_or_path=VOICE_NAME,
    data_dir=DATA_DIR,
    use_cuda=USE_CUDA,
    speaker_id=int(SPEAKER_ID) if SPEAKER_ID not in (None, "") else None,
    length_scale=LENGTH_SCALE,
    noise_scale=NOISE_SCALE,
    noise_w_scale=NOISE_W_SCALE,
    volume=VOLUME,
    normalize_audio=NORMALIZE_AUDIO,
)


def build_health_payload():
    return {
        "status": "ok",
        "service": SERVICE,
        "mode": synthesizer.provider_name,
        "sampleRate": DEFAULT_SAMPLE_RATE,
        "channels": DEFAULT_CHANNELS,
        **synthesizer.provider_details,
    }


async def health(_request: web.Request) -> web.Response:
    return web.json_response(build_health_payload())


async def synthesize(request: web.Request) -> web.Response:
    payload = await request.json()
    text = str(payload.get("text") or "")
    stream = bool(payload.get("stream"))
    format_payload = payload.get("format") or {}
    encoding = str(format_payload.get("encoding") or "pcm16le").lower()
    sample_rate = int(format_payload.get("sampleRate") or DEFAULT_SAMPLE_RATE)
    channels = int(format_payload.get("channels") or DEFAULT_CHANNELS)

    if encoding != "pcm16le":
        raise web.HTTPBadRequest(text="Only pcm16le output is supported.")

    if channels != 1:
        raise web.HTTPBadRequest(text="Only mono output is supported.")

    try:
        audio_bytes = await synthesizer.synthesize(text, sample_rate, channels)
    except Exception as error:
        log("error", SERVICE, "speech_synthesis_failed", error=str(error), textLength=len(text))
        return web.json_response({"error": str(error)}, status=500)

    log(
        "info",
        SERVICE,
        "speech_synthesized",
        textLength=len(text),
        bytes=len(audio_bytes),
        sampleRate=sample_rate,
        channels=channels,
    )

    headers = {
        "content-type": "application/octet-stream",
        "x-audio-encoding": "pcm16le",
        "x-audio-sample-rate": str(sample_rate),
        "x-audio-channels": str(channels),
    }

    if not stream:
        return web.Response(body=audio_bytes, headers=headers)

    response = web.StreamResponse(headers=headers)
    await response.prepare(request)

    chunk_size = max(512, STREAM_CHUNK_BYTES)
    for index in range(0, len(audio_bytes), chunk_size):
        await response.write(audio_bytes[index:index + chunk_size])

    await response.write_eof()
    return response


async def init_app() -> web.Application:
    app = web.Application(client_max_size=MAX_BODY_BYTES)
    app.router.add_get("/health", health)
    app.router.add_post("/synthesize", synthesize)
    return app


if __name__ == "__main__":
    log(
        "info",
        SERVICE,
        "server_started",
        port=PORT,
        mode=synthesizer.provider_name,
        **synthesizer.provider_details,
    )
    web.run_app(init_app(), host="0.0.0.0", port=PORT)
