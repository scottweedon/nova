const http = require("http");
const path = require("path");
const express = require("express");
const { WebSocketServer } = require("ws");
const { VoiceSession } = require("./sessions/VoiceSession");
const { VadClient } = require("./clients/VadClient");
const { SttClient } = require("./clients/SttClient");
const { LlmClient } = require("./clients/LlmClient");
const { TtsClient } = require("./clients/TtsClient");
const { createLogger } = require("./logger");

const app = express();
const log = createLogger("voice-gateway");
const port = Number(process.env.PORT || 3000);
const config = {
  sampleRate: Number(process.env.AUDIO_SAMPLE_RATE || 16000),
  channels: Number(process.env.AUDIO_CHANNELS || 1),
  frameMs: Number(process.env.AUDIO_FRAME_MS || 20),
  sttBatchMs: Number(process.env.STT_STREAM_BATCH_MS || 200),
  preSpeechMs: Number(process.env.PRE_SPEECH_MS || 240),
  vadStartFrames: Number(process.env.VAD_START_FRAMES || 2),
  vadEndFrames: Number(process.env.VAD_END_FRAMES || 3),
  bargeInFrames: Number(process.env.BARGE_IN_FRAMES || 3),
  assistantBargeInIgnoreMs: Number(process.env.ASSISTANT_BARGE_IN_IGNORE_MS || 200),
  assistantSegmentMinChars: Number(process.env.ASSISTANT_SEGMENT_MIN_CHARS || 24),
  assistantSegmentSoftMaxChars: Number(process.env.ASSISTANT_SEGMENT_SOFT_MAX_CHARS || 72),
  silenceMs: Number(process.env.SILENCE_MS || 750),
  systemPrompt: process.env.SYSTEM_PROMPT || "You are a concise helpful voice assistant."
};

const clients = {
  vad: new VadClient({ baseUrl: process.env.VAD_SERVICE_URL || "http://vad-service:7001" }),
  stt: new SttClient({
    baseUrl: process.env.STT_SERVICE_URL || "http://stt-service:7002",
    wsUrl: process.env.STT_STREAM_URL || "ws://stt-service:7002/ws"
  }),
  llm: new LlmClient({ baseUrl: process.env.LLM_SERVICE_URL || "http://llm-service:7003" }),
  tts: new TtsClient({
    baseUrl: process.env.TTS_SERVICE_URL || "http://tts-service:7004",
    sampleRate: config.sampleRate,
    channels: config.channels
  })
};

app.use(express.static(path.join(__dirname, "public")));

app.get("/health", async (_req, res) => {
  res.json({
    status: "ok",
    service: "voice-gateway"
  });
});

app.get("/api/status", async (_req, res) => {
  try {
    const llm = await clients.llm.health();
    res.json({
      status: "ok",
      gateway: {
        status: "ok",
        service: "voice-gateway"
      },
      llm
    });
  } catch (error) {
    log("error", "status_probe_failed", { error: error.message });
    res.status(502).json({
      status: "error",
      gateway: {
        status: "ok",
        service: "voice-gateway"
      },
      llm: {
        status: "error",
        message: error.message
      }
    });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
const sessions = new Map();

wss.on("connection", (ws, request) => {
  const session = new VoiceSession({ ws, clients, config, log });
  sessions.set(session.id, session);

  log("info", "ws_connected", {
    sessionId: session.id,
    remoteAddress: request.socket.remoteAddress
  });

  ws.on("message", async (data, isBinary) => {
    try {
      await session.handleMessage(data, isBinary);
    } catch (error) {
      log("error", "ws_message_handler_failed", {
        sessionId: session.id,
        error: error.message
      });
    }
  });

  ws.on("close", () => {
    session.close();
    sessions.delete(session.id);
  });

  ws.on("error", (error) => {
    log("error", "ws_error", {
      sessionId: session.id,
      error: error.message
    });
  });
});

server.listen(port, () => {
  log("info", "server_started", { port });
});

function shutdown(signal) {
  log("info", "shutdown_requested", { signal });

  for (const session of sessions.values()) {
    session.close();
  }

  wss.close(() => {
    server.close(() => {
      process.exit(0);
    });
  });

  setTimeout(() => process.exit(1), 5000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
