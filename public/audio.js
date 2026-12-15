// Captura de microfone e reprodução de PCM16 mono 24 kHz.
export async function startMic(onChunk) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const ctx = new AudioContext({ sampleRate: 24000 });
  const worklet = `
    class Capture extends AudioWorkletProcessor {
      process(inputs) {
        const ch = inputs[0][0];
        if (ch) {
          const pcm = new Int16Array(ch.length);
          for (let i = 0; i < ch.length; i++) {
            const s = Math.max(-1, Math.min(1, ch[i]));
            pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
          }
          this.port.postMessage(pcm.buffer, [pcm.buffer]);
        }
        return true;
      }
    }
    registerProcessor("capture", Capture);`;
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([worklet], { type: "text/javascript" })));
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, "capture");
  node.port.onmessage = (e) => onChunk(e.data);
  source.connect(node);
  return { stop() { stream.getTracks().forEach((t) => t.stop()); ctx.close(); } };
}

export class PcmPlayer {
  constructor() { this.ctx = new AudioContext({ sampleRate: 24000 }); this.nextTime = 0; }
  async resume() { await this.ctx.resume(); }
  play(arrayBuffer) {
    const pcm = new Int16Array(arrayBuffer);
    if (!pcm.length) return;
    const buffer = this.ctx.createBuffer(1, pcm.length, 24000);
    const ch = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 0x8000;
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.ctx.destination);
    const start = Math.max(this.ctx.currentTime + 0.05, this.nextTime);
    src.start(start);
    this.nextTime = start + buffer.duration;
    // Se acumulou atraso demais (rede), descarta o passado.
    if (this.nextTime - this.ctx.currentTime > 3) this.nextTime = this.ctx.currentTime + 0.1;
  }
}
export const wsUrl = (path) => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`;
