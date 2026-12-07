// Local Jarvis speech through Piper. The model is downloaded and cached by pipertts;
// no API key or cloud service is used after installation.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataPaths } from './datadir.mjs';

export const PIPER_MODEL = 'hub:jarvis-english-gb-high';
export const PIPER_RATE = 22050;
export const piperDir = () => path.join(dataPaths().dir, 'models', 'piper-jarvis');
const bundledEspeak = () => path.join(path.dirname(fileURLToPath(import.meta.url)), 'espeak', 'espeak-ng.exe');
const MARKER = 'ready.json';

export async function piperReady(dir = piperDir()) {
  try { return JSON.parse(await fs.readFile(path.join(dir, MARKER), 'utf8')).model === PIPER_MODEL; } catch { return false; }
}

export async function markPiperReady(dir = piperDir()) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, MARKER), JSON.stringify({ model: PIPER_MODEL, at: new Date().toISOString() }));
}

export async function loadPiper({ dir = piperDir() } = {}) {
  const { PiperNativeTTS } = await import('pipertts');
  const espeakBinary = process.env.JARVIS_ESPEAK || (process.platform === 'win32' && await fs.access(bundledEspeak()).then(() => bundledEspeak()).catch(() => null));
  const tts = await PiperNativeTTS.load({ model: PIPER_MODEL, modelsDir: dir, ...(espeakBinary ? { espeakBinary } : {}) });
  await markPiperReady(dir);
  return tts;
}

export class PiperVoice {
  constructor({ onAudio, onEnd, onError, dir = piperDir() }) {
    Object.assign(this, { onAudio, onEnd, onError, dir });
    this.queue = [];
    this.closed = false;
    this.running = false;
    this.tts = null;
  }
  open() { this.run(); return this; }
  say(text) { if (!this.closed && String(text ?? '').trim()) { this.queue.push(String(text)); this.run(); } }
  end() { this.ending = true; this.run(); }
  abort() { this.closed = true; this.queue.length = 0; }
  async run() {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      this.tts ??= await loadPiper({ dir: this.dir });
      while (!this.closed && this.queue.length) {
        const text = this.queue.shift().replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const result = await this.tts.synthesize(text, { outputFormat: 'raw' });
        if (!this.closed && result.audio?.length) this.onAudio?.(result.audio, Number(result.sampleRate) || PIPER_RATE);
      }
      if (!this.closed && this.ending) this.onEnd?.();
    } catch (e) { if (!this.closed) this.onError?.(Object.assign(e, { reason: 'error', heard: false })); }
    finally { this.running = false; }
  }
}

export async function piperStatus() {
  return piperReady() ? { ok: true, engine: 'piper', engineName: 'Jarvis Local Voice', voices: [] }
    : { ok: false, reason: 'missing', message: 'Download the Jarvis Local Voice first.' };
}
