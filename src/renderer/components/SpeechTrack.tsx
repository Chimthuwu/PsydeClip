import { useEffect, useRef, useState } from 'react';
import type { SpeechState } from '../../shared/types';

const IDLE: SpeechState = { status: 'off', segments: [], partial: '' };

const EMPTY_TEXT: Record<SpeechState['status'], string> = {
  off: 'Speech-to-text is off.',
  loading: 'Loading speech models…',
  listening: 'Listening. Words appear here while audio is being captured.',
  file: 'No speech detected.',
  error: 'Speech-to-text is unavailable.',
};

/** The Speech view: the recognised words, each phrase stamped with its time. */
export function SpeechTrack({ className }: { className?: string }) {
  const [state, setState] = useState<SpeechState>(IDLE);
  const scroller = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let live = false;
    const off = window.api.onSpeech((s) => {
      live = true;
      setState(s);
    });
    // The snapshot covers a window opened mid-session; a push beats it.
    void window.api.getSpeech().then((s) => {
      if (!live) setState(s);
    });
    return off;
  }, []);

  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state]);

  const empty = !state.segments.length && !state.partial;

  return (
    <div className={className} style={{ position: 'relative', width: '100%', height: '100%' }}>
      <div ref={scroller} className="speech-track">
        {empty ? (
          <div className="speech-idle">{state.error ?? EMPTY_TEXT[state.status]}</div>
        ) : (
          <>
            {state.segments.map((s, i) => (
              <div className="speech-line" key={`${s.startMs}-${i}`}>
                <span className="speech-time">{clock(s.startMs)}</span>
                <span className="speech-word">{s.text}</span>
              </div>
            ))}
            {state.partial && (
              <div className="speech-line speech-partial">
                <span className="speech-time">…</span>
                <span className="speech-word">{state.partial}</span>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
