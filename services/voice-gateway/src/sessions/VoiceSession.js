const { randomUUID } = require("crypto");
const { AudioQueue } = require("../audio/AudioQueue");
const { concatBuffers, frameByteLength, pcmDurationMs } = require("../audio/pcm");

const WS_OPEN = 1;

const SESSION_STATES = {
  IDLE: "idle",
  LISTENING: "listening",
  USER_SPEAKING: "user_speaking",
  USER_SILENCE_PENDING: "user_silence_pending",
  ASSISTANT_THINKING: "assistant_thinking",
  ASSISTANT_SPEAKING: "assistant_speaking"
};

class VoiceSession {
  constructor({ ws, clients, config, log }) {
    this.id = randomUUID();
    this.ws = ws;
    this.clients = clients;
    this.config = config;
    this.log = log;
    this.state = SESSION_STATES.IDLE;
    this.listening = false;
    this.utteranceFrames = [];
    this.preSpeechFrames = [];
    this.silenceStartedAt = 0;
    this.partialTranscript = "";
    this.partialSignature = "";
    this.lastNonEmptyPartialTranscript = null;
    this.sttStreamId = null;
    this.sttStreamFailed = false;
    this.utteranceIndex = 0;
    this.sttStreamSession = this.clients.stt.createStreamingSession(this.id);
    this.pendingSttBuffers = [];
    this.pendingSttBytes = 0;
    this.responseGeneration = 0;
    this.activeResponseAbortController = null;
    this.responseTask = null;
    this.audioFrameQueue = Promise.resolve();
    this.closed = false;
    this.speechRunFrames = 0;
    this.silenceRunFrames = 0;
    this.bargeInSpeechRunFrames = 0;
    this.assistantAudioStartedAt = 0;
    this.history = [
      {
        role: "system",
        content: this.config.systemPrompt
      }
    ];
    this.sttBatchBytes = Math.max(
      frameByteLength({
        sampleRate: this.config.sampleRate,
        channels: this.config.channels,
        frameMs: this.config.sttBatchMs
      }),
      frameByteLength({
        sampleRate: this.config.sampleRate,
        channels: this.config.channels,
        frameMs: this.config.frameMs
      })
    );
    this.audioQueue = new AudioQueue({
      frameBytes: frameByteLength({
        sampleRate: this.config.sampleRate,
        channels: this.config.channels,
        frameMs: this.config.frameMs
      }),
      frameMs: this.config.frameMs,
      sendChunk: (chunk) => {
        if (this.ws.readyState === WS_OPEN) {
          this.ws.send(chunk, { binary: true });
        }
      }
    });
    this.preSpeechFrameLimit = Math.max(
      0,
      Math.ceil((this.config.preSpeechMs || 0) / this.config.frameMs)
    );

    this.sendJson({ type: "state", state: this.state });
    this.log("info", "session_created", { sessionId: this.id });
  }

