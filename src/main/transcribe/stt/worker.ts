/**
 * Speech recognition worker (sherpa-onnx, WASM). Started twice by live.ts:
 *
 *  - role 'stream': a small streaming zipformer gives rough text as people
 *    speak and decides where each phrase ends;
 *  - role 'final': Whisper base.en re-decodes each finished phrase for accurate,
 *    punctuated text.
 *
 * Both run off the main thread: loading a model and decoding are synchronous
 * and would otherwise freeze every window.
 */
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';

export const RATE = 16000;
export const STREAM_MODEL = 'sherpa-onnx-streaming-zipformer-en-2023-06-26';
export const FINAL_MODEL = 'sherpa-onnx-whisper-base.en';
/** Whisper's window is 30 s; the endpoint rule below forces a cut at 20 s. */
const MAX_PHRASE = 28 * RATE;
/** Audio kept while nothing has been recognised, so a phrase keeps its onset. */
const LEAD_IN = 3 * RATE;

export type StreamMessage =
  | { type: 'ready' }
  | { type: 'reset' }
  | { type: 'partial'; text: string }
  | { type: 'phrase'; samples: Float32Array; rough: string; startMs: number; endMs: number };

export type FinalMessage = { type: 'ready' } | { type: 'final'; id: number; text: string };

const { role, modelsDir } = workerData as { role: 'stream' | 'final'; modelsDir: string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sherpa = require('sherpa-onnx');
const port = parentPort!;

if (role === 'stream') runStream();
else runFinal();

function runStream(): void {
  const file = (f: string) => path.join(modelsDir, STREAM_MODEL, f);
  const recognizer = sherpa.createOnlineRecognizer({
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: file('encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx'),
        decoder: file('decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx'),
        joiner: file('joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx'),
      },
      tokens: file('tokens.txt'),
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
    },
    decodingMethod: 'greedy_search',
    enableEndpoint: 1,
    rule1MinTrailingSilence: 2.4,
    rule2MinTrailingSilence: 1.2,
    rule3MinUtteranceLength: 20,
  });
  let stream = recognizer.createStream();
  let chunks: Float32Array[] = [];
  let held = 0;
  let total = 0;
  let lastPartial = '';

  port.on('message', (samples: Float32Array | null) => {
    // null: the buffer was cleared, so forget the half-heard phrase too.
    if (!samples) {
      chunks = [];
      held = 0;
      total = 0;
      lastPartial = '';
      stream.free();
      stream = recognizer.createStream();
      port.postMessage({ type: 'reset' } satisfies StreamMessage);
      return;
    }
    stream.acceptWaveform(RATE, samples);
    chunks.push(samples);
    held += samples.length;
    total += samples.length;
    while (recognizer.isReady(stream)) recognizer.decode(stream);
    const text: string = (recognizer.getResult(stream).text ?? '').trim();

    const limit = text ? MAX_PHRASE : LEAD_IN;
    while (held > limit && chunks.length > 1) held -= chunks.shift()!.length;

    if (recognizer.isEndpoint(stream)) {
      // Silence also ends in an endpoint. Whisper invents words for silence,
      // so only phrases the streaming model heard something in go on.
      if (text) {
        const phrase = new Float32Array(held);
        let at = 0;
        for (const c of chunks) {
          phrase.set(c, at);
          at += c.length;
        }
        const msg: StreamMessage = {
          type: 'phrase',
          samples: phrase,
          rough: text.toLowerCase(),
          startMs: Math.round(((total - held) / RATE) * 1000),
          endMs: Math.round((total / RATE) * 1000),
        };
        port.postMessage(msg, [phrase.buffer as ArrayBuffer]);
      }
      chunks = [];
      held = 0;
      lastPartial = '';
      recognizer.reset(stream);
    } else if (text && text !== lastPartial) {
      lastPartial = text;
      port.postMessage({ type: 'partial', text: text.toLowerCase() } satisfies StreamMessage);
    }
  });
  port.postMessage({ type: 'ready' } satisfies StreamMessage);
}

function runFinal(): void {
  const file = (f: string) => path.join(modelsDir, FINAL_MODEL, f);
  const recognizer = sherpa.createOfflineRecognizer({
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: {
      whisper: {
        encoder: file('base.en-encoder.int8.onnx'),
        decoder: file('base.en-decoder.int8.onnx'),
        language: 'en',
        task: 'transcribe',
        tailPaddings: -1,
      },
      tokens: file('base.en-tokens.txt'),
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
    },
  });

  port.on('message', ({ id, samples }: { id: number; samples: Float32Array }) => {
    let text = '';
    try {
      const stream = recognizer.createStream();
      stream.acceptWaveform(RATE, samples);
      recognizer.decode(stream);
      text = (recognizer.getResult(stream).text ?? '').trim();
      stream.free();
    } catch (err) {
      console.error('[speech] whisper decode failed:', err);
    }
    port.postMessage({ type: 'final', id, text } satisfies FinalMessage);
  });
  port.postMessage({ type: 'ready' } satisfies FinalMessage);
}
