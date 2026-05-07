class VadClient {
  constructor({ baseUrl, timeoutMs = 3000 }) {
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
  }

  async detect(buffer) {
    const response = await fetch(`${this.baseUrl}/detect`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream"
      },
      body: buffer,
      signal: AbortSignal.timeout(this.timeoutMs)
    });

    if (!response.ok) {
      throw new Error(`VAD request failed with ${response.status}`);
    }

    return response.json();
  }
}

module.exports = { VadClient };

