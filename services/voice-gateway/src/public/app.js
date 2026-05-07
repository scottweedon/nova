const state = {
  socket: null,
  captureContext: null,
  playbackContext: null,
  silentGainNode: null,
  mediaStream: null,
  processorNode: null,
  workletNode: null,
  sourceNode: null,
  isCapturing: false,
  pendingPcmBytes: new Uint8Array(0),
  targetSampleRate: 16000,
  frameSamples: 320,
  playbackSources: new Set(),
  nextPlaybackTime: 0,
  captureMode: "uninitialized"
};
const CAPTURE_BUFFER_SIZE = 1024;
const WORKLET_MODULE_PATH = "/audio-capture-worklet.js";

const connectionStatusEl = document.getElementById("connectionStatus");
const sessionStateEl = document.getElementById("sessionState");
const historyListEl = document.getElementById("historyList");
const assistantTextEl = document.getElementById("assistantText");
const eventLogEl = document.getElementById("eventLog");
const errorLogEl = document.getElementById("errorLog");
const partialTranscriptEl = document.getElementById("partialTranscript");
const partialTranscriptMetaEl = document.getElementById("partialTranscriptMeta");
const llmStatusEl = document.getElementById("llmStatus");
const llmBadgeEl = document.getElementById("llmBadge");
const llmMetaEl = document.getElementById("llmMeta");
const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const clearBtn = document.getElementById("clearBtn");
const AudioContextClass = window.AudioContext || window.webkitAudioContext;
let currentAssistantHistoryItem = null;
let llmStatusPollHandle = null;
let lastLlmStatusSignature = "";

function logEvent(message, target = eventLogEl) {
  const item = document.createElement("div");
  item.className = "event-item";
  item.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
  target.prepend(item);
}

function pushHistory(role, text) {
  const item = document.createElement("div");
  item.className = `history-item ${role}`;
  item.innerHTML = `<span class="role">${role}</span><div>${text}</div>`;
  historyListEl.prepend(item);
  return item;
}

function formatTranscriptMeta(payload) {
  if (!payload || !payload.text) {
    return "No active STT stream.";
  }

  const parts = [];
  if (payload.language) {
    const languagePart = payload.languageProbability
      ? `${payload.language} ${Math.round(payload.languageProbability * 100)}%`
      : payload.language;
    parts.push(languagePart);
  }

  if (typeof payload.confidence === "number") {
    parts.push(`confidence ${Math.round(payload.confidence * 100)}%`);
  }

  if (typeof payload.wordCount === "number") {
    parts.push(`${payload.wordCount} words`);
  }

  if (typeof payload.durationMs === "number") {
    parts.push(`${(payload.durationMs / 1000).toFixed(1)}s`);
  }

  return parts.join(" • ");
}

function clearPlayback() {
  for (const source of state.playbackSources) {
    try {
      source.stop();
    } catch (error) {
      console.debug(error);
    }
  }

  state.playbackSources.clear();

  if (state.playbackContext) {
    state.nextPlaybackTime = state.playbackContext.currentTime;
  } else {
    state.nextPlaybackTime = 0;
  }
}

function setConnectionStatus(text) {
  connectionStatusEl.textContent = text;
}

function setSessionState(text) {
  sessionStateEl.textContent = text;
}

function setPartialTranscript(text) {
  partialTranscriptEl.textContent = text || "Waiting for speech.";
}

function setPartialTranscriptMeta(text) {
  partialTranscriptMetaEl.textContent = text;
}

function setLlmStatus(title, badge, meta, tone = "") {
  llmStatusEl.textContent = title;
  llmBadgeEl.textContent = badge;
  llmMetaEl.textContent = meta;
  llmBadgeEl.className = `llm-badge${tone ? ` ${tone}` : ""}`;
}

