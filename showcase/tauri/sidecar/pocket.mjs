// Local Jarvis speech through Kyutai's Pocket TTS: a voice cloned from a sample you supply, run entirely on this
// computer (MIT-licensed model, 24 kHz, CPU only). The model and the cloned voice load once in a long-lived Python
// worker (pocket_worker.py); every sentence after that is a quick round trip, so replies start without a model reload.
// No API key and nothing leaves the machine. Cloning is gated by Pocket TTS: it needs a Hugging Face account that
// accepted the terms at huggingface.co/kyutai/pocket-tts, logged in with `hf auth login`, and the voice sample turned
// into a .safetensors with `pocket-tts export-voice`. See Voice and Text → Real Jarvis Voice.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dataPaths } from './datadir.mjs';

export const POCKET_RATE = 24000;
export const pocketDir = () => path.join(dataPaths().dir, 'models', 'pocket-jarvis');
export const pocketVoicePath = (dir = pocketDir()) => path.join(dir, 'voice.safetensors');
const workerScript = () => path.join(path.dirname(fileURLToPath(import.meta.url)), 'pocket_worker.py');
const PYTHON = process.env.JARVIS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

// True once a cloned voice has been exported for Jarvis (voice.safetensors exists and isn't empty).
export async function pocketReady(dir = pocketDir()) {
  try { return (await fs.stat(pocketVoicePath(dir))).size > 0; } catch { return false; }
}

// Whether this computer can run Pocket TTS at all (Python with the pocket-tts package). Asked once per process:
// find_spec only looks for the package on disk, so this stays quick (importing it would pull in PyTorch for 10 s).
let runtime = null;
function pocketRuntime() {
  runtime ??= new Promise((resolve) => {
    let c;
    try {
      c = spawn(PYTHON, ['-c', "import importlib.util as u, sys; sys.exit(0 if u.find_spec('pocket_tts') else 1)"], { stdio: 'ignore', windowsHide: true });
    } catch { resolve(false); return; }
    const t = setTimeout(() => { try { c.kill(); } catch {} resolve(false); }, 30000);
    c.on('error', () => { clearTimeout(t); resolve(false); });
    c.on('exit', (code) => { clearTimeout(t); resolve(code === 0); });
  });
  return runtime;
}

// One warm worker per voice file, for the life of the process: restoring it costs ~15 s, so it is never torn down
// between replies. A worker that exits is forgotten, and the next reply starts a fresh one.
const workers = new Map();

function startWorker(voicePath) {
  const w = { voicePath, calls: new Map(), seq: 0, dead: false, rate: POCKET_RATE };
  let child;
  try {
    child = spawn(PYTHON, [workerScript(), voicePath], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    w.dead = true;
    w.ready = Promise.reject(Object.assign(e, { reason: 'setup', message: `Pocket TTS couldn't start: ${e.message}` }));
    w.ready.catch(() => {});
    return w;
  }
  w.child = child;
  // Above normal: Windows throttles background work hard, and a throttled sentence is heard as "nothing at all".
  try { os.setPriority(child.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL); } catch {}
  let tail = '';
  child.stderr.on('data', (d) => { tail = (tail + d).slice(-2000); }); // kept only to explain a crash
  w.ready = new Promise((resolve, reject) => {
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; } // library logging is ignored
      if (msg.ready) { w.rate = Number(msg.rate) || POCKET_RATE; resolve(w); return; }
      const call = msg.id != null ? w.calls.get(msg.id) : null;
      if (!call) return;
      w.calls.delete(msg.id);
      if (msg.error) call.reject(Object.assign(new Error(msg.error), { reason: 'error' }));
      else call.resolve({ pcm: Buffer.from(msg.pcm || '', 'base64'), rate: Number(msg.rate) || w.rate });
    });
    child.on('error', (e) => {
      w.dead = true;
      reject(Object.assign(e, { reason: 'setup', message: `Pocket TTS couldn't start: ${e.message}` }));
    });
    child.on('exit', () => {
      w.dead = true;
      warming = null; // the next reply (or the next pick) loads a fresh model
      if (workers.get(voicePath) === w) workers.delete(voicePath);
      const why = Object.assign(new Error(`Pocket TTS stopped${tail ? `: ${tail.split('\n').filter(Boolean).pop()?.slice(0, 160)}` : ''}`), { reason: 'error' });
      for (const call of w.calls.values()) call.reject(why);
      w.calls.clear();
      reject(why); // if it exits before it was ever ready
    });
  });
  w.ready.catch(() => {});
  return w;
}

function getWorker(voicePath) {
  const have = workers.get(voicePath);
  if (have && !have.dead) return have;
  const w = startWorker(voicePath);
  workers.set(voicePath, w);
  return w;
}

// Load the model and the cloned voice before the first reply needs them: the load is ~15 s (a cold read from disk
// can be minutes), and doing it at reply time is heard as silence. Called when Real Jarvis Voice is picked and before
// a reply; it only ever does the work once, and a worker that died is warmed again on the next call.
let warming = null;
export function warmPocket(dir = pocketDir()) {
  if (warming) return warming;
  warming = (async () => {
    if (!(await pocketReady(dir))) throw Object.assign(new Error('no voice sample'), { reason: 'missing' });
    const w = getWorker(pocketVoicePath(dir));
    await w.ready;
    return w;
  })();
  warming.catch(() => { warming = null; });
  return warming;
}

function synth(w, text) {
  return new Promise((resolve, reject) => {
    if (w.dead) return reject(Object.assign(new Error('Pocket TTS stopped'), { reason: 'error' }));
    const id = ++w.seq;
    w.calls.set(id, { resolve, reject });
    try { w.child.stdin.write(`${JSON.stringify({ id, text })}\n`); } catch (e) { w.calls.delete(id); reject(Object.assign(e, { reason: 'error' })); }
  });
}

