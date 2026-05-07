const { randomUUID } = require("crypto");
const { WebSocket } = require("ws");

function deriveWsUrl(baseUrl) {
  if (baseUrl.startsWith("ws://") || baseUrl.startsWith("wss://")) {
    return baseUrl;
  }

  if (baseUrl.startsWith("https://")) {
    return `${baseUrl.replace("https://", "wss://")}/ws`;
  }

  return `${baseUrl.replace("http://", "ws://")}/ws`;
}

class StreamingSttSession {
  constructor({ wsUrl, timeoutMs, sessionId }) {
    this.wsUrl = wsUrl;
    this.timeoutMs = timeoutMs;
    this.sessionId = sessionId;
    this.ws = null;
    this.connectPromise = null;
    this.pending = new Map();
    this.pendingBinary = [];
    this.activeStreamId = null;
    this.closed = false;
  }

  async ensureConnected() {
    if (this.closed) {
      throw new Error("Streaming STT session is closed.");
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      const cleanup = () => {
        ws.removeAllListeners("open");
        ws.removeAllListeners("error");
      };

      ws.once("open", () => {
        cleanup();
        this.attachSocketHandlers(ws);
        resolve();
      });

      ws.once("error", (error) => {
        cleanup();
        reject(error);
      });
    }).finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  attachSocketHandlers(ws) {
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        return;
      }

      let payload;
      try {
        payload = JSON.parse(data.toString());
      } catch (error) {
        return;
      }

      const requestId = payload.requestId;
      if (!requestId) {
        if (payload.type === "partial" && this.pendingBinary.length > 0) {
          const pendingBinary = this.pendingBinary.shift();
          clearTimeout(pendingBinary.timeout);
          pendingBinary.resolve(payload);
        }
        return;
      }

      if (!this.pending.has(requestId)) {
        return;
      }

      const pending = this.pending.get(requestId);
      this.pending.delete(requestId);
      clearTimeout(pending.timeout);

      if (payload.type === "error") {
        pending.reject(new Error(payload.message || "Unknown STT WebSocket error."));
        return;
      }

      pending.resolve(payload);
    });

    ws.on("close", () => {
      for (const [requestId, pending] of this.pending.entries()) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("STT streaming socket closed."));
        this.pending.delete(requestId);
      }

      while (this.pendingBinary.length > 0) {
        const pendingBinary = this.pendingBinary.shift();
        clearTimeout(pendingBinary.timeout);
        pendingBinary.reject(new Error("STT streaming socket closed."));
      }

      this.activeStreamId = null;
      this.ws = null;
    });

    ws.on("error", (error) => {
      for (const [requestId, pending] of this.pending.entries()) {
        clearTimeout(pending.timeout);
        pending.reject(error);
        this.pending.delete(requestId);
      }

      while (this.pendingBinary.length > 0) {
        const pendingBinary = this.pendingBinary.shift();
        clearTimeout(pendingBinary.timeout);
        pendingBinary.reject(error);
      }
    });
  }

  async request(type, payload = {}) {
    await this.ensureConnected();

    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`STT ${type} request timed out.`));
      }, this.timeoutMs);

      this.pending.set(requestId, {
        resolve,
        reject,
        timeout
      });

      this.ws.send(JSON.stringify({
        requestId,
        type,
        sessionId: this.sessionId,
        ...payload
      }));
    });
  }

  async startUtterance(streamId) {
    this.activeStreamId = streamId;
    return this.request("start", { streamId });
  }

  async appendChunk(streamId, buffer) {
    await this.ensureConnected();

    if (this.activeStreamId !== streamId) {
      throw new Error(`STT stream mismatch. Expected ${this.activeStreamId || "none"}, got ${streamId}.`);
    }

    const response = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const index = this.pendingBinary.findIndex((entry) => entry.timeout === timeout);
        if (index >= 0) {
          this.pendingBinary.splice(index, 1);
        }
        reject(new Error("STT append request timed out."));
      }, this.timeoutMs);

      this.pendingBinary.push({
        resolve,
        reject,
        timeout
      });

      this.ws.send(buffer, { binary: true });
    });

    return response.transcript || null;
  }

  async finalizeUtterance(streamId) {
    if (this.activeStreamId === streamId) {
      this.activeStreamId = null;
    }
    const response = await this.request("finalize", { streamId });
    return response.transcript || null;
  }

  async abortUtterance(streamId) {
    if (this.activeStreamId === streamId) {
      this.activeStreamId = null;
    }
    const response = await this.request("abort", { streamId });
    return response.existed ?? false;
  }

  close() {
    this.closed = true;

    for (const [requestId, pending] of this.pending.entries()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("Streaming STT session closed."));
      this.pending.delete(requestId);
    }

    while (this.pendingBinary.length > 0) {
      const pendingBinary = this.pendingBinary.shift();
      clearTimeout(pendingBinary.timeout);
      pendingBinary.reject(new Error("Streaming STT session closed."));
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
  }
}

class SttClient {
  constructor({ baseUrl, wsUrl, timeoutMs = 10000 }) {
    this.baseUrl = baseUrl;
    this.wsUrl = wsUrl || deriveWsUrl(baseUrl);
    this.timeoutMs = timeoutMs;
  }

  createStreamingSession(sessionId) {
    return new StreamingSttSession({
      wsUrl: this.wsUrl,
      timeoutMs: this.timeoutMs,
      sessionId
    });
  }

  async transcribe(buffer) {
    const response = await fetch(`${this.baseUrl}/transcribe`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream"
      },
      body: buffer,
      signal: AbortSignal.timeout(this.timeoutMs)
    });

    if (!response.ok) {
      throw new Error(`STT request failed with ${response.status}`);
    }

    return response.json();
  }
}

module.exports = { SttClient };