function describeLlmStatus(payload) {
  const llm = payload?.llm;

  if (!llm || payload?.status === "error" || llm.status === "error") {
    return {
      title: "Unavailable",
      badge: "Error",
      meta: llm?.message || "The gateway could not reach llm-service.",
      tone: "error"
    };
  }

  if (llm.provider === "mock") {
    return {
      title: "Mock responder",
      badge: "Mock",
      meta: "Ollama is disabled. The assistant is using the fallback mock response path.",
      tone: "loading"
    };
  }

  if (llm.modelReady) {
    return {
      title: "Ready",
      badge: "Ollama",
      meta: `${llm.model || "unknown model"} is loaded and serving responses.`,
      tone: "ready"
    };
  }

  const stateLabelMap = {
    checking_model: "Checking model availability.",
    pulling_model: `Downloading ${llm.model || "the configured model"} into Ollama.`,
    model_missing: `${llm.model || "Configured model"} is not present and auto-pull is disabled.`,
    error: "Ollama failed its last readiness check."
  };

  return {
    title: "Loading",
    badge: "Ollama",
    meta: stateLabelMap[llm.state] || `Preparing ${llm.model || "the configured model"}.`,
    tone: llm.state === "error" ? "error" : "loading"
  };
}

async function refreshLlmStatus({ silent = false } = {}) {
  try {
    const response = await fetch("/api/status", {
      cache: "no-store"
    });
    const payload = await response.json();
    const status = describeLlmStatus(payload);
    setLlmStatus(status.title, status.badge, status.meta, status.tone);

    const signature = JSON.stringify({
      status: payload.status,
      provider: payload.llm?.provider || null,
      model: payload.llm?.model || null,
      modelReady: Boolean(payload.llm?.modelReady),
      state: payload.llm?.state || null
    });

    if (!silent && signature !== lastLlmStatusSignature) {
      logEvent(`LLM status: ${status.title}. ${status.meta}`);
    }

    lastLlmStatusSignature = signature;
  } catch (error) {
    setLlmStatus("Unavailable", "Error", error.message, "error");
    if (!silent && error.message !== lastLlmStatusSignature) {
      logEvent(`LLM status probe failed: ${error.message}`, errorLogEl);
    }
    lastLlmStatusSignature = error.message;
  }
}

function startLlmStatusPolling() {
  if (llmStatusPollHandle) {
    window.clearInterval(llmStatusPollHandle);
  }

  refreshLlmStatus({ silent: true });
  llmStatusPollHandle = window.setInterval(() => {
    refreshLlmStatus({ silent: true });
  }, 4000);
}

function ensurePlaybackContext() {
  if (!state.playbackContext) {
    state.playbackContext = new AudioContextClass({ sampleRate: state.targetSampleRate });
  }

  return state.playbackContext;
}

function int16ToFloat32(int16Array) {
  const float32 = new Float32Array(int16Array.length);

  for (let i = 0; i < int16Array.length; i += 1) {
    float32[i] = Math.max(-1, Math.min(1, int16Array[i] / 32768));
  }

  return float32;
}

function playPcmChunk(arrayBuffer) {
  const context = ensurePlaybackContext();
  const samples = new Int16Array(arrayBuffer);
  const float32 = int16ToFloat32(samples);
  const audioBuffer = context.createBuffer(1, float32.length, state.targetSampleRate);
  audioBuffer.copyToChannel(float32, 0);

  const source = context.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(context.destination);

  const startTime = Math.max(context.currentTime, state.nextPlaybackTime);
  source.start(startTime);
  state.nextPlaybackTime = startTime + audioBuffer.duration;
  state.playbackSources.add(source);
  source.onended = () => state.playbackSources.delete(source);
}

function concatUint8(a, b) {
  const output = new Uint8Array(a.length + b.length);
  output.set(a, 0);
  output.set(b, a.length);
  return output;
}

function downsampleFloat32(samples, inputRate, outputRate) {
  if (inputRate === outputRate) {
    return samples;
  }

  const ratio = inputRate / outputRate;
  const newLength = Math.round(samples.length / ratio);
  const result = new Float32Array(newLength);
  let offsetResult = 0;
  let offsetBuffer = 0;

  while (offsetResult < result.length) {
    const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
    let accum = 0;
    let count = 0;

    for (let i = offsetBuffer; i < nextOffsetBuffer && i < samples.length; i += 1) {
      accum += samples[i];
      count += 1;
    }

    result[offsetResult] = count > 0 ? accum / count : 0;
    offsetResult += 1;
    offsetBuffer = nextOffsetBuffer;
  }

  return result;
}

