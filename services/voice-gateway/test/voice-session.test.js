const test = require("node:test");
const assert = require("node:assert/strict");
const { VoiceSession, SESSION_STATES } = require("../src/sessions/VoiceSession");

function createSession(overrides = {}) {
  const sentMessages = [];
  const ws = {
    readyState: 1,
    send(payload) {
      sentMessages.push(payload);
    }
  };

  const sttStreamSession = {
    async startUtterance() {},
    async appendChunk() {
      return null;
    },
    async finalizeUtterance() {
      return null;
    },
    async abortUtterance() {
      return false;
    },
    close() {}
  };

  const clients = {
    vad: { detect: async () => ({ speech: false }) },
    stt: {
      createStreamingSession() {
        return sttStreamSession;
      },
      async transcribe() {
        return { text: "" };
      }
    },
    llm: {
      async chat() {
        return { text: "" };
      },
      async *streamChat() {
        yield { type: "done", text: "" };
      }
    },
    tts: {
      async synthesize() {
        return Buffer.alloc(0);
      },
      async synthesizeStream(_text, { onChunk } = {}) {
        if (onChunk) {
          await onChunk(Buffer.alloc(0));
        }
      }
    },
    ...overrides.clients
  };

  const session = new VoiceSession({
    ws,
    clients,
    config: {
      sampleRate: 16000,
      channels: 1,
      frameMs: 20,
      sttBatchMs: 1000,
      preSpeechMs: 60,
      vadStartFrames: 2,
      vadEndFrames: 2,
      bargeInFrames: 2,
      assistantBargeInIgnoreMs: 0,
      assistantSegmentMinChars: 12,
      assistantSegmentSoftMaxChars: 24,
      silenceMs: 750,
      systemPrompt: "test",
      ...overrides.config
    },
    log: () => {}
  });

  return { session, sentMessages, sttStreamSession };
}

test("prepends pre-speech frames when a new utterance starts", async () => {
  const { session } = createSession({
    config: {
      vadStartFrames: 1
    }
  });
  const silenceA = Buffer.from([1, 1]);
  const silenceB = Buffer.from([2, 2]);
  const speech = Buffer.from([3, 3]);

  session.startListening();
  await session.applyVadResult(silenceA, { speech: false });
  await session.applyVadResult(silenceB, { speech: false });
  await session.applyVadResult(speech, { speech: true });

  assert.equal(session.state, SESSION_STATES.USER_SPEAKING);
  assert.deepEqual(session.utteranceFrames, [silenceA, silenceB, speech]);
  assert.equal(session.preSpeechFrames.length, 0);
});

test("does not prepend pre-speech frames when resuming the same utterance", async () => {
  const { session } = createSession({
    config: {
      vadStartFrames: 1
    }
  });
  const speechA = Buffer.from([1, 1]);
  const silence = Buffer.from([0, 0]);
  const speechB = Buffer.from([2, 2]);

  session.startListening();
  await session.applyVadResult(speechA, { speech: true });
  await session.applyVadResult(silence, { speech: false });
  await session.applyVadResult(speechB, { speech: true });

  assert.equal(session.state, SESSION_STATES.USER_SPEAKING);
  assert.deepEqual(session.utteranceFrames, [speechA, silence, speechB]);
});

test("requires configured speech frames before starting a new utterance", async () => {
  const { session } = createSession();
  const speechA = Buffer.from([1, 1]);
  const speechB = Buffer.from([2, 2]);

  session.startListening();
  await session.applyVadResult(speechA, { speech: true });

  assert.equal(session.state, SESSION_STATES.LISTENING);
  assert.equal(session.utteranceFrames.length, 0);

  await session.applyVadResult(speechB, { speech: true });
  assert.equal(session.state, SESSION_STATES.USER_SPEAKING);
  assert.deepEqual(session.utteranceFrames, [speechA, speechB]);
});

test("beginUtteranceProcessing can be cancelled without blocking the frame loop", async () => {
  const { session } = createSession();
  let aborted = false;

  session.processUtterance = async (_utterance, _sttResult, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => {
      aborted = true;
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    }, { once: true });
  });

  session.beginUtteranceProcessing(Buffer.from([1, 2]), { text: "hello" });
  assert.ok(session.responseTask);

  session.cancelAssistantResponse("barge_in");
  await session.responseTask;

  assert.equal(aborted, true);
});

test("collectReadyAssistantSegments emits complete sentences and leaves the trailing fragment", () => {
  const { session } = createSession();
  const result = session.collectReadyAssistantSegments("First sentence. Second sentence incomplete", 0);

  assert.deepEqual(result.segments, ["First sentence."]);
  assert.equal(result.nextIndex, "First sentence. ".length);
});

test("collectReadyAssistantSegments can flush on clause and soft boundaries", () => {
  const { session } = createSession();
  const clauseResult = session.collectReadyAssistantSegments("This is a longer clause, and more follows", 0);
  const softResult = session.collectReadyAssistantSegments("This segment should flush once it gets long enough without punctuation", 0);

  assert.deepEqual(clauseResult.segments, ["This is a longer clause,"]);
  assert.ok(softResult.segments[0].length >= session.config.assistantSegmentSoftMaxChars);
});

test("uses the last non-empty streaming partial when STT finalization returns empty text", async () => {
  const { session, sttStreamSession } = createSession();
  const partial = {
    text: "good morning",
    confidence: 0.78,
    language: "en",
    words: [{ word: "good", start: 0, end: 0.4 }]
  };

  sttStreamSession.finalizeUtterance = async () => ({ text: "", confidence: 0 });
  session.sttStreamId = "stream-1";
  session.lastNonEmptyPartialTranscript = partial;

  const transcript = await session.finalizeSttStream();

  assert.equal(transcript.text, "good morning");
  assert.equal(transcript.confidence, partial.confidence);
  assert.equal(transcript.language, "en");
  assert.deepEqual(transcript.words, partial.words);
});
