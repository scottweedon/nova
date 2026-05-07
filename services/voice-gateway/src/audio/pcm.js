function concatBuffers(buffers) {
  const total = buffers.reduce((sum, buffer) => sum + buffer.length, 0);
  return Buffer.concat(buffers, total);
}

function frameByteLength({ sampleRate, channels, frameMs }) {
  return Math.round(sampleRate * channels * 2 * (frameMs / 1000));
}

function pcmDurationMs(buffer, { sampleRate, channels }) {
  const bytesPerSecond = sampleRate * channels * 2;
  return Math.round((buffer.length / bytesPerSecond) * 1000);
}

module.exports = {
  concatBuffers,
  frameByteLength,
  pcmDurationMs
};

