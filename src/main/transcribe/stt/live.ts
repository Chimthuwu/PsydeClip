/**
 * Speech-to-text owner (main process). Holds the transcript, so the main window
 * and the pop-out always show the same words, and manages the two recognition
 * workers. Live recognition is local and offline.
 */
import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow } from 'electron';
import { Worker } from 'node:worker_threads';
import { IpcChannel, SpeechSegment, SpeechState } from '../../../shared/types';
import { transcribeWithGroq } from './groq';
import type { FinalMessage, StreamMessage } from './worker';

const MAX_SEGMENTS = 500;

type Segment = SpeechSegment & { id: number };

class Speech {
  private stream: Worker | null = null;
  private final: Worker | null = null;
  private finalReady = false;
  private status: SpeechState['status'] = 'off';
  private error: string | undefined;
  private live: Segment[] = [];
  private fromFile: SpeechSegment[] | null = null;
  private partial = '';
  private nextId = 1;
  /** Clears the stream worker has not acknowledged yet. */
  private resets = 0;

  snapshot(): SpeechState {
    const file = this.fromFile;
    return {
      status: file ? 'file' : this.status,
      segments: file ?? this.live.map(({ startMs, endMs, text }) => ({ startMs, endMs, text })),
      partial: file ? '' : this.partial,
      error: this.error,
    };
  }

  setActive(on: boolean): void {
    if (!on) {
      this.shutdown();
      this.status = 'off';
      this.error = undefined;
      this.publish();
      return;
    }
    if (this.stream) return;
    const modelsDir = app.isPackaged
      ? path.join(process.resourcesPath, 'stt-models')
      : path.join(app.getAppPath(), 'models');
    if (!fs.existsSync(modelsDir) || !fs.readdirSync(modelsDir).length) {
      this.fail('Speech models are missing. Run `npm run models`.');
      return;
    }
    this.status = 'loading';
    this.error = undefined;
    this.stream = this.spawn('stream', modelsDir, (m: StreamMessage) => this.onStream(m));
    this.final = this.spawn('final', modelsDir, (m: FinalMessage) => this.onFinal(m));
    this.publish();
  }

  /** 16 kHz mono Int16 from the renderer. Dropped until the model has loaded. */
  pushPcm(pcm: Int16Array): void {
    if (!this.stream || this.status !== 'listening') return;
    const samples = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
    this.stream.postMessage(samples, [samples.buffer as ArrayBuffer]);
  }

  clear(): void {
    this.live = [];
    this.fromFile = null;
    this.partial = '';
    if (this.stream) {
      this.resets++;
      this.stream.postMessage(null);
    }
    this.publish();
  }

  async transcribeFile(
    audioPath: string,
    apiKey: string,
  ): Promise<{ ok: boolean; transcript?: string; error?: string }> {
    try {
      const r = await transcribeWithGroq(audioPath, apiKey);
      if (r.segments.length) {
        this.fromFile = r.segments;
        this.publish();
      }
      return { ok: true, transcript: r.transcript };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  private spawn<T>(role: 'stream' | 'final', modelsDir: string, onMessage: (m: T) => void): Worker {
    const w = new Worker(path.join(__dirname, 'worker.js'), { workerData: { role, modelsDir } });
    const dead = (why: string) => {
      if (this.stream !== w && this.final !== w) return; // we terminated it
      console.error(`[speech] ${role} worker stopped: ${why}`);
      if (role === 'stream') {
        this.shutdown();
        this.fail(`Speech-to-text stopped: ${why}`);
      } else {
        // Live text still works without Whisper; phrases just stay rough.
        this.final = null;
        this.finalReady = false;
      }
    };
    w.on('message', onMessage);
    w.on('error', (err) => dead(err.message));
    w.on('exit', (code) => dead(`exit code ${code}`));
    return w;
  }

  private onStream(m: StreamMessage): void {
    if (m.type === 'reset') {
      this.resets--;
      return;
    }
    // Anything sent before the worker saw a clear belongs to the wiped buffer.
    if (this.resets > 0 && m.type !== 'ready') return;
    if (m.type === 'ready') {
      this.status = 'listening';
    } else if (m.type === 'partial') {
      this.partial = m.text;
      this.fromFile = null;
    } else {
      // Show the rough phrase at once; Whisper replaces it when it is done.
      const id = this.nextId++;
      this.live.push({ id, startMs: m.startMs, endMs: m.endMs, text: m.rough });
      if (this.live.length > MAX_SEGMENTS) this.live.shift();
      this.partial = '';
      this.fromFile = null;
      if (this.final && this.finalReady) {
        this.final.postMessage({ id, samples: m.samples }, [m.samples.buffer as ArrayBuffer]);
      }
    }
    this.publish();
  }

  private onFinal(m: FinalMessage): void {
    if (m.type === 'ready') {
      this.finalReady = true;
      return;
    }
    const seg = this.live.find((s) => s.id === m.id);
    if (seg && m.text) {
      seg.text = m.text;
      this.publish();
    }
  }

  private shutdown(): void {
    const workers = [this.stream, this.final];
    this.stream = null;
    this.final = null;
    this.finalReady = false;
    this.partial = '';
    this.resets = 0;
    for (const w of workers) void w?.terminate();
  }

  private fail(message: string): void {
    this.status = 'error';
    this.error = message;
    this.publish();
  }

  private publish(): void {
    const state = this.snapshot();
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send(IpcChannel.speechState, state);
    }
  }
}

let instance: Speech | null = null;

export function getSpeech(): Speech {
  instance ??= new Speech();
  return instance;
}