// say() / end() / abort(), the same shape as PiperVoice and StudioVoice so the speaker can use any of them.
// Chunks are synthesized as soon as they're said (synthesis of the next chunk overlaps playback of the current
// one), and completed audio is played in the order it was said. That's what makes a streamed reply start talking
// almost at once instead of waiting for a whole sentence's audio.
export class PocketVoice {
  constructor({ onAudio, onEnd, onError, voice = null, dir = pocketDir() }) {
    Object.assign(this, { onAudio, onEnd, onError });
    // `voice` is the look's saved local voice, which may be a VoiceStudio profile id: only a path can be a Pocket
    // voice, so anything else speaks with this computer's own cloned sample.
    this.voice = typeof voice === 'string' && /[\\/]/.test(voice) ? voice : pocketVoicePath(dir);
    // { id, text } chunks waiting to be synthesized, in the order they were said.
    this.queue = [];
    // id -> { pcm, rate } | { error }  synthesized chunks waiting to be played, in id order.
    this.ready = new Map();
    // ids of chunks currently being synthesized by the worker.
    this.inFlight = new Set();
    this.closed = false;
    this.running = false;
    this.ending = false;
    this.nextId = 0;   // id to give the next chunk
    this.nextPlay = 0; // id of the next chunk to play
    this._drain = null; // resolved once every said chunk has been synthesized
    this.drained = null;
    this.worker = null; // the warm worker, once run() has loaded it
  }
  open() { this.run(); return this; }
  say(text) {
    if (this.closed) return;
    const t = String(text ?? '').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t) return;
    this.queue.push({ id: this.nextId++, text: t });
    this.run();
    // Pick up newly queued chunks at once so a streamed reply never waits for the previous chunk to finish.
    if (this.worker) this.launch(this.worker);
  }
  end() { this.ending = true; this.run(); }
  abort() { this.closed = true; this.queue.length = 0; this.ready.clear(); this.inFlight.clear(); }
  async run() {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      const w = getWorker(this.voice);
      this.worker = w;
      await w.ready;
      this.drained = new Promise((r) => { this._drain = r; });
      // Synthesis fires every chunk as soon as it's said; playback drains completed chunks in order.
      await Promise.all([this.synthPump(w), this.playPump()]);
      if (!this.closed && this.ending) this.onEnd?.();
    } catch (e) {
      if (!this.closed) this.onError?.(Object.assign(e, { reason: e.reason ?? 'error', heard: false }));
    } finally {
      this.running = false;
      const d = this._drain; this._drain = null; this.drained = null;
      if (d) d();
    }
  }
  // Start synthesizing every chunk currently queued (run() and say() both call this).
  launch(w) {
    while (this.queue.length) {
      const { id, text } = this.queue.shift();
      this.inFlight.add(id);
      synth(w, text).then(
        (res) => { this.inFlight.delete(id); this.ready.set(id, res); this.maybeDrain(); },
        (e) => { this.inFlight.delete(id); this.ready.set(id, { error: e }); this.maybeDrain(); }
      );
    }
  }
  maybeDrain() {
    if (this.ending && this.queue.length === 0 && this.inFlight.size === 0 && this._drain) {
      const d = this._drain; this._drain = null; d();
    }
  }
  // Keep launching chunks until the reply is ended and everything said has been handed to the worker.
  async synthPump(w) {
    this.launch(w);
    for (;;) {
      if (this.closed) return;
      if (this.ending && this.queue.length === 0 && this.inFlight.size === 0) {
        if (this._drain) { const d = this._drain; this._drain = null; d(); }
        return;
      }
      if (this.inFlight.size === 0) { await new Promise((r) => setTimeout(r, 2)); this.launch(w); continue; }
      // Wait until at least one in-flight chunk settles so we don't hot-loop.
      await new Promise((r) => {
        const t = setInterval(() => { if (this.inFlight.size === 0) { clearInterval(t); r(); } }, 2);
      });
      this.launch(w);
    }
  }
  // Play completed audio in the order it was said, as soon as each chunk is ready.
  async playPump() {
    for (;;) {
      if (this.closed) return;
      const entry = this.ready.get(this.nextPlay);
      if (entry) {
        this.ready.delete(this.nextPlay);
        if (entry.error) this.onError?.(Object.assign(entry.error, { reason: 'error', heard: false }));
        else if (entry.pcm?.length) this.onAudio?.(entry.pcm, entry.rate);
        this.nextPlay++;
        continue;
      }
      // Nothing ready for the next chunk yet. Once all synthesis is done and there's still nothing, we're finished.
      if (this.drained) {
        await this.drained;
        if (!this.ready.has(this.nextPlay)) return;
        continue;
      }
      await new Promise((r) => setTimeout(r, 2));
    }
  }
}

export async function pocketStatus(dir = pocketDir()) {
  if (!(await pocketReady(dir))) return { ok: false, reason: 'missing', message: 'Add a voice sample for Real Jarvis Voice first.' };
  if (!(await pocketRuntime())) return { ok: false, reason: 'missing', message: 'Real Jarvis Voice needs Python with pocket-tts installed (set JARVIS_PYTHON if it lives elsewhere).' };
  return { ok: true, engine: 'pocket-tts', voices: [] };
}

// Stop every worker (tests, and a clean quit). The worker also exits on its own when this process does, since its
// stdin closes; this makes that immediate.
export function stopPocketWorkers() {
  for (const w of workers.values()) { try { w.child?.kill(); } catch {} }
  workers.clear();
}
process.once('exit', stopPocketWorkers);
