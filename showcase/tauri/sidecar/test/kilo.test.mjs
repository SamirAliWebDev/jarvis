import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { providerRegistry } from '@kenkaiiii/gg-ai';
import { AuthStorage, clearRuntimeModels, getAuthStorageKeys, getModel, getModelsForProvider } from '@kenkaiiii/gg-core';
import { KILO_BASE_URL, KILO_MODELS_URL, KILO_MODEL_PREFIX, kiloModelId, kiloProviderEntry, kiloWireModelId } from '../kilo.mjs';
import { CATALOG_PROVIDERS, createCatalogs, kiloIsFree, parseKiloCatalog } from '../catalogs.mjs';

const row = (id, input, supported = ['tools']) => ({
  id, name: id, context_length: 128_000, top_provider: { context_length: 128_000, max_completion_tokens: 16_000 },
  supported_parameters: supported, architecture: { input_modalities: input },
});
const models = parseKiloCatalog({ data: [
  row('google/gemini-3.8-flash', ['text', 'image']),
  row('anthropic/claude-sonnet-5.5', ['text', 'image']),
  row('text/no-vision', ['text']),
  row('vision/no-tools', ['text', 'image'], []),
] });

assert.deepEqual(CATALOG_PROVIDERS, ['openrouter', 'opencode', 'opencode-go', 'kilo']);
assert.deepEqual(models.map((m) => m.id), [
  kiloModelId('google/gemini-3.8-flash'), kiloModelId('anthropic/claude-sonnet-5.5'),
]);
assert.ok(models.every((m) => m.provider === 'kilo' && m.supportsImages));
assert.notEqual(models[0].id, 'google/gemini-3.8-flash', 'Kilo IDs cannot collide with built-in providers');
assert.equal(kiloModelId('google/gemini-3.8-flash'), `${KILO_MODEL_PREFIX}google/gemini-3.8-flash`);
assert.equal(kiloWireModelId(models[0].id), 'google/gemini-3.8-flash');

const forwarded = [];
const entry = kiloProviderEntry(async (options) => { forwarded.push(options); return 'stream'; });
assert.equal(await entry.stream({ provider: 'kilo', model: models[0].id, messages: [] }), 'stream');
assert.deepEqual(forwarded[0], {
  provider: 'openrouter', model: 'google/gemini-3.8-flash', messages: [], baseUrl: KILO_BASE_URL,
});
assert.equal(providerRegistry.has('kilo'), true, 'the custom Kilo transport is registered with gg-ai');

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-kilo-'));
try {
  const auth = new AuthStorage(path.join(dir, 'auth.json'));
  await auth.setCredentials('kilo', { accessToken: 'kilo-test-key', refreshToken: '', expiresAt: Date.now() + 86_400_000, baseUrl: KILO_BASE_URL });
  assert.equal(await auth.hasProviderAuth('kilo'), true, 'Kilo credentials are recognized independently');

  const calls = [];
  const catalogs = createCatalogs({
    auth, dir, now: () => 10_000,
    fetch: async (url, init) => {
      calls.push({ url, headers: init.headers });
      return { ok: true, json: async () => ({ data: [
        row('google/gemini-3.8-flash', ['text', 'image']), row('text/no-vision', ['text']),
        row('vision/no-tools', ['text', 'image'], []),
      ] }) };
    },
  });
  assert.equal(await catalogs.refreshStale(['kilo']), true);
  assert.deepEqual(calls, [{ url: KILO_MODELS_URL, headers: { Accept: 'application/json' } }], 'the public catalog is fetched only for connected Kilo');
  const connectedModels = getModelsForProvider('kilo');
  assert.deepEqual(connectedModels.map((m) => m.id), [kiloModelId('google/gemini-3.8-flash')]);
  assert.equal(getModel(connectedModels[0].id).provider, 'kilo');
  assert.deepEqual(getAuthStorageKeys('kilo', connectedModels[0].id), ['kilo']);
} finally {
  clearRuntimeModels((m) => m.provider === 'kilo');
  await fs.rm(dir, { recursive: true, force: true });
}

console.log('Kilo provider and catalog ok');

const freeRow = (id) => ({ ...row(id, ['text', 'image']), pricing: { prompt: '0', completion: '0' } });
const freeModels = parseKiloCatalog({ data: [
  row('google/gemini-paid', ['text', 'image']),
  freeRow('google/gemini-free'),
] });
assert.equal(kiloIsFree(freeRow('google/gemini-free')), true);
assert.equal(kiloIsFree(row('google/gemini-paid', ['text', 'image'])), false);
assert.equal(freeModels[0].id, kiloModelId('google/gemini-free'));
assert.match(freeModels[0].name, /free/i);