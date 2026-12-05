/**
 * Download the speech-to-text models into models/ (git-ignored: the larger
 * file is over GitHub's size limit). Only the int8 weights are kept.
 * Idempotent: a model that is already complete is skipped.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models';
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'models');
const chunk = 'epoch-99-avg-1-chunk-16-left-128.int8.onnx';

const MODELS = {
  'sherpa-onnx-streaming-zipformer-en-2023-06-26': [
    `encoder-${chunk}`, `decoder-${chunk}`, `joiner-${chunk}`, 'tokens.txt',
  ],
  'sherpa-onnx-whisper-base.en': [
    'base.en-encoder.int8.onnx', 'base.en-decoder.int8.onnx', 'base.en-tokens.txt',
  ],
};

fs.mkdirSync(dir, { recursive: true });
for (const [name, files] of Object.entries(MODELS)) {
  const out = path.join(dir, name);
  if (files.every((f) => fs.existsSync(path.join(out, f)))) continue;
  const archive = path.join(dir, `${name}.tar.bz2`);
  console.log(`Downloading ${name}…`);
  const res = await fetch(`${BASE}/${name}.tar.bz2`);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  fs.writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
  // Relative names: GNU tar reads "Z:\..." as a remote host.
  execFileSync('tar', ['-xjf', `${name}.tar.bz2`, ...files.map((f) => `${name}/${f}`)], {
    cwd: dir,
    stdio: 'inherit',
  });
  fs.rmSync(archive);
}
console.log('Speech models ready.');
