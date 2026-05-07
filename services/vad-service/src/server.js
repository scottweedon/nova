const express = require("express");
const { detectSpeech } = require("./vad");
const { createLogger } = require("./logger");

const app = express();
const log = createLogger("vad-service");
const port = Number(process.env.PORT || 7001);
const threshold = Number(process.env.VAD_ENERGY_THRESHOLD || 500);

app.use(express.raw({
  type: "application/octet-stream",
  limit: "1mb"
}));

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "vad-service",
    threshold
  });
});

app.post("/detect", (req, res) => {
  const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const result = detectSpeech(buffer, threshold);

  log("info", "vad_detected", {
    bytes: buffer.length,
    speech: result.speech,
    energy: result.energy
  });

  res.json(result);
});

const server = app.listen(port, () => {
  log("info", "server_started", { port, threshold });
});

function shutdown(signal) {
  log("info", "shutdown_requested", { signal });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

