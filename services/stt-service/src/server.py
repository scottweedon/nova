import json
import os

from aiohttp import WSMsgType, web

from logger import log
from transcriber import create_transcriber


SERVICE = "stt-service"
PORT = int(os.getenv("PORT", "7002"))
SAMPLE_RATE = int(os.getenv("AUDIO_SAMPLE_RATE", "16000"))
MAX_BODY_BYTES = int(os.getenv("STT_MAX_BODY_BYTES", str(20 * 1024 * 1024)))
PROVIDER = os.getenv("STT_PROVIDER", "vosk")
VOSK_MODEL_PATH = os.getenv("VOSK_MODEL_PATH", "/models/vosk/vosk-model-small-en-us-0.15")
VOSK_MODEL_URL = os.getenv(
    "VOSK_MODEL_URL",
    "https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip",
)
MODEL_NAME = os.getenv("FASTER_WHISPER_MODEL", "small.en")
DEVICE = os.getenv("FASTER_WHISPER_DEVICE", "cpu")
COMPUTE_TYPE = os.getenv("FASTER_WHISPER_COMPUTE_TYPE", "int8")
LANGUAGE = os.getenv("STT_LANGUAGE", "en") or None
TASK = os.getenv("STT_TASK", "transcribe")
BEAM_SIZE = int(os.getenv("STT_BEAM_SIZE", "1"))
BEST_OF = int(os.getenv("STT_BEST_OF", "1"))
PARTIAL_MIN_AUDIO_MS = int(os.getenv("STT_PARTIAL_MIN_AUDIO_MS", "500"))
PARTIAL_REFRESH_MS = int(os.getenv("STT_PARTIAL_REFRESH_MS", "350"))
PARTIAL_MIN_NEW_AUDIO_MS = int(os.getenv("STT_PARTIAL_MIN_NEW_AUDIO_MS", "240"))

transcriber = create_transcriber(
    provider=PROVIDER,
    sample_rate=SAMPLE_RATE,
    config={
        "vosk_model_path": VOSK_MODEL_PATH,
        "vosk_model_url": VOSK_MODEL_URL,
        "faster_whisper_model": MODEL_NAME,
        "faster_whisper_device": DEVICE,
        "faster_whisper_compute_type": COMPUTE_TYPE,
        "stt_language": LANGUAGE,
        "stt_task": TASK,
        "stt_beam_size": BEAM_SIZE,
        "stt_best_of": BEST_OF,
        "stt_partial_min_audio_ms": PARTIAL_MIN_AUDIO_MS,
        "stt_partial_refresh_ms": PARTIAL_REFRESH_MS,
        "stt_partial_min_new_audio_ms": PARTIAL_MIN_NEW_AUDIO_MS,
    },
)


def build_health_payload():
    return {
        "status": "ok",
        "service": SERVICE,
        "mode": transcriber.provider_name,
        "sampleRate": SAMPLE_RATE,
        "activeStreams": transcriber.active_stream_count(),
        **transcriber.provider_details,
    }


async def health(_request: web.Request) -> web.Response:
    return web.json_response(build_health_payload())


async def transcribe(request: web.Request) -> web.Response:
    audio_bytes = await request.read()
    duration_ms = round((len(audio_bytes) / (SAMPLE_RATE * 2)) * 1000)

    try:
        result = await transcriber.transcribe(audio_bytes)
        log(
            "info",
            SERVICE,
            "utterance_transcribed",
            bytes=len(audio_bytes),
            durationMs=duration_ms,
            text=result["text"],
            confidence=result["confidence"],
            language=result["language"],
        )
        return web.json_response(result)
    except Exception as error:
        log(
            "error",
            SERVICE,
            "transcription_failed",
            bytes=len(audio_bytes),
            durationMs=duration_ms,
            error=str(error),
        )
        return web.json_response({"error": str(error)}, status=500)


async def websocket_handler(request: web.Request) -> web.WebSocketResponse:
    ws = web.WebSocketResponse(heartbeat=30)
    await ws.prepare(request)
    active_stream_id = None

    log("info", SERVICE, "stt_ws_connected")

    try:
        async for message in ws:
            if message.type == WSMsgType.BINARY:
                if not active_stream_id:
                    await ws.send_json({"type": "error", "message": "No active stream for binary audio append."})
                    continue

                try:
                    transcript = await transcriber.append_stream(active_stream_id, bytes(message.data))
                    await ws.send_json(
                        {
                            "type": "partial",
                            "streamId": active_stream_id,
                            "transcript": transcript,
                        }
                    )
                except Exception as error:
                    log("error", SERVICE, "stt_ws_binary_append_failed", error=str(error))
                    await ws.send_json({"type": "error", "message": str(error)})
                continue

            if message.type != WSMsgType.TEXT:
                await ws.send_json({"type": "error", "message": "Unsupported WebSocket frame type."})
                continue

            try:
                payload = json.loads(message.data)
            except json.JSONDecodeError:
                await ws.send_json({"type": "error", "message": "Invalid JSON payload."})
                continue

            request_id = payload.get("requestId")
            message_type = payload.get("type")

            try:
                if message_type == "start":
                    active_stream_id = payload["streamId"]
                    transcriber.start_stream(active_stream_id)
                    await ws.send_json(
                        {
                            "requestId": request_id,
                            "type": "started",
                            "streamId": active_stream_id,
                        }
                    )
                    continue

                if message_type == "finalize":
                    stream_id = payload["streamId"]
                    transcript = await transcriber.finalize_stream(stream_id)
                    if active_stream_id == stream_id:
                        active_stream_id = None
                    await ws.send_json(
                        {
                            "requestId": request_id,
                            "type": "final",
                            "streamId": stream_id,
                            "transcript": transcript,
                        }
                    )
                    continue

                if message_type == "abort":
                    stream_id = payload["streamId"]
                    existed = transcriber.abort_stream(stream_id)
                    if active_stream_id == stream_id:
                        active_stream_id = None
                    await ws.send_json(
                        {
                            "requestId": request_id,
                            "type": "aborted",
                            "streamId": stream_id,
                            "existed": existed,
                        }
                    )
                    continue

                await ws.send_json(
                    {
                        "requestId": request_id,
                        "type": "error",
                        "message": f"Unsupported STT WS message type: {message_type}",
                    }
                )
            except KeyError as error:
                await ws.send_json(
                    {
                        "requestId": request_id,
                        "type": "error",
                        "message": str(error),
                    }
                )
            except Exception as error:
                log("error", SERVICE, "stt_ws_message_failed", error=str(error), messageType=message_type)
                await ws.send_json(
                    {
                        "requestId": request_id,
                        "type": "error",
                        "message": str(error),
                    }
                )
    finally:
        if active_stream_id:
            transcriber.abort_stream(active_stream_id)
        log("info", SERVICE, "stt_ws_disconnected")

    return ws


async def init_app() -> web.Application:
    app = web.Application(client_max_size=MAX_BODY_BYTES)
    app.router.add_get("/health", health)
    app.router.add_post("/transcribe", transcribe)
    app.router.add_get("/ws", websocket_handler)
    return app


if __name__ == "__main__":
    log(
        "info",
        SERVICE,
        "server_started",
        port=PORT,
        mode=transcriber.provider_name,
        **transcriber.provider_details,
    )
    web.run_app(init_app(), host="0.0.0.0", port=PORT)
