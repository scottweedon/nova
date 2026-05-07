const test = require("node:test");
const assert = require("node:assert/strict");
const { concatBuffers, frameByteLength, pcmDurationMs } = require("../src/audio/pcm");

test("frameByteLength returns 20ms mono pcm frame size", () => {
  assert.equal(frameByteLength({ sampleRate: 16000, channels: 1, frameMs: 20 }), 640);
});

test("concatBuffers joins buffers in order", () => {
  const buffer = concatBuffers([Buffer.from([1, 2]), Buffer.from([3, 4])]);
  assert.deepEqual([...buffer], [1, 2, 3, 4]);
});

test("pcmDurationMs calculates buffer duration", () => {
  const oneSecond = Buffer.alloc(16000 * 2);
  assert.equal(pcmDurationMs(oneSecond, { sampleRate: 16000, channels: 1 }), 1000);
});

