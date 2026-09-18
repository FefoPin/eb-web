/* Capture only: no audio is played back. Weighted resampling preserves the
 * input clock across 128-frame render quanta, including at 44.1 kHz. */
class MeetingPcmEncoder {
  constructor(inputRate, emit, chunkSize = 1024) {
    if (!Number.isFinite(inputRate) || inputRate < 16000) throw new Error("Unsupported audio sample rate");
    this.ratio = inputRate / 16000;
    this.emit = emit;
    this.chunk = new Int16Array(chunkSize);
    this.index = 0;
    this.weight = 0;
    this.sum = 0;
  }
  push(channels) {
    if (!channels.length) return;
    for (let i = 0; i < channels[0].length; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i] || 0;
      sample /= channels.length;
      let remaining = 1;
      while (remaining > 1e-9) {
        const take = Math.min(remaining, this.ratio - this.weight);
        this.sum += sample * take;
        this.weight += take;
        remaining -= take;
        if (this.weight >= this.ratio - 1e-9) {
          const value = Math.max(-1, Math.min(1, this.sum / this.ratio));
          this.chunk[this.index++] = Math.round(value * (value < 0 ? 32768 : 32767));
          this.weight = this.sum = 0;
          if (this.index === this.chunk.length) {
            // Explicit little endian: this is the provider's wire format.
            const bytes = new ArrayBuffer(this.chunk.length * 2);
            const view = new DataView(bytes);
            this.chunk.forEach((value, index) => view.setInt16(index * 2, value, true));
            this.emit(bytes);
            this.index = 0;
          }
        }
      }
    }
  }
}

if (typeof registerProcessor === "function") {
  class MeetingAudioProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.encoder = new MeetingPcmEncoder(sampleRate, bytes => this.port.postMessage(bytes, [bytes]));
    }
    process(inputs) { this.encoder.push(inputs[0] || []); return true; }
  }
  registerProcessor("eb-meeting-pcm", MeetingAudioProcessor);
}
if (typeof module !== "undefined") module.exports = { MeetingPcmEncoder };