  sendJson(payload) {
    if (this.ws.readyState === WS_OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  setState(nextState) {
    if (this.state === nextState) {
      return;
    }

    const previousState = this.state;
    this.state = nextState;

    if (nextState === SESSION_STATES.ASSISTANT_SPEAKING) {
      this.assistantAudioStartedAt = Date.now();
      this.bargeInSpeechRunFrames = 0;
    } else if (nextState !== SESSION_STATES.ASSISTANT_THINKING) {
      this.assistantAudioStartedAt = 0;
      this.bargeInSpeechRunFrames = 0;
    }

    this.sendJson({ type: "state", state: this.state });
    this.log("info", "state_changed", {
      sessionId: this.id,
      previousState,
      state: this.state
    });
  }

  async handleMessage(data, isBinary) {
    if (this.closed) {
      return;
    }

    if (isBinary) {
      await this.enqueueAudioFrame(Buffer.from(data));
      return;
    }

    let payload;

    try {
      payload = JSON.parse(data.toString());
    } catch (_error) {
      this.sendError("Invalid JSON payload.");
      return;
    }

    switch (payload.type) {
      case "start":
        this.startListening();
        break;
      case "stop":
        this.stopListening();
        break;
      case "clear":
        this.clearConversation();
        break;
      default:
        this.sendError(`Unsupported message type: ${payload.type}`);
    }
  }

  startListening() {
    this.listening = true;
    this.resetUtterance();
    this.clearPreSpeechFrames();
    this.clearPartialTranscript();
    this.abortActiveSttStream("listening_restarted").catch((error) => {
      this.log("error", "stt_stream_abort_failed", {
        sessionId: this.id,
        reason: "listening_restarted",
        error: error.message
      });
    });
    this.setState(SESSION_STATES.LISTENING);
    this.log("info", "listening_started", { sessionId: this.id });
  }

  stopListening() {
    this.listening = false;
    this.cancelAssistantResponse("client_stop");
    this.resetUtterance();
    this.clearPreSpeechFrames();
    this.clearPartialTranscript();
    this.abortActiveSttStream("client_stop").catch((error) => {
      this.log("error", "stt_stream_abort_failed", {
        sessionId: this.id,
        reason: "client_stop",
        error: error.message
      });
    });
    this.setState(SESSION_STATES.IDLE);
    this.log("info", "listening_stopped", { sessionId: this.id });
  }

  clearConversation() {
    this.history = [{ role: "system", content: this.config.systemPrompt }];
    this.resetUtterance();
    this.clearPreSpeechFrames();
    this.clearPartialTranscript();
    this.abortActiveSttStream("client_clear").catch((error) => {
      this.log("error", "stt_stream_abort_failed", {
        sessionId: this.id,
        reason: "client_clear",
        error: error.message
      });
    });
    this.cancelAssistantResponse("client_clear");
    this.setState(this.listening ? SESSION_STATES.LISTENING : SESSION_STATES.IDLE);
    this.log("info", "conversation_cleared", { sessionId: this.id });
  }

  resetUtterance() {
    this.utteranceFrames = [];
    this.silenceStartedAt = 0;
    this.pendingSttBuffers = [];
    this.pendingSttBytes = 0;
    this.speechRunFrames = 0;
    this.silenceRunFrames = 0;
    this.bargeInSpeechRunFrames = 0;
    this.lastNonEmptyPartialTranscript = null;
  }

  clearPreSpeechFrames() {
    this.preSpeechFrames = [];
  }

  rememberPreSpeechFrame(frame) {
    if (this.preSpeechFrameLimit <= 0) {
      return;
    }

    this.preSpeechFrames.push(frame);

    while (this.preSpeechFrames.length > this.preSpeechFrameLimit) {
      this.preSpeechFrames.shift();
    }
  }

  async captureSpeechOnsetFrame(frame) {
    if (this.preSpeechFrames.length) {
      const preSpeechFrames = this.preSpeechFrames;
      this.preSpeechFrames = [];

      for (const preSpeechFrame of preSpeechFrames) {
        await this.captureUtteranceFrame(preSpeechFrame);
      }
    }

    await this.captureUtteranceFrame(frame);
  }

  async captureBufferedSpeech() {
    if (!this.preSpeechFrames.length) {
      return;
    }

    const preSpeechFrames = this.preSpeechFrames;
    this.preSpeechFrames = [];

    for (const frame of preSpeechFrames) {
      await this.captureUtteranceFrame(frame);
    }
  }

  cancelAssistantResponse(reason) {
    this.responseGeneration += 1;
    this.audioQueue.clear();

    if (this.activeResponseAbortController) {
      this.activeResponseAbortController.abort();
      this.activeResponseAbortController = null;
    }

    this.sendJson({ type: "clear_audio" });
    this.log("info", "assistant_response_cancelled", {
      sessionId: this.id,
      reason
    });
  }

  sendError(message) {
    this.sendJson({ type: "error", message });
    this.log("error", "session_error", { sessionId: this.id, error: message });
  }

  buildPartialSignature(transcript) {
    return JSON.stringify({
      text: transcript.text || "",
      confidence: transcript.confidence || 0,
      wordCount: transcript.wordCount || 0,
      durationMs: transcript.durationMs || 0
    });
  }

  clearPartialTranscript() {
    if (!this.partialTranscript && !this.partialSignature) {
      return;
    }

    this.partialTranscript = "";
    this.partialSignature = "";
    this.sendJson({
      type: "partial_transcript",
      text: "",
      confidence: 0,
      words: [],
      segments: [],
      language: null,
      languageProbability: 0,
      durationMs: 0,
      isFinal: false
    });
  }

  normalizeTranscript(transcript, isFinal) {
    return {
      text: (transcript?.text || "").trim(),
      confidence: Number(transcript?.confidence || 0),
      durationMs: Number(transcript?.durationMs || 0),
      language: transcript?.language || null,
      languageProbability: Number(transcript?.languageProbability || 0),
      words: Array.isArray(transcript?.words) ? transcript.words : [],
      segments: Array.isArray(transcript?.segments) ? transcript.segments : [],
      wordCount: Number(transcript?.wordCount || 0),
      segmentCount: Number(transcript?.segmentCount || 0),
      isFinal
    };
  }

  emitAssistantText(text, { final = false } = {}) {
    this.sendJson({
      type: "assistant_text",
      text,
      final
    });
  }

  emitPartialTranscript(transcript) {
    const normalized = this.normalizeTranscript(transcript, false);
    const signature = this.buildPartialSignature(normalized);

    if (signature === this.partialSignature) {
      return;
    }

    this.partialTranscript = normalized.text;
    this.partialSignature = signature;
    if (normalized.text) {
      this.lastNonEmptyPartialTranscript = normalized;
    }
    this.sendJson({
      type: "partial_transcript",
      ...normalized
    });
  }

  async ensureSttStream() {
    if (this.sttStreamId || this.sttStreamFailed) {
      return;
    }

    const streamId = `${this.id}-${++this.utteranceIndex}`;
    await this.sttStreamSession.startUtterance(streamId);
    this.sttStreamId = streamId;

    this.log("info", "stt_stream_started", {
      sessionId: this.id,
      streamId
    });
  }

  async flushPendingSttChunk() {
    if (!this.pendingSttBytes || this.sttStreamFailed) {
      return;
    }

    try {
      await this.ensureSttStream();
      if (!this.sttStreamId) {
        return;
      }

      const chunk = concatBuffers(this.pendingSttBuffers);
      this.pendingSttBuffers = [];
      this.pendingSttBytes = 0;

      const transcript = await this.sttStreamSession.appendChunk(this.sttStreamId, chunk);
      if (transcript) {
        this.emitPartialTranscript(transcript);
      }
    } catch (error) {
      this.sttStreamFailed = true;
      this.sendError(`Streaming STT error: ${error.message}`);
      await this.abortActiveSttStream("streaming_failure");
      this.sttStreamFailed = true;
    }
  }

  async appendToSttStream(frame) {
    if (this.sttStreamFailed) {
      return;
    }

    this.pendingSttBuffers.push(frame);
    this.pendingSttBytes += frame.length;

    if (this.pendingSttBytes >= this.sttBatchBytes) {
      await this.flushPendingSttChunk();
    }
  }

  async finalizeSttStream() {
    await this.flushPendingSttChunk();
    const fallbackPartial = this.lastNonEmptyPartialTranscript;

    const streamId = this.sttStreamId;
    this.sttStreamId = null;

    if (!streamId || this.sttStreamFailed) {
      this.sttStreamFailed = false;
      this.clearPartialTranscript();
      return null;
    }

    try {
      const result = await this.sttStreamSession.finalizeUtterance(streamId);
      if ((result?.text || "").trim()) {
        return this.normalizeTranscript(result, true);
      }

      if (fallbackPartial?.text) {
        return this.normalizeTranscript({
          ...fallbackPartial,
          isFinal: true
        }, true);
      }

      return this.normalizeTranscript(result, true);
    } finally {
      this.clearPartialTranscript();
      this.sttStreamFailed = false;
    }
  }

  async abortActiveSttStream(reason) {
    const streamId = this.sttStreamId;
    this.sttStreamId = null;
    this.pendingSttBuffers = [];
    this.pendingSttBytes = 0;
    this.sttStreamFailed = false;
    this.clearPartialTranscript();

    if (!streamId) {
      return;
    }

    await this.sttStreamSession.abortUtterance(streamId);
    this.log("info", "stt_stream_aborted", {
      sessionId: this.id,
      streamId,
      reason
    });
  }

  enqueueAudioFrame(frame) {
    this.audioFrameQueue = this.audioFrameQueue
      .then(() => this.handleAudioFrame(frame))
      .catch((error) => {
        this.sendError(`Audio frame processing error: ${error.message}`);
      });

    return this.audioFrameQueue;
  }

  async handleAudioFrame(frame) {
    if (!this.listening) {
      return;
    }

    try {
      const vad = await this.clients.vad.detect(frame);
      await this.applyVadResult(frame, vad);
    } catch (error) {
      this.sendError(`VAD error: ${error.message}`);
    }
  }

  async captureUtteranceFrame(frame) {
    this.utteranceFrames.push(frame);
    await this.appendToSttStream(frame);
  }

  canAcceptAssistantBargeIn(now) {
    if (this.state === SESSION_STATES.ASSISTANT_THINKING) {
      return this.speechRunFrames >= this.config.vadStartFrames;
    }

    if (this.state !== SESSION_STATES.ASSISTANT_SPEAKING) {
      return false;
    }

    const speakingForMs = this.assistantAudioStartedAt ? now - this.assistantAudioStartedAt : 0;
    if (speakingForMs < this.config.assistantBargeInIgnoreMs) {
      return false;
    }

    return this.bargeInSpeechRunFrames >= this.config.bargeInFrames;
  }

  updateSpeechCountersForActiveAssistant(speech) {
    if (speech) {
      this.speechRunFrames += 1;
      this.silenceRunFrames = 0;
      this.bargeInSpeechRunFrames += 1;
      return;
    }

    this.speechRunFrames = 0;
    this.silenceRunFrames += 1;
    this.bargeInSpeechRunFrames = 0;
  }

  updateSpeechCountersForIdle(speech) {
    if (speech) {
      this.speechRunFrames += 1;
      this.silenceRunFrames = 0;
      return;
    }

    this.speechRunFrames = 0;
    this.silenceRunFrames = 0;
  }

  async applyVadResult(frame, vad) {
    const now = Date.now();
    const speech = Boolean(vad.speech);

    if (this.state === SESSION_STATES.ASSISTANT_SPEAKING || this.state === SESSION_STATES.ASSISTANT_THINKING) {
      this.rememberPreSpeechFrame(frame);
      this.updateSpeechCountersForActiveAssistant(speech);

      if (!this.canAcceptAssistantBargeIn(now)) {
        return;
      }

      this.cancelAssistantResponse("barge_in");
      this.resetUtterance();
      this.setState(SESSION_STATES.USER_SPEAKING);
      await this.captureBufferedSpeech();
      return;
    }

    if (this.state === SESSION_STATES.LISTENING || this.state === SESSION_STATES.IDLE) {
      this.rememberPreSpeechFrame(frame);
      this.updateSpeechCountersForIdle(speech);

      if (!speech || this.speechRunFrames < this.config.vadStartFrames) {
        return;
      }

      this.setState(SESSION_STATES.USER_SPEAKING);
      this.silenceStartedAt = 0;
      await this.captureBufferedSpeech();
      return;
    }

    if (speech) {
      this.speechRunFrames += 1;
      this.silenceRunFrames = 0;

      if (this.state === SESSION_STATES.USER_SILENCE_PENDING) {
        this.setState(SESSION_STATES.USER_SPEAKING);
        this.silenceStartedAt = 0;
      }

      await this.captureUtteranceFrame(frame);
      return;
    }

    this.speechRunFrames = 0;

    if (this.state !== SESSION_STATES.USER_SPEAKING && this.state !== SESSION_STATES.USER_SILENCE_PENDING) {
      return;
    }

    await this.captureUtteranceFrame(frame);
    this.silenceRunFrames += 1;

    if (this.state === SESSION_STATES.USER_SPEAKING) {
      if (this.silenceRunFrames < this.config.vadEndFrames) {
        return;
      }

      this.silenceStartedAt = now;
      this.setState(SESSION_STATES.USER_SILENCE_PENDING);
      return;
    }

    if (this.state === SESSION_STATES.USER_SILENCE_PENDING && this.silenceStartedAt) {
      const silenceDuration = now - this.silenceStartedAt;
      if (silenceDuration >= this.config.silenceMs) {
        const utterance = concatBuffers(this.utteranceFrames);
        const sttResult = await this.finalizeSttStream();
        this.resetUtterance();
        this.beginUtteranceProcessing(utterance, sttResult);
      }
    }
  }

  beginUtteranceProcessing(utteranceBuffer, finalizedSttResult = null) {
    const generation = ++this.responseGeneration;
    const abortController = new AbortController();
    this.activeResponseAbortController = abortController;

    const task = this.processUtterance(utteranceBuffer, finalizedSttResult, {
      generation,
      signal: abortController.signal
    })
      .catch((error) => {
        if (error.name === "AbortError") {
          return;
        }

        this.sendError(`Pipeline error: ${error.message}`);
        if (generation === this.responseGeneration) {
          this.setState(SESSION_STATES.LISTENING);
        }
      })
      .finally(() => {
        if (this.responseTask === task) {
          this.responseTask = null;
        }

        if (this.activeResponseAbortController === abortController) {
          this.activeResponseAbortController = null;
        }
      });

    this.responseTask = task;
  }

  ensureResponseGeneration(generation) {
    if (generation !== this.responseGeneration) {
      const error = new Error("Response generation superseded.");
      error.name = "AbortError";
      throw error;
    }
  }

  collectReadyAssistantSegments(text, startIndex, { flush = false } = {}) {
    const segments = [];
    let segmentStart = startIndex;

    for (let cursor = startIndex; cursor < text.length; cursor += 1) {
      const character = text[cursor];
      const nextCharacter = text[cursor + 1] || "";
      const currentLength = cursor + 1 - segmentStart;
      const isSentenceBoundary = ".!?".includes(character) && (!nextCharacter || /\s/.test(nextCharacter));
      const isClauseBoundary = ",;:".includes(character) && currentLength >= this.config.assistantSegmentMinChars;
      const isLineBoundary = character === "\n";
      const isSoftBoundary = /\s/.test(character) && currentLength >= this.config.assistantSegmentSoftMaxChars;

      if (!isSentenceBoundary && !isClauseBoundary && !isLineBoundary && !isSoftBoundary) {
        continue;
      }

      const segment = text.slice(segmentStart, cursor + 1).trim();
      if (segment) {
        segments.push(segment);
      }

      segmentStart = cursor + 1;
      while (segmentStart < text.length && /\s/.test(text[segmentStart])) {
        segmentStart += 1;
      }
    }

    if (flush) {
      const remainder = text.slice(segmentStart).trim();
      if (remainder) {
        segments.push(remainder);
        segmentStart = text.length;
      }
    }

    return {
      segments,
      nextIndex: segmentStart
    };
  }

  async speakAssistantSegment(text, generation, signal) {
    await this.clients.tts.synthesizeStream(text, {
      signal,
      onChunk: async (chunk) => {
        this.ensureResponseGeneration(generation);
        const result = await this.audioQueue.stream(chunk, generation);

        if (result.interrupted) {
          const error = new Error("Assistant audio interrupted.");
          error.name = "AbortError";
          throw error;
        }

        if (this.state === SESSION_STATES.ASSISTANT_THINKING) {
          this.setState(SESSION_STATES.ASSISTANT_SPEAKING);
        }
      }
    });
  }

  async processUtterance(utteranceBuffer, finalizedSttResult = null, { generation, signal }) {
    if (!utteranceBuffer.length) {
      if (generation === this.responseGeneration) {
        this.setState(SESSION_STATES.LISTENING);
      }
      return;
    }

    const durationMs = pcmDurationMs(utteranceBuffer, {
      sampleRate: this.config.sampleRate,
      channels: this.config.channels
    });

    this.ensureResponseGeneration(generation);
    this.setState(SESSION_STATES.ASSISTANT_THINKING);
    this.log("info", "utterance_completed", {
      sessionId: this.id,
      durationMs,
      bytes: utteranceBuffer.length
    });

    let sttResult = finalizedSttResult || null;
    const streamedTranscript = (sttResult?.text || "").trim();

    if (!streamedTranscript) {
      if (finalizedSttResult) {
        this.log("info", "streaming_stt_empty_fallback_http", {
          sessionId: this.id,
          durationMs,
          bytes: utteranceBuffer.length
        });
      }

      sttResult = this.normalizeTranscript(
        await this.clients.stt.transcribe(utteranceBuffer),
        true
      );
    } else {
      sttResult = this.normalizeTranscript(sttResult, true);
    }

    this.ensureResponseGeneration(generation);

    const transcript = (sttResult.text || "").trim();
    this.log("info", "transcript_resolved", {
      sessionId: this.id,
      transcript,
      confidence: sttResult.confidence,
      language: sttResult.language
    });

    if (!transcript) {
      if (generation === this.responseGeneration) {
        this.setState(SESSION_STATES.LISTENING);
      }
      return;
    }

    this.history.push({ role: "user", content: transcript });
    this.sendJson({
      type: "final_transcript",
      ...sttResult
    });

    let assistantText = "";
    let spokenCursor = 0;
    let ttsPump = Promise.resolve();

    const queueAssistantSegments = (segments) => {
      if (!segments.length) {
        return;
      }

      ttsPump = ttsPump.then(async () => {
        for (const segment of segments) {
          this.ensureResponseGeneration(generation);
          await this.speakAssistantSegment(segment, generation, signal);
        }
      });
    };

    for await (const event of this.clients.llm.streamChat(this.history, { signal })) {
      this.ensureResponseGeneration(generation);

      if (event.type === "delta") {
        assistantText = event.text || `${assistantText}${event.delta || ""}`;
        this.emitAssistantText(assistantText, { final: false });

        const ready = this.collectReadyAssistantSegments(assistantText, spokenCursor);
        spokenCursor = ready.nextIndex;
        queueAssistantSegments(ready.segments);
        continue;
      }

      if (event.type === "done") {
        assistantText = event.text || assistantText;
      }
    }

    this.ensureResponseGeneration(generation);
    const flush = this.collectReadyAssistantSegments(assistantText, spokenCursor, { flush: true });
    queueAssistantSegments(flush.segments);
    await ttsPump;
    this.ensureResponseGeneration(generation);

    assistantText = assistantText.trim();
    this.history.push({ role: "assistant", content: assistantText });
    this.emitAssistantText(assistantText, { final: true });

    if (generation === this.responseGeneration) {
      this.setState(SESSION_STATES.LISTENING);
    }
  }

  close() {
    if (this.closed) {
      return;
    }

    this.closed = true;
    this.clearPartialTranscript();
    this.sttStreamSession.close();
    this.cancelAssistantResponse("socket_closed");
    this.audioQueue.close();
    this.log("info", "session_closed", { sessionId: this.id });
  }
}

module.exports = {
  VoiceSession,
  SESSION_STATES
};
