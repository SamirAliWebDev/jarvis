// Real Jarvis Voice (Pocket TTS): the cloned sample is the whole voice, so being ready is a file check, and a
// VoiceStudio profile id (which a look may still hold) is never mistaken for one.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PocketVoice, pocketReady, pocketStatus, pocketVoicePath } from '../pocket.mjs';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-pocket-'));
try {
  assert.equal(await pocketReady(dir), false, 'no sample yet');
  const missing = await pocketStatus(dir);
  assert.deepEqual([missing.ok, missing.reason], [false, 'missing']);
  assert.match(missing.message, /voice sample/i);

  await fs.writeFile(pocketVoicePath(dir), 'not-empty');
  assert.equal(await pocketReady(dir), true, 'a sample makes it ready');
  assert.equal(await pocketReady(path.join(dir, 'elsewhere')), false, 'an empty folder is not');

  // The look's saved local voice is a VoiceStudio id, not a file: Pocket speaks its own sample instead.
  assert.equal(new PocketVoice({ dir }).voice, pocketVoicePath(dir));
  assert.equal(new PocketVoice({ voice: 'en-Alice_woman', dir }).voice, pocketVoicePath(dir));
  // A real path is used as given.
  assert.equal(new PocketVoice({ voice: '/voices/mine.safetensors', dir }).voice, '/voices/mine.safetensors');
  console.log('pocket tests: passed');
} finally {
  await fs.rm(dir, { recursive: true, force: true });
}
