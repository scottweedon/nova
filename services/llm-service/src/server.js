const express = require("express");
const { setTimeout: delay } = require("timers/promises");
const { createLogger } = require("./logger");

const app = express();
const log = createLogger("llm-service");
const port = Number(process.env.PORT || 7003);
const ollamaBaseUrl = process.env.OLLAMA_BASE_URL || "http://ollama:11434";
const ollamaModel = process.env.OLLAMA_MODEL || "qwen2.5:3b";
const useOllama = String(process.env.LLM_USE_OLLAMA || "true").toLowerCase() === "true";
const ollamaAutoPull = String(process.env.OLLAMA_AUTO_PULL || "true").toLowerCase() === "true";
const defaultSystemPrompt = process.env.SYSTEM_PROMPT || "You are a concise helpful voice assistant.";
let ollamaModelReady = false;
let ollamaEnsurePromise = null;
let ollamaStatus = useOllama ? "checking_model" : "mock";

app.use(express.json({ limit: "2mb" }));

function buildMockResponse(messages) {
  const lastUserMessage = [...messages].reverse().find((message) => message.role === "user");
  const userText = lastUserMessage?.content || "your request";
  const normalized = userText.toLowerCase();

  if (normalized.includes("firewall")) {
    return "The firewall appears online in this MVP flow. Replace the mock integrations to connect a real status source.";
  }

  if (normalized.includes("alert")) {
    return "The highest priority alert in this mocked environment is to replace the placeholder STT and TTS services with local models.";
  }

  return `I heard: "${userText}". This is a mock assistant response from the local MVP pipeline.`;
}

async function chatWithOllama(messages, signal) {
  await ensureOllamaModel();

  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: ollamaModel,
      messages,
      stream: false
    }),
    signal
  });

  if (!response.ok) {
    throw new Error(`Ollama request failed with ${response.status}`);
  }

  const payload = await response.json();
  return payload.message?.content || "";
}

async function* streamOllamaChat(messages, signal) {
  await ensureOllamaModel();

  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: ollamaModel,
      messages,
      stream: true
    }),
    signal
  });

  if (!response.ok) {
    throw new Error(`Ollama streaming request failed with ${response.status}`);
  }

  const decoder = new TextDecoder();
  let pending = "";
  let fullText = "";

  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const payload = JSON.parse(trimmed);
      const delta = payload.message?.content || "";
      if (delta) {
        fullText += delta;
        yield {
          type: "delta",
          delta,
          text: fullText,
          provider: "ollama"
        };
      }

      if (payload.done) {
        yield {
          type: "done",
          text: fullText,
          provider: "ollama",
          doneReason: payload.done_reason || null
        };
        return;
      }
    }
  }

  const trailing = pending.trim();
  if (trailing) {
    const payload = JSON.parse(trailing);
    const delta = payload.message?.content || "";
    if (delta) {
      fullText += delta;
      yield {
        type: "delta",
        delta,
        text: fullText,
        provider: "ollama"
      };
    }
  }

  yield {
    type: "done",
    text: fullText,
    provider: "ollama"
  };
}

function throwIfAborted(signal) {
  if (!signal?.aborted) {
    return;
  }

  const error = new Error("LLM stream aborted.");
  error.name = "AbortError";
  throw error;
}

async function* streamMockResponse(messages, signal) {
  const text = buildMockResponse(messages);
  const tokens = text.match(/\S+\s*/g) || [text];
  let fullText = "";

  for (const token of tokens) {
    throwIfAborted(signal);
    fullText += token;
    yield {
      type: "delta",
      delta: token,
      text: fullText,
      provider: "mock"
    };
    await delay(20);
  }

  throwIfAborted(signal);
  yield {
    type: "done",
    text: fullText,
    provider: "mock"
  };
}

function writeNdjson(res, payload) {
  res.write(`${JSON.stringify(payload)}\n`);
}

async function fetchOllamaTags(signal) {
  const response = await fetch(`${ollamaBaseUrl}/api/tags`, { signal });

  if (!response.ok) {
    throw new Error(`Ollama tags request failed with ${response.status}`);
  }

  const payload = await response.json();
  return Array.isArray(payload.models) ? payload.models : [];
}

function hasOllamaModel(models) {
  return models.some((model) => model?.name === ollamaModel || model?.model === ollamaModel);
}