function float32ToPcm16Bytes(float32Array) {
  const buffer = new ArrayBuffer(float32Array.length * 2);
  const view = new DataView(buffer);

  for (let i = 0; i < float32Array.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, float32Array[i]));
    view.setInt16(i * 2, sample < 0 ? sample * 32768 : sample * 32767, true);
  }

  return new Uint8Array(buffer);
}

function flushFrames(bytes) {
  state.pendingPcmBytes = concatUint8(state.pendingPcmBytes, bytes);
  const frameBytes = state.frameSamples * 2;

  while (state.pendingPcmBytes.length >= frameBytes) {
    const frame = state.pendingPcmBytes.slice(0, frameBytes);
    state.pendingPcmBytes = state.pendingPcmBytes.slice(frameBytes);

    if (state.socket?.readyState === WebSocket.OPEN && state.isCapturing) {
      state.socket.send(frame.buffer);
    }
  }
}

function handlePcmBytes(bufferLike) {
  const bytes = bufferLike instanceof Uint8Array ? bufferLike : new Uint8Array(bufferLike);
  flushFrames(bytes);
}

async function initializeAudioWorkletCapture(context, sourceNode, silentGainNode) {
  await context.audioWorklet.addModule(WORKLET_MODULE_PATH);

  const workletNode = new AudioWorkletNode(context, "pcm-capture-worklet", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    processorOptions: {
      targetSampleRate: state.targetSampleRate
    }
  });

  workletNode.port.onmessage = (event) => {
    if (!state.isCapturing || event.data?.type !== "pcm16") {
      return;
    }

    handlePcmBytes(event.data.buffer);
  };

  sourceNode.connect(workletNode);
  workletNode.connect(silentGainNode);
  silentGainNode.connect(context.destination);

  state.workletNode = workletNode;
  state.captureMode = "audio-worklet";
}

function initializeScriptProcessorCapture(context, sourceNode, silentGainNode) {
  const processorNode = context.createScriptProcessor(CAPTURE_BUFFER_SIZE, 1, 1);

  processorNode.onaudioprocess = (event) => {
    if (!state.isCapturing) {
      return;
    }

    const input = event.inputBuffer.getChannelData(0);
    const downsampled = downsampleFloat32(input, context.sampleRate, state.targetSampleRate);
    const pcmBytes = float32ToPcm16Bytes(downsampled);
    handlePcmBytes(pcmBytes);
  };

  sourceNode.connect(processorNode);
  processorNode.connect(silentGainNode);
  silentGainNode.connect(context.destination);

  state.processorNode = processorNode;
  state.captureMode = "script-processor";
}

async function startCapture() {
  if (state.isCapturing) {
    return;
  }

  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) {
    throw new Error("WebSocket is not connected.");
  }

  state.mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      autoGainControl: true,
      echoCancellation: true,
      noiseSuppression: true
    }
  });

  state.captureContext = new AudioContextClass();
  await state.captureContext.resume();

  const sourceNode = state.captureContext.createMediaStreamSource(state.mediaStream);
  const silentGainNode = state.captureContext.createGain();
  silentGainNode.gain.value = 0;

  if (state.captureContext.audioWorklet && typeof AudioWorkletNode !== "undefined") {
    try {
      await initializeAudioWorkletCapture(state.captureContext, sourceNode, silentGainNode);
    } catch (error) {
      console.warn("AudioWorklet unavailable, falling back to ScriptProcessorNode.", error);
      initializeScriptProcessorCapture(state.captureContext, sourceNode, silentGainNode);
    }
  } else {
    initializeScriptProcessorCapture(state.captureContext, sourceNode, silentGainNode);
  }

  state.sourceNode = sourceNode;
  state.silentGainNode = silentGainNode;
  state.pendingPcmBytes = new Uint8Array(0);
  state.isCapturing = true;
  state.socket.send(JSON.stringify({ type: "start" }));
  logEvent(`Microphone streaming started (${state.captureMode}).`);
}

