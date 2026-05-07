function computeEnergy(buffer) {
  if (!buffer.length) {
    return 0;
  }

  let total = 0;

  for (let offset = 0; offset < buffer.length; offset += 2) {
    const sample = buffer.readInt16LE(offset);
    total += Math.abs(sample);
  }

  return Math.round(total / (buffer.length / 2));
}

function detectSpeech(buffer, threshold) {
  const energy = computeEnergy(buffer);
  const confidence = Math.max(0, Math.min(1, energy / Math.max(threshold * 2, 1)));

  return {
    speech: energy >= threshold,
    confidence: Number(confidence.toFixed(3)),
    energy
  };
}

module.exports = {
  computeEnergy,
  detectSpeech
};

