import { attachSpeechTap } from '../lib/speech-tap';
import { useEffect, useRef, useState, useCallback } from 'react';
import { AppSettings, CaptureSource, LoopbackDevice } from '../../shared/types';
import { pickSourceAndCapture, listSources } from '../lib/audio-capture';
import { AudioAnalyser } from '../lib/visualizer';
import { createRecorder, RecorderHandle } from '../lib/recorder';
import { startLoopbackStream, LoopbackStream, resumeContext } from '../lib/loopback-capture';
import { DISPLAY_PICKER_PREFIX } from '../lib/audio-capture';
import { PeakBuffer } from '../lib/peak-buffer';
import { HistoryModel } from '../lib/history-model';
import { PcmRing } from '../lib/pcm-ring';
import { LiveNoteTracker } from '../lib/live-pitch';

export interface CaptureState {
  /** Wins are listed when settings.captureBackend === 'desktop'. */
  sources: CaptureSource[];
  /** Speakers / headphones when settings.captureBackend === 'loopback'. */
  loopbackDevices: LoopbackDevice[];
  /** Currently bound capture stream (audio only). */
  stream: MediaStream | null;
  audioCtx: AudioContext | null;
  analyser: AudioAnalyser | null;
  recorder: RecorderHandle | null;
  peakBuffer: PeakBuffer | null;
  /**
   * Session-clock wrapper over `peakBuffer` — the history view's coordinate
   * system (selections are absolute seconds since capture start, todo.md
   * §11.4 D1). Null whenever `peakBuffer` is.
   */
  historyModel: HistoryModel | null;
  /**
   * Raw 16-bit PCM of the last N seconds, kept only while a rolling recording
   * is running *and* the save format is WAV or MP3 (see `pcm-ring.ts`). Null
   * otherwise — the WebM path and traditional mode don't need it.
   */
  pcmRing: PcmRing | null;
  /**
   * A dedicated clip recording is in progress. Clips are independent of the
   * rolling buffer / record mode: each encoded chunk is streamed to a temp
   * file on disk as it arrives (so nothing accumulates in RAM), and the whole
   * clip is read back once and saved when it's stopped.
   */
  clipActive: boolean;
  capturing: boolean;
  rms: number;
  bufferedSeconds: number;
  error: string | null;
  /**
   * Loopback backend only: bound to a device, but nothing has played through
   * it for a while. WASAPI sends no packets at all when an endpoint is idle,
   * so this is "the device is quiet", not "the capture broke" — and without
   * saying so the two look identical.
   */
  noSignal: boolean;
  /**
   * Live pitch tracker for the MIDI grid (todo.md §MIDI-1 Phase B). Non-null
   * ONLY while a recording is in progress, which is what keeps the ~1 ms/frame
   * analysis off the idle CPU budget — no timer runs when this is null.
   *
   * `notes` is a mutable array read directly by the board's rAF loop, so tracking
   * a melody costs zero React renders. It SURVIVES the stop (frozen, no timer
   * running) so the grid keeps showing what you just played. Never feed it to the
   * `.mid` export: it is a monophonic preview, and a real transcription outranks
   * it on the board.
   */
  liveNotes: LiveNoteTracker | null;
}

/**
 * Wires either the desktopCapturer path (existing) or the WASAPI loopback
 * path (new) into a unified MediaStream + AnalyserNode + MediaRecorder trio.
 *
 * The recorder stays untouched on both paths so saving a buffer snapshot
 * works the same way regardless of where the audio came from.
 */
