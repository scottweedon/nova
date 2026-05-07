class LlmClient {
  constructor({ baseUrl, timeoutMs = 20000 }) {
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
  }

  async health() {
    const response = await fetch(`${this.baseUrl}/health`, {
      signal: AbortSignal.timeout(Math.min(this.timeoutMs, 5000))
    });

    if (!response.ok) {
      throw new Error(`LLM health request failed with ${response.status}`);
    }

    return response.json();
  }

  async chat(messages, { signal } = {}) {
    const composedSignal = this.composeSignal(signal);

    const response = await fetch(`${this.baseUrl}/chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify({
        messages,
        stream: false
      }),
      signal: composedSignal
    });

    if (!response.ok) {
      throw new Error(`LLM request failed with ${response.status}`);
    }

    return response.json();
  }

  composeSignal(signal) {
    return signal
      ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)])
      : AbortSignal.timeout(this.timeoutMs);
  }

  async *streamChat(messages, { signal } = {}) {
    const response = await fetch(`${this.baseUrl}/chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify({
        messages,
        stream: true
      }),
      signal: this.composeSignal(signal)
    });

    if (!response.ok) {
      throw new Error(`LLM streaming request failed with ${response.status}`);
    }

    if (!response.body) {
      const payload = await response.json();
      yield {
        type: "done",
        text: payload.text || "",
        provider: payload.provider || "unknown"
      };
      return;
    }

    const decoder = new TextDecoder();
    let pending = "";

    for await (const chunk of response.body) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }

        yield JSON.parse(trimmed);
      }
    }

    const trailing = pending.trim();
    if (trailing) {
      yield JSON.parse(trailing);
    }
  }
}

module.exports = { LlmClient };
