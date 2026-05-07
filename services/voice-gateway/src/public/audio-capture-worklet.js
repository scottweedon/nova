class PcmCaptureWorklet extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetSampleRate = Number(options.processorOptions?.targetSampleRate || sampleRate);
    this.pendingInput = [];
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }

    const channel = input[0];
    const downsampled = this.downsample(channel, sampleRate, this.targetSampleRate);
    const pcmBuffer = this.float32ToPcm16Buffer(downsampled);

    if (pcmBuffer.byteLength > 0) {
      this.port.postMessage(
        {
          type: "pcm16",
          buffer: pcmBuffer
        },
        [pcmBuffer]
      );
    }

    return true;
  }

  downsample(samples, inputRate, outputRate) {
    if (inputRate === outputRate) {
      return samples.slice();
    }

    const ratio = inputRate / outputRate;
    const outputLength = Math.max(1, Math.round(samples.length / ratio));
    const result = new Float32Array(outputLength);
    let outputIndex = 0;
    let inputOffset = 0;

    while (outputIndex < outputLength) {
      const nextInputOffset = Math.min(samples.length, Math.round((outputIndex + 1) * ratio));
      let accum = 0;
      let count = 0;

      for (let index = inputOffset; index < nextInputOffset; index += 1) {
        accum += samples[index];
        count += 1;
      }

      result[outputIndex] = count > 0 ? accum / count : 0;
      outputIndex += 1;
      inputOffset = nextInputOffset;
    }

    return result;
  }

  float32ToPcm16Buffer(samples) {
    const buffer = new ArrayBuffer(samples.length * 2);
    const view = new DataView(buffer);

    for (let index = 0; index < samples.length; index += 1) {
      const sample = Math.max(-1, Math.min(1, samples[index]));
      view.setInt16(index * 2, sample < 0 ? sample * 32768 : sample * 32767, true);
    }

    return buffer;
  }
}

registerProcessor("pcm-capture-worklet", PcmCaptureWorklet);