export function useCapture(settings: AppSettings, capturing: boolean) {
  const [sources, setSources] = useState<CaptureSource[]>([]);
  const [loopbackDevices, setLoopbackDevices] = useState<LoopbackDevice[]>([]);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [audioCtx, setAudioCtx] = useState<AudioContext | null>(null);
  const [analyser, setAnalyser] = useState<AudioAnalyser | null>(null);
  const [recorder, setRecorder] = useState<RecorderHandle | null>(null);
  const [peakBuffer, setPeakBuffer] = useState<PeakBuffer | null>(null);
  const [historyModel, setHistoryModel] = useState<HistoryModel | null>(null);
  const [pcmRing, setPcmRing] = useState<PcmRing | null>(null);
  const [clipActive, setClipActive] = useState(false);
  const [rms, setRms] = useState(0);
  const [noSignal, setNoSignal] = useState(false);
  const [liveNotes, setLiveNotes] = useState<LiveNoteTracker | null>(null);
  // A bounded recording is in progress. `recordingLive` gates the tracker's
  // growth loop; `tracking` (also true whenever the MIDI visualizer is up)
  // controls whether a tracker exists at all.
  const tracking = clipActive || (settings.recordMode === 'traditional' && capturing);
  // Whether the push loop should actually find notes: while recording, always;
  // otherwise only if the user is looking at the MIDI view right now.
  const midiVisible = !settings.vizHidden.includes('midi');
  const wantLive = tracking || midiVisible;
  const recordingLive = tracking;
  // Mirror of `liveNotes` for the idle-tracking effect below (state is stable
  // per render, but the effect needs the CURRENT tracker, not its render's).
  const liveNotesRef = useRef<LiveNoteTracker | null>(null);
  /**
   * Bumped by `clearBuffer`. The peak-tracking effect below lists it as a
   * dependency, so a wipe tears the buffer + session clock down and rebuilds
   * them together. Without that, clearing swapped in fresh objects while the
   * 20 Hz interval kept pushing into the ones it had captured, and the new
   * (empty) peak buffer was never fed again — the History waveform stayed
   * blank for the rest of the session.
   */
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [bufferedSeconds, setBufferedSeconds] = useState(0);

  const loopbackRef = useRef<LoopbackStream | null>(null);
  // Live handle to the dedicated clip recorder (see `clipActive`). Kept in a
  // ref so teardown can stop it even when the component isn't rendering.
  const clipRecorderRef = useRef<RecorderHandle | null>(null);
  const rmsTickRef = useRef<number>(0);
  const signalSeenRef = useRef(false);
  // Live handles to whatever is currently bound. React state is snapshotted
  // into closures, so teardown reads these refs instead — otherwise stopping a
  // capture leaks the MediaStream tracks and the AudioContext, and Chromium
  // caps how many AudioContexts a renderer may hold open at once.
  const streamRef = useRef<MediaStream | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const recorderRef = useRef<RecorderHandle | null>(null);
  const pcmTapRef = useRef<{ dispose: () => void } | null>(null);
  // The session clock, mirrored into a ref so the live-pitch interval can read
  // it without being a dependency (it is restamped ~5x/s).
  const historyModelRef = useRef<HistoryModel | null>(null);
  historyModelRef.current = historyModel;

  // 1. Enumerate devices for whichever backend is selected.
  useEffect(() => {
    if (settings.captureBackend === 'loopback') {
      window.api
        .listLoopbackDevices()
        .then(setLoopbackDevices)
        .catch((e) => setError(e.message ?? String(e)));
    } else {
      listSources()
        .then(setSources)
        .catch((e) => setError(e.message ?? String(e)));
    }
  }, [settings.captureBackend]);

  // 2. (Re)bind stream whenever source / backend changes (always-on monitoring).
  useEffect(() => {
    let canceled = false;

    (async () => {
      try {
        // Tear down any previous capture before starting a new one.
        await teardownStream();
        if (canceled) return;

        if (settings.captureBackend === 'loopback') {
          await bindLoopback(settings);
        } else {
          await bindDesktop(settings);
        }
      } catch (e: any) {
        if (!canceled) {
          setError(`Couldn't bind capture source: ${e.message ?? e}`);
          setStream(null); setAudioCtx(null); setAnalyser(null);
        }
      }
    })();

    return () => { canceled = true; };
  }, [settings.captureBackend, settings.sourceId, settings.loopbackDeviceId]);

  // 2b. Start/stop recorder when `capturing` or stream changes.
  useEffect(() => {
    if (capturing && stream) {
      const newRecorder = createRecorder({
        stream: streamRef.current!,
        bitrateKbps: settings.bitrateKbps,
        bufferSeconds: settings.bufferSeconds,
        mode: settings.recordMode,
      });
      newRecorder.start();
      recorderRef.current = newRecorder;
      setRecorder(newRecorder);
    } else {
      void teardownRecorder().then(() => {
        setRecorder(null);
      });
    }
  }, [capturing, settings.bitrateKbps, settings.bufferSeconds, settings.recordMode, stream]);

  // 2b-ii. The rolling PCM tap for WAV / MP3 export lives on its own effect so
  // that toggling the save format never restarts the MediaRecorder (which would
  // drop the rolling WebM buffer).
  useEffect(() => {
    if (capturing && stream) {
      attachPcmTap();
      return () => detachPcmTap();
    }
    detachPcmTap();
  }, [capturing, stream, settings.recordingFormat, settings.recordMode, settings.bufferSeconds]);

  // 2b-iii. Speech tap: only while capturing AND a Speech view is on, because
  // the recognizer costs real CPU and a few hundred MB of memory.
  const speechOn = !settings.vizHidden.includes('speech');
  useEffect(() => {
    void window.api.setSpeechActive(speechOn);
  }, [speechOn]);
  useEffect(() => {
    if (!speechOn || !capturing || !stream || !ctxRef.current) return;
    return attachSpeechTap(ctxRef.current, stream);
  }, [speechOn, capturing, stream]);

  // 2c. Idle-endpoint watch (loopback only). 1.5s of no PCM at all means
  // nothing is playing through the selected output.
  useEffect(() => {
    if (settings.captureBackend !== 'loopback') {
      setNoSignal(false);
      return;
    }
    const id = setInterval(() => {
      const h = loopbackRef.current;
      if (!h) { setNoSignal(false); return; }
      const last = h.lastFrameAt();
      setNoSignal(last === 0 || performance.now() - last > 1500);
    }, 500);
    return () => clearInterval(id);
  }, [settings.captureBackend, settings.loopbackDeviceId]);

  // 3. Periodic RMS sampling for HUD.
  useEffect(() => {
    if (!analyser) return;
    let raf = 0;
    const tick = () => {
      if (rmsTickRef.current++ % 4 === 0 && recorder) {
        setBufferedSeconds(recorder.bufferedDuration());
      }
      const { rms } = analyser.sample();
      // One-shot: the difference between "no audio is playing" and "the graph
      // isn't running" is invisible in the UI — both are a flat line — so say
      // so once, the first time real signal arrives.
      if (rms > 0.0005 && !signalSeenRef.current) {
        signalSeenRef.current = true;
        console.info(`[capture] signal detected, rms=${rms.toFixed(4)}`);
      }
      setRms(rms);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [analyser, recorder]);
  // 4. Peak tracking for the historical waveform overview.
  // Runs on a setInterval because requestAnimationFrame pauses when hidden.
  //
  // `sessionEpoch` is a dependency so a buffer clear rebuilds this loop rather
  // than leaving it sampling into the buffer the clear replaced (see
  // `clearBuffer`). It is also why the wipe does not set these two states
  // itself: this effect owns them, and there is now exactly one writer.
  useEffect(() => {
    if (!analyser || !capturing) {
      setPeakBuffer(null);
      setHistoryModel(null);
      return;
    }
    const pb = new PeakBuffer(settings.bufferSeconds, 20);
    // Session clock starts now: bucket 0 is at session second 0 and the model
    // advances with wall time, so "newest" tracks the live edge of the buffer.
    setPeakBuffer(pb);
    setHistoryModel(new HistoryModel(pb, 0));
    const id = setInterval(() => {
      const node = analyser.analyser;
      // We pull the time domain data directly here since the rAF pump
      // in the RMS tracker might be suspended if the window is hidden.
      node.getFloatTimeDomainData(analyser.timeData);
      let min = 1, max = -1;
      for (let i = 0; i < analyser.timeData.length; i++) {
        const val = analyser.timeData[i];
        if (val < min) min = val;
        if (val > max) max = val;
      }
      // If there's no signal, push 0s to keep it clean.
      if (min === 1 && max === -1) {
        pb.push(0, 0);
      } else {
        pb.push(min, max);
      }
    }, 20);
    return () => clearInterval(id);
  }, [analyser, capturing, settings.bufferSeconds, sessionEpoch]);

    // 5. Live pitch tracking for the MIDI grid (todo.md §MIDI-1 Phase B).
  //
  // Runs ONLY while a bounded recording is actually in progress — a clip, or a
  // traditional-mode session. The always-on rolling buffer deliberately does NOT
  // get it: that buffer is never "the recording", it is the window you save a
  // slice out of, and analysing it continuously is exactly the standing CPU cost
  // this avoids (todo.md, Stooge 2026-10-08).
  //
  // A setInterval rather than rAF for the same reason as the peak tracker above:
  // requestAnimationFrame pauses while the window is hidden, and a recording must
  // not stop being tracked because the app is in the background. It is torn down
  // the instant the recording stops, so idle costs nothing — no timer alive.
  //
  // On stop the tracker is deliberately KEPT, not discarded: the notes you just
  // played stay on the grid (frozen, still marked "live preview") so the grid
  // does not blank out the moment you hit stop. A new recording makes a fresh
  // tracker, and a real transcription outranks the preview entirely.
  useEffect(() => {
    const an = analyser;
    if (!an) {
      liveNotesRef.current = null;
      setLiveNotes(null);
      return;
    }
    // Not recording: KEEP the tracker (a frozen preview stays on the grid) —
    // the idle-tracking effect below decides whether to keep pushing.
    if (!recordingLive) return;

    const ctx = an.analyser.context as AudioContext | undefined;
    const sampleRate = ctx?.sampleRate ?? 44100;
    const tracker = new LiveNoteTracker({ sampleRate });
    liveNotesRef.current = tracker;
    setLiveNotes(tracker);

    // Session seconds for each window's LEADING edge — the analyser hands back
    // the last `frameSec` of audio, so the window began one frame ago. On the
    // same axis as the History waveform, so a live bar sits over the audio that
    // produced it.
    const frameSec = an.timeData.length / sampleRate;
    // With no History model there is no session clock to join (nothing is being
    // peak-tracked), so this recording's own age is the axis — and the live grid
    // is then the only thing on screen, so its 0 is this recording's 0.
    const beganAt = performance.now();

    const id = setInterval(() => {
      an.analyser.getFloatTimeDomainData(an.timeData);
      const model = historyModelRef.current;
      const leadSec = model ? model.newestSec - frameSec : (performance.now() - beganAt) / 1000;
      tracker.push(an.timeData, Math.max(0, leadSec));
    }, 50);

    // Published on `window` for verification harnesses. It carries no new
    // authority — it is the same object the board draws from — but a note count
    // is the only way to assert the CPU gate from outside, since a drawn canvas
    // can be static for unrelated reasons.
    (window as unknown as { __recordrLiveNotes?: LiveNoteTracker }).__recordrLiveNotes = tracker;

    return () => {
      clearInterval(id);
      // Close whatever note was sounding so the last bar gets a real length
      // instead of hanging open for ever. The notes stay for the grid to draw.
      const model = historyModelRef.current;
      tracker.finish(model ? model.newestSec : (performance.now() - beganAt) / 1000);
    };
    // historyModel is read through a ref, never a dep: it is restamped ~5x/s as
    // audio arrives, and depending on it would tear this interval down and
    // rebuild it dozens of times a second.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analyser, recordingLive]);

  // Idle tracking (owner, 2026-10-13): notes should appear whenever the MIDI
  // visualizer is on screen, not only while the record button is down. So when
  // a stream is live, nothing is recording, and the MIDI view is visible, this
  // keeps a tracker warm too — reusing the tracker a finished recording left
  // behind so idle notes continue the frozen preview on the same axis. The
  // push is the same ~1 ms/20 Hz the recorder pays; the CPU the original gate
  // avoided is only spent while the user can actually SEE the grid (hid the
  // midi pane → `midiVisible` false → no timer at all).
  useEffect(() => {
    const an = analyser;
    if (!an || recordingLive || !midiVisible) return;

    const ctx = an.analyser.context as AudioContext | undefined;
    const sampleRate = ctx?.sampleRate ?? 44100;
    const frameSec = an.timeData.length / sampleRate;
    const beganAt = performance.now();

    if (!liveNotesRef.current) {
      const tracker = new LiveNoteTracker({ sampleRate });
      liveNotesRef.current = tracker;
      setLiveNotes(tracker);
      (window as unknown as { __recordrLiveNotes?: LiveNoteTracker }).__recordrLiveNotes = tracker;
    }
    const tracker = liveNotesRef.current;

    const id = setInterval(() => {
      an.analyser.getFloatTimeDomainData(an.timeData);
      const model = historyModelRef.current;
      const leadSec = model ? model.newestSec - frameSec : (performance.now() - beganAt) / 1000;
      tracker?.push(an.timeData, Math.max(0, leadSec));
    }, 50);

    return () => {
      clearInterval(id);
      // Close the open note; the tracker itself survives for the grid.
      const model = historyModelRef.current;
      tracker?.finish(model ? model.newestSec : (performance.now() - beganAt) / 1000);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analyser, midiVisible, recordingLive]);

  /**
   * Clear the rolling buffer (owner, 2026-10-13): drop every stored peak and
   * the note preview with it, and restart the session clock at 0 — selections
   * are absolute session seconds, so a wipe that kept the old clock would let
   * a stale selection point at audio that no longer exists. And because the
   * clear button lives next to record, it reads as "start the session over":
   * the buffer must start filling again from the next sample.
   *
   * Clearing is done by asking each owner to rebuild, not by swapping its
   * objects out from under it. Two things broke when it did the latter:
   *
   *  - The MIDI grid went permanently blank (owner, 2026-10-13: "when i
   *    pressed clear buffer the midi notes stopped appearing afterwards",
   *    fixed by toggling the MIDI pane — which re-ran the idle-tracker effect
   *    and rebuilt what the wipe had thrown away). The tracker is the grid's
   *    only note source; nulling it there was the end of it, because both
   *    tracking effects key off [analyser, midiVisible, recordingLive] and a
   *    wipe changes none of those, so nothing ever made a new one.
   *  - The History waveform never came back either, for the same reason: the
   *    peak interval captures its PeakBuffer in a closure, so the fresh empty
   *    buffer became purely decorative — the sampled audio kept landing in the
   *    orphan and the waveform stayed flat until capture was restarted.
   *
   * So: `reset()` the tracker IN PLACE (same object the loops already push
   * into, same identity the board reads `notes` from by reference) — and bump
   * the epoch so the peak effect tears down and re-arms against a buffer it
   * actually feeds. Note layers belong to App.tsx (transcription cache); its
   * clear handler wipes those too.
   */
  const clearBuffer = useCallback(() => {
    if (!analyser) return;
    liveNotesRef.current?.reset();
    setSessionEpoch((n) => n + 1);
  }, [analyser]);

  const refreshSources = useCallback(async () => {
    if (settings.captureBackend === 'loopback') {
      const list = await window.api.listLoopbackDevices();
      setLoopbackDevices(list);
      return list as unknown as CaptureSource[];
    }
    const list = await listSources();
    setSources(list);
    return list;
  }, [settings.captureBackend]);

  const stopStreamNow = useCallback(async () => {
    await teardownStream();
    setStream(null); setAudioCtx(null); setAnalyser(null); setRecorder(null);
  }, []);

  return {
    state: {
      sources,
      loopbackDevices,
      stream,
      audioCtx,
      analyser,
      recorder,
      peakBuffer,
      historyModel,
      pcmRing,
      clipActive,
      capturing,
      rms,
      bufferedSeconds,
      error,
      noSignal,
      liveNotes,
    } as CaptureState,
    refreshSources,
    stopStreamNow,
    clearBuffer,
    beginClip,
    endClip,
    discardClip,
  };

  // ----- clip recording ---------------------------------------------------
  // A dedicated "record clip" button that's independent of the rolling
  // buffer. The recorder runs in `stream` mode: each encoded chunk is handed
  // to main immediately and appended to a temp file on disk, so a short
  // sample never accumulates in renderer RAM (and never drags the whole
  // N-minute rolling buffer / PCM ring through encoding). At stop the file is
  // read back once and deleted. Works off the live stream, so it doesn't
  // need `capturing` on.

  async function beginClip(): Promise<boolean> {
    const s = streamRef.current;
    if (!s || clipRecorderRef.current) return false;
    const started = await window.api.clipStart();
    if (!started.ok) {
      setError(`Couldn't start clip recording: ${started.error ?? 'unknown'}`);
      return false;
    }
    const rec = createRecorder({
      stream: s,
      bitrateKbps: settings.bitrateKbps,
      bufferSeconds: settings.bufferSeconds,
      mode: 'stream',
      onChunk: (bytes) => window.api.clipAppend(bytes),
    });
    rec.start();
    clipRecorderRef.current = rec;
    setClipActive(true);
    return true;
  }

  /** Stop the clip, wait for every chunk to reach disk, and return the whole
   *  recorded webm as bytes (null if nothing was captured). The temp file is
   *  deleted either way. */
  async function endClip(): Promise<Uint8Array | null> {
    const rec = clipRecorderRef.current;
    if (!rec) return null;
    clipRecorderRef.current = null;
    setClipActive(false);
    try {
      await rec.stop();
      // All chunks (including the final one MediaRecorder emits just before
      // onstop) have been submitted to main's append chain by now.
      await rec.flush();
      return await window.api.clipRead();
    } finally {
      void window.api.clipAbort();
    }
  }

  /** Stop the clip and delete its temp file without saving anything. */
  async function discardClip(): Promise<void> {
    const rec = clipRecorderRef.current;
    if (!rec) return;
    clipRecorderRef.current = null;
    setClipActive(false);
    try {
      await rec.stop();
      await rec.flush();
    } finally {
      void window.api.clipAbort();
    }
  }

  // ----- internals -------------------------------------------------------

  function detachPcmTap() {
    pcmTapRef.current?.dispose();
    pcmTapRef.current = null;
    setPcmRing(null);
  }

  /**
   * Tap the live graph with a ScriptProcessor and stream 16-bit PCM of the last
   * N seconds into a PcmRing, for WAV / MP3 export. Only runs in rolling mode
   * with a lossy/lossless format selected — traditional mode decodes its own
   * (valid, start-to-finish) WebM instead, and the WebM path needs nothing.
   */
  function attachPcmTap() {
    detachPcmTap();
    if (settings.recordingFormat === 'webm' || settings.recordMode !== 'rolling') return;
    const ctx = ctxRef.current;
    const src = streamRef.current;
    if (!ctx || !src) return;

    let node: MediaStreamAudioSourceNode;
    try {
      node = ctx.createMediaStreamSource(src);
    } catch {
      return;
    }
    const ring = new PcmRing(ctx.sampleRate, settings.bufferSeconds, 2);
    const proc = ctx.createScriptProcessor(4096, 2, 1);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    proc.onaudioprocess = (e) => {
      const inp = e.inputBuffer;
      const ch0 = inp.getChannelData(0);
      const ch1 = inp.numberOfChannels > 1 ? inp.getChannelData(1) : ch0;
      ring.writeFloat([ch0, ch1]);
    };
    // A ScriptProcessor is only pulled when it reaches a destination.
    node.connect(proc);
    proc.connect(mute);
    mute.connect(ctx.destination);

    pcmTapRef.current = {
      dispose: () => {
        try {
          proc.onaudioprocess = null;
          proc.disconnect();
          node.disconnect();
          mute.disconnect();
        } catch {
          /* noop */
        }
      },
    };
    setPcmRing(ring);
  }

  async function bindDesktop(s: AppSettings) {
    const sourceId = s.sourceId;
    if (!sourceId) {
      setError('Pick a desktop source first.');
      return;
    }

    // Chromium terminates the whole renderer process (bad_message /
    // MSDH_INVALID_STREAM_TYPE) rather than rejecting the promise when a
    // desktop-audio request names a source it can't produce audio for. Two
    // cases do that on Windows, and both have to be caught *before* the
    // getUserMedia call, because once it's made there is no recovering:
    //   1. a window source — only screens carry the loopback audio mixer;
    //   2. a stale id, e.g. a screen that was unplugged since we enumerated.
    // The browser target's one source carries the `display:` prefix and is
    // captured with getDisplayMedia, where neither rule applies (the user
    // picks the screen or tab inside the browser's own dialog).
    const isBrowserSource = sourceId.startsWith(DISPLAY_PICKER_PREFIX);
    if (!isBrowserSource && !sourceId.startsWith('screen:')) {
      setError(
        'Window sources have no audio on Windows — pick a screen. ' +
          'Its capture already carries all system audio.',
      );
      return;
    }
    const live = await listSources();
    setSources(live);
    if (!live.some((src) => src.id === sourceId)) {
      setError('That screen is no longer available. Pick a source again.');
      return;
    }

    const newStream = await pickSourceAndCapture(sourceId);
    if (!newStream) return;
    streamRef.current = newStream;

    const ctx = new AudioContext({ latencyHint: 'interactive' });
    ctxRef.current = ctx;
    await resumeContext(ctx);
    const sourceNode = ctx.createMediaStreamSource(newStream);
    const newAnalyser = new AudioAnalyser(ctx, sourceNode);
    // Chromium only renders the part of the graph that reaches a destination.
    // A gain node connected to nothing is not a destination, so the analyser
    // upstream of it was never pulled and the visualizer stayed flat. Route
    // the sink to ctx.destination with the gain pinned at 0 — the graph runs,
    // and nothing comes out of the speakers.
    const sink = ctx.createGain(); sink.gain.value = 0;
    sourceNode.connect(sink);
    sink.connect(ctx.destination);

    setStream(newStream);
    setAudioCtx(ctx);
    setAnalyser(newAnalyser);
    setError(null);
  }

  async function bindLoopback(s: AppSettings) {
    const deviceId = s.loopbackDeviceId;
    if (!deviceId) {
      setError('Pick a loopback output device first.');
      return;
    }
    // `loopbackDevices` is whatever this closure captured. If the effect ran
    // before enumeration finished, re-enumerate rather than refusing to bind
    // (adding the list to the effect deps would re-bind — and drop the running
    // recording — every time the picker refreshes it).
    let device = loopbackDevices.find((d) => d.id === deviceId);
    if (!device) {
      const live = await window.api.listLoopbackDevices();
      setLoopbackDevices(live);
      device = live.find((d) => d.id === deviceId);
    }
    if (!device) {
      setError('That output device is no longer available. Pick another.');
      return;
    }

    const handle = await startLoopbackStream(device.sampleRate || 48000);
    loopbackRef.current = handle;
    streamRef.current = handle.stream;
    ctxRef.current = handle.ctx;

    // Tell main process to start spawning the helper.
    const started = await window.api.startLoopback({
      deviceId: device.id,
      deviceName: device.name,
      sampleRate: device.sampleRate || 48000,
    });
    if (!started.ok) {
      await handle.dispose();
      loopbackRef.current = null;
      throw new Error(started.error ?? 'Could not start WASAPI loopback helper');
    }

    const ctx = handle.ctx;
    const analyserNode = ctx.createAnalyser();
    analyserNode.fftSize = 2048;
    analyserNode.smoothingTimeConstant = 0.82;
    analyserNode.minDecibels = -90;
    analyserNode.maxDecibels = -10;
    handle.node.connect(analyserNode);
    const newAnalyser = new AudioAnalyser(ctx, analyserNode);

    setStream(handle.stream);
    setAudioCtx(ctx);
    setAnalyser(newAnalyser);
    setError(null);
  }

  async function teardownRecorder() {
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec?.isActive()) {
      await Promise.race([
        rec.stop().catch(() => undefined),
        new Promise((r) => setTimeout(r, 1500)),
      ]);
    }
  }

  /**
   * Releases everything the previous bind allocated. Order matters: the
   * MediaRecorder has to come to rest while its stream is still live, then the
   * PCM feed, then the tracks, and only then the AudioContext.
   */
  async function teardownStream() {
    await teardownRecorder();
    // An in-flight clip belongs to the stream it was recording; stop it
    // (discarding) and delete its temp file rather than leaving a recorder
    // bound to dead tracks. (A clip that's already been handed back to the
    // app for saving has a null ref here — `endClip` clears it first — so its
    // temp file is owned by the save path, not this teardown.)
    const clip = clipRecorderRef.current;
    if (clip) {
      clipRecorderRef.current = null;
      setClipActive(false);
      try {
        if (clip.isActive()) await clip.stop();
        await clip.flush();
      } catch { /* noop */ }
    }
    window.api.clipAbort();
    detachPcmTap();
    setRecorder(null);

    // Stop loopback helper in main first so we don't leak frames through IPC.
    try { await window.api.stopLoopback(); } catch { /* noop */ }
    if (loopbackRef.current) {
      try { await loopbackRef.current.dispose(); } catch { /* noop */ }
      loopbackRef.current = null;
    }

    const s = streamRef.current;
    streamRef.current = null;
    if (s) for (const t of s.getTracks()) { try { t.stop(); } catch { /* noop */ } }

    // The loopback path's dispose() already closed its context.
    const ctx = ctxRef.current;
    ctxRef.current = null;
    if (ctx && ctx.state !== 'closed') { try { await ctx.close(); } catch { /* noop */ } }
  }
}