function stopCapture(sendStop = true) {
  state.isCapturing = false;
  state.pendingPcmBytes = new Uint8Array(0);
  setPartialTranscript("");

  if (state.processorNode) {
    state.processorNode.disconnect();
    state.processorNode.onaudioprocess = null;
    state.processorNode = null;
  }

  if (state.workletNode) {
    state.workletNode.port.onmessage = null;
    state.workletNode.disconnect();
    state.workletNode = null;
  }

  if (state.sourceNode) {
    state.sourceNode.disconnect();
    state.sourceNode = null;
  }

  if (state.silentGainNode) {
    state.silentGainNode.disconnect();
    state.silentGainNode = null;
  }

  if (state.mediaStream) {
    for (const track of state.mediaStream.getTracks()) {
      track.stop();
    }
    state.mediaStream = null;
  }

  if (state.captureContext) {
    state.captureContext.close();
    state.captureContext = null;
  }

  state.captureMode = "uninitialized";

  if (sendStop && state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify({ type: "stop" }));
  }

  logEvent("Microphone streaming stopped.");
}

function handleServerEvent(payload) {
  switch (payload.type) {
    case "state":
      setSessionState(payload.state);
      logEvent(`State changed to ${payload.state}.`);
      break;
    case "partial_transcript":
      setPartialTranscript(payload.text);
      setPartialTranscriptMeta(formatTranscriptMeta(payload));
      break;
    case "final_transcript":
      setPartialTranscript("");
      setPartialTranscriptMeta("No active STT stream.");
      pushHistory("user", payload.text);
      logEvent(`Final transcript received: ${payload.text} (${formatTranscriptMeta(payload)})`);
      break;
    case "assistant_text":
      assistantTextEl.textContent = payload.text;
      if (!currentAssistantHistoryItem) {
        currentAssistantHistoryItem = pushHistory("assistant", payload.text);
      } else {
        currentAssistantHistoryItem.querySelector("div").textContent = payload.text;
      }

      if (payload.final !== false) {
        currentAssistantHistoryItem = null;
        logEvent("Assistant response text received.");
      }
      break;
    case "clear_audio":
      clearPlayback();
      logEvent("Playback queue cleared by server.");
      break;
    case "error":
      logEvent(payload.message, errorLogEl);
      break;
    default:
      logEvent(`Unhandled event: ${payload.type}`);
  }
}

function connectSocket() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${protocol}//${window.location.host}/ws`);
  socket.binaryType = "arraybuffer";
  state.socket = socket;

  socket.addEventListener("open", () => {
    setConnectionStatus("Connected");
    logEvent("WebSocket connected.");
  });

  socket.addEventListener("close", () => {
    setConnectionStatus("Disconnected");
    stopCapture(false);
    clearPlayback();
    setPartialTranscript("");
    logEvent("WebSocket disconnected.", errorLogEl);

    window.setTimeout(() => {
      if (!state.socket || state.socket.readyState === WebSocket.CLOSED) {
        connectSocket();
      }
    }, 1500);
  });

  socket.addEventListener("error", () => {
    setConnectionStatus("Error");
    logEvent("WebSocket error.", errorLogEl);
  });

  socket.addEventListener("message", async (event) => {
    if (typeof event.data === "string") {
      const payload = JSON.parse(event.data);
      handleServerEvent(payload);
      return;
    }

    const context = ensurePlaybackContext();
    await context.resume();
    playPcmChunk(event.data);
  });
}

startBtn.addEventListener("click", async () => {
  try {
    await startCapture();
  } catch (error) {
    logEvent(error.message, errorLogEl);
  }
});

stopBtn.addEventListener("click", () => {
  stopCapture(true);
});

clearBtn.addEventListener("click", () => {
  historyListEl.innerHTML = "";
  currentAssistantHistoryItem = null;
  assistantTextEl.textContent = "Waiting for audio.";
  eventLogEl.innerHTML = "";
  errorLogEl.innerHTML = "";
  setPartialTranscript("");
  setPartialTranscriptMeta("No active STT stream.");
  clearPlayback();

  if (state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify({ type: "clear" }));
  }
});

connectSocket();
setPartialTranscriptMeta("No active STT stream.");
setLlmStatus("Checking", "...", "Waiting for gateway status.", "loading");
startLlmStatusPolling();
