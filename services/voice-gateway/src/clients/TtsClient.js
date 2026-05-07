class TtsClient {
  constructor({ baseUrl, timeoutMs = 15000, sampleRate = 16000, channels = 1 }) {
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
    this.sampleRate = sampleRate;
    this.channels = channels;
  }

  async synthesize(text) {
    const response = await this.requestSynthesis(text);
    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  composeSignal(signal) {
    return signal
      ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)])
      : AbortSignal.timeout(this.timeoutMs);
  }

  async requestSynthesis(text, { signal, stream = false } = {}) {
    const response = await fetch(`${this.baseUrl}/synthesize`, {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify({
        text,
        stream,
        format: {
          encoding: "pcm16le",
          sampleRate: this.sampleRate,
          channels: this.channels
        }
      }),
      signal: this.composeSignal(signal)
    });

    if (!response.ok) {
      throw new Error(`TTS request failed with ${response.status}`);
    }

    return response;
  }

  async synthesizeStream(text, { signal, onChunk } = {}) {
    const response = await this.requestSynthesis(text, { signal, stream: true });

    if (!response.body) {
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length && onChunk) {
        await onChunk(buffer);
      }
      return;
    }

    for await (const chunk of response.body) {
      const buffer = Buffer.from(chunk);
      if (!buffer.length) {
        continue;
      }

      if (onChunk) {
        await onChunk(buffer);
      }
    }
  }
}

module.exports = { TtsClient };
