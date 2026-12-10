// What the microphone hears, handed to the page in batches (src/lib/voice.ts):
// mono samples as they come, about a twelfth of a second at a time.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.held = new Float32Array(4096);
    this.n = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    let at = 0;
    while (at < channel.length) {
      const take = Math.min(channel.length - at, this.held.length - this.n);
      this.held.set(channel.subarray(at, at + take), this.n);
      this.n += take;
      at += take;
      if (this.n === this.held.length) {
        const out = this.held;
        this.port.postMessage(out, [out.buffer]);
        this.held = new Float32Array(4096);
        this.n = 0;
      }
    }
    return true;
  }
}

registerProcessor("voice-capture", VoiceCapture);
