/**
 * Optional whole-file transcription through Groq's hosted Whisper. Only called
 * when the user has entered their own API key: it uploads the saved recording.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SpeechSegment } from '../../../shared/types';

const URL = 'https://api.groq.com/openai/v1/audio/transcriptions';

interface GroqResponse {
  text?: string;
  segments?: { start?: number; end?: number; text?: string }[];
}

export async function transcribeWithGroq(
  audioPath: string,
  apiKey: string,
  model = 'whisper-large-v3',
): Promise<{ transcript: string; segments: SpeechSegment[] }> {
  if (!apiKey) throw new Error('No Groq API key configured. Add it in Settings.');
  const bytes = await fs.promises.readFile(audioPath);
  const form = new FormData();
  form.append('model', model);
  // Without verbose_json the reply carries no timed segments.
  form.append('response_format', 'verbose_json');
  form.append('file', new Blob([new Uint8Array(bytes)]), `audio${path.extname(audioPath).toLowerCase()}`);
  const res = await fetch(URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  if (!res.ok) throw new Error(`Groq API error ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = (await res.json()) as GroqResponse;
  const segments = (json.segments ?? [])
    .map((s) => ({
      startMs: Math.round((s.start ?? 0) * 1000),
      endMs: Math.round((s.end ?? s.start ?? 0) * 1000),
      text: (s.text ?? '').trim(),
    }))
    .filter((s) => s.text);
  return { transcript: (json.text ?? '').trim(), segments };
}
