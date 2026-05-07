const test = require("node:test");
const assert = require("node:assert/strict");
const { computeEnergy, detectSpeech } = require("../src/vad");

test("computeEnergy returns zero for silence", () => {
  assert.equal(computeEnergy(Buffer.alloc(640)), 0);
});

test("detectSpeech returns true above threshold", () => {
  const buffer = Buffer.alloc(640);

  for (let offset = 0; offset < buffer.length; offset += 2) {
    buffer.writeInt16LE(1500, offset);
  }

  const result = detectSpeech(buffer, 500);
  assert.equal(result.speech, true);
  assert.ok(result.energy >= 500);
});

