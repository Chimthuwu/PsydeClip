const RATE = 16000;

/**
 * Tap the live capture graph and stream 16 kHz mono Int16 to the speech
 * recognizer in main. Returns the disposer.
 */
export function attachSpeechTap(ctx: AudioContext, stream: MediaStream): () => void {
  const source = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 2, 1);
  const mute = ctx.createGain();
  mute.gain.value = 0;
  const step = ctx.sampleRate / RATE;
  // Fractional read position carried across blocks, so no audio is dropped.
  let pos = 0;
  proc.onaudioprocess = (e) => {
    const input = e.inputBuffer;
    const left = input.getChannelData(0);
    const right = input.numberOfChannels > 1 ? input.getChannelData(1) : left;
    const out: number[] = [];
    for (; pos < left.length; pos += step) {
      // Average the source samples each output sample covers (cheap anti-alias).
      const from = Math.floor(pos);
      const to = Math.min(left.length, Math.max(from + 1, Math.floor(pos + step)));
      let sum = 0;
      for (let i = from; i < to; i++) sum += left[i] + right[i];
      const v = Math.max(-1, Math.min(1, sum / (2 * (to - from))));
      out.push(v < 0 ? v * 0x8000 : v * 0x7fff);
    }
    pos -= left.length;
    window.api.pushSpeechAudio(Int16Array.from(out));
  };
  // A ScriptProcessor is only pulled when it reaches a destination.
  source.connect(proc);
  proc.connect(mute);
  mute.connect(ctx.destination);

  return () => {
    proc.onaudioprocess = null;
    source.disconnect();
    proc.disconnect();
    mute.disconnect();
  };
}