async function pullOllamaModel(signal) {
  ollamaStatus = "pulling_model";
  ollamaModelReady = false;
  log("info", "ollama_model_pull_started", { model: ollamaModel });

  const response = await fetch(`${ollamaBaseUrl}/api/pull`, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: ollamaModel,
      stream: false
    }),
    signal
  });

  if (!response.ok) {
    throw new Error(`Ollama pull request failed with ${response.status}`);
  }

  await response.json().catch(() => null);
  log("info", "ollama_model_pull_completed", { model: ollamaModel });
}

async function probeOllamaInference(signal) {
  ollamaStatus = "warming_up";
  ollamaModelReady = false;

  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: ollamaModel,
      messages: [{ role: "user", content: "Reply with OK." }],
      stream: false,
      options: {
        num_predict: 8
      },
      keep_alive: "5m"
    }),
    signal
  });

  if (!response.ok) {
    const payload = await response.text().catch(() => "");
    throw new Error(`Ollama warmup failed with ${response.status}${payload ? `: ${payload}` : ""}`);
  }

  await response.json();
  ollamaStatus = "ready";
  ollamaModelReady = true;
}

async function ensureOllamaModel() {
  if (!useOllama || ollamaModelReady) {
    return;
  }

  if (ollamaEnsurePromise) {
    return ollamaEnsurePromise;
  }

  ollamaEnsurePromise = (async () => {
    const models = await fetchOllamaTags(AbortSignal.timeout(15000));
    if (hasOllamaModel(models)) {
      await probeOllamaInference(AbortSignal.timeout(120000));
      return;
    }

    if (!ollamaAutoPull) {
      ollamaStatus = "model_missing";
      throw new Error(`Ollama model ${ollamaModel} is not available.`);
    }

    await pullOllamaModel(AbortSignal.timeout(15 * 60 * 1000));
    await probeOllamaInference(AbortSignal.timeout(120000));
  })().catch((error) => {
    ollamaStatus = "error";
    ollamaModelReady = false;
    throw error;
  }).finally(() => {
    ollamaEnsurePromise = null;
  });

  return ollamaEnsurePromise;
}

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "llm-service",
    provider: useOllama ? "ollama" : "mock",
    model: useOllama ? ollamaModel : null,
    autoPull: useOllama ? ollamaAutoPull : false,
    modelReady: useOllama ? ollamaModelReady : false,
    state: useOllama ? ollamaStatus : "mock"
  });
});

app.post("/chat", async (req, res) => {
  const { messages = [], stream = false } = req.body || {};
  const normalizedMessages = Array.isArray(messages) && messages.length > 0
    ? messages
    : [{ role: "system", content: defaultSystemPrompt }];

  try {
    if (stream) {
      res.setHeader("content-type", "application/x-ndjson");
      res.setHeader("cache-control", "no-cache");
      res.setHeader("connection", "keep-alive");

      const abortController = new AbortController();
      req.on("aborted", () => abortController.abort());
      let provider = useOllama ? "ollama" : "mock";

      try {
        const generator = useOllama
          ? streamOllamaChat(normalizedMessages, abortController.signal)
          : streamMockResponse(normalizedMessages, abortController.signal);

        for await (const event of generator) {
          provider = event.provider || provider;
          writeNdjson(res, event);
        }
      } catch (error) {
        if (error.name === "AbortError") {
          res.end();
          return;
        }

        if (useOllama) {
          log("error", "ollama_stream_failed_falling_back", { error: error.message });
          provider = "mock";
          for await (const event of streamMockResponse(normalizedMessages, abortController.signal)) {
            writeNdjson(res, event);
          }
        } else {
          throw error;
        }
      }

      log("info", "chat_completed", { provider, streamRequested: true });
      res.end();
      return;
    }

    let text;
    let provider = "mock";

    if (useOllama) {
      try {
        text = await chatWithOllama(normalizedMessages, AbortSignal.timeout(30000));
        provider = "ollama";
      } catch (error) {
        log("error", "ollama_failed_falling_back", { error: error.message });
        text = buildMockResponse(normalizedMessages);
      }
    } else {
      text = buildMockResponse(normalizedMessages);
    }

    log("info", "chat_completed", { provider, streamRequested: Boolean(stream) });
    res.json({ text, provider });
  } catch (error) {
    log("error", "chat_failed", { error: error.message });
    res.status(500).json({ error: error.message });
  }
});

const server = app.listen(port, () => {
  if (useOllama) {
    ensureOllamaModel().catch((error) => {
      log("error", "ollama_model_ensure_failed", { error: error.message, model: ollamaModel });
    });
  }

  log("info", "server_started", { port, provider: useOllama ? "ollama" : "mock" });
});

function shutdown(signal) {
  log("info", "shutdown_requested", { signal });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
