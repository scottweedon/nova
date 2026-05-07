const { setTimeout: delay } = require("timers/promises");

class AudioQueue {
  constructor({ frameBytes, frameMs, sendChunk }) {
    this.frameBytes = frameBytes;
    this.frameMs = frameMs;
    this.sendChunk = sendChunk;
    this.generation = 0;
    this.closed = false;
  }

  clear() {
    this.generation += 1;
  }

  close() {
    this.closed = true;
    this.clear();
  }

  async stream(buffer, generation) {
    this.generation = generation;

    for (let offset = 0; offset < buffer.length; offset += this.frameBytes) {
      if (this.closed || generation !== this.generation) {
        return { interrupted: true };
      }

      const chunk = buffer.subarray(offset, offset + this.frameBytes);
      this.sendChunk(chunk);
      await delay(this.frameMs);
    }

    return { interrupted: false };
  }

  async streamIterable(iterable, generation) {
    this.generation = generation;

    for await (const chunk of iterable) {
      if (this.closed || generation !== this.generation) {
        return { interrupted: true };
      }

      const result = await this.stream(Buffer.from(chunk), generation);
      if (result.interrupted) {
        return result;
      }
    }

    return { interrupted: false };
  }
}

module.exports = { AudioQueue };
