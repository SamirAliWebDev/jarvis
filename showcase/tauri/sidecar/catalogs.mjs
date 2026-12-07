// OpenRouter's and OpenCode's model lists. gg-core ships only a few rows for each, so the Model menu showed just
// those; this reads the live lists and caches them so they survive restarts and offline starts.
import path from 'node:path';
import {
  OPENCODE_CATALOG_URLS, OPENROUTER_DEFAULT_BASE_URL, clearRuntimeModels, getModelsForProvider, getProviderCatalog, parseOpenCodeCatalog, parseOpenRouterCatalog, registerRuntimeModels, setProviderCatalog,
} from '@kenkaiiii/gg-core';
import { readJson, writeJson } from './store.mjs';
import { KILO_MODELS_URL, kiloModelId, kiloWireModelId } from './kilo.mjs';

export const CATALOG_PROVIDERS = ['openrouter', 'opencode', 'opencode-go', 'kilo'];
export const REFRESH_MS = 6 * 3600_000;
export const RETRY_MS = 10 * 60_000;

const OPENROUTER_FIELDS = ['id', 'name', 'context_length', 'supported_parameters', 'architecture', 'reasoning', 'top_provider', 'pricing'];
const zeroPrice = (value) => {
  if (value == null || value === '') return false;
  const n = Number(value);
  return Number.isFinite(n) && n === 0;
};
export const kiloIsFree = (row) => {
  const id = String(row?.id ?? '').toLowerCase();
  if (id.endsWith(':free') || id.includes('/free') || id.includes('-free')) return true;
  const p = row?.pricing;
  return !!p && zeroPrice(p.prompt) && zeroPrice(p.completion);
};
const parse = (p, body) => (p === 'kilo' ? parseKiloCatalog(body) : (p === 'openrouter' ? parseOpenRouterCatalog(body) : parseOpenCodeCatalog(p, body)).models);

/** → { load, refresh(provider), refreshStale(connected) }; the last two resolve true when the menu's list changed. */
export function createCatalogs({ auth, dir, fetch: doFetch = (...a) => fetch(...a), now = Date.now, timeoutMs = 15_000 }) {
  const nextRead = new Map(), inFlight = new Map();
  const file = (p) => path.join(dir, `${p}-models.json`);

  // Where the list comes from: OpenRouter's is the key's own endpoint (a custom base URL lists its own models).
  async function source(p) {
    if (p === 'kilo') return { url: KILO_MODELS_URL, headers: {} };
    if (p !== 'openrouter') return { url: OPENCODE_CATALOG_URLS[p], headers: {} };
    const creds = await auth.getCredentials('openrouter').catch(() => null);
    const base = (creds?.baseUrl ?? OPENROUTER_DEFAULT_BASE_URL).replace(/\/+$/, '');
    return { url: `${base}/models`, headers: creds?.accessToken ? { Authorization: `Bearer ${creds.accessToken}` } : {} };
  }

  function install(p, body) {
    const models = parse(p, body);
    // An empty answer never wipes a working list.
    if (!models.length) return false;
    if (p === 'kilo') {
      const before = JSON.stringify(getModelsForProvider(p));
      clearRuntimeModels((m) => m.provider === p);
      registerRuntimeModels(models);
      return JSON.stringify(getModelsForProvider(p)) !== before;
    }
    const before = JSON.stringify(getProviderCatalog(p) ?? null);
    return JSON.stringify(setProviderCatalog(p, models)) !== before;
  }

  async function load() {
    for (const p of CATALOG_PROVIDERS) {
      const cached = readJson(file(p));
      if (!cached?.body || cached.url !== (await source(p)).url) continue;
      install(p, cached.body);
      nextRead.set(p, (Number(cached.syncedAt) || 0) + REFRESH_MS);
    }
  }

  async function read(p) {
    nextRead.set(p, now() + RETRY_MS);
    try {
      const { url, headers } = await source(p);
      const res = await doFetch(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return false;
      let body = await res.json();
      if (!parse(p, body).length) return false;
      // OpenRouter's answer is ~1 MB: keep only the rows that can call tools, and only the fields gg-core reads.
      if (p === 'openrouter' || p === 'kilo') {
        const keep = new Set(parse(p, body).map((m) => p === 'kilo' ? kiloWireModelId(m.id) : m.id));
        body = { data: body.data.filter((r) => keep.has(r?.id?.trim?.())).map((r) => Object.fromEntries(OPENROUTER_FIELDS.filter((k) => k in r).map((k) => [k, r[k]]))) };
      }
      await writeJson(file(p), { url, syncedAt: now(), body });
      nextRead.set(p, now() + REFRESH_MS);
      return install(p, body);
    } catch {
      return false;
    }
  }

  const refresh = (p) => {
    let running = inFlight.get(p);
    if (!running) { running = read(p).finally(() => inFlight.delete(p)); inFlight.set(p, running); }
    return running;
  };

  const refreshStale = async (connected) => (await Promise.all(CATALOG_PROVIDERS
    .filter((p) => connected.includes(p) && (inFlight.has(p) || now() >= (nextRead.get(p) ?? 0)))
    .map(refresh))).some(Boolean);

  return { load, refresh, refreshStale };
}

export const parseKiloCatalog = (body) => (body?.data ?? [])
  .filter((row) => {
    const modalities = row?.architecture?.input_modalities;
    const parameters = row?.supported_parameters;
    return Array.isArray(modalities) && modalities.includes('image')
      && Array.isArray(parameters) && parameters.includes('tools');
  })
  .map((row) => {
    const id = String(row?.id ?? '').trim();
    if (!id) return null;
    const free = kiloIsFree(row);
    const baseName = String(row?.name || id);
    return {
      id: kiloModelId(id),
      provider: 'kilo',
      name: free && !baseName.toLowerCase().includes('free') ? `${baseName} (Free)` : baseName,
      contextLength: row?.context_length,
      supportsImages: true,
      supportsThinking: Array.isArray(row?.supported_parameters) && row.supported_parameters.includes('reasoning'),
      pricing: row?.pricing,
      isFree: free,
    };
  })
  .filter(Boolean)
  .sort((a, b) => {
    const af = a.isFree ? 0 : 1;
    const bf = b.isFree ? 0 : 1;
    return af - bf;
  });
