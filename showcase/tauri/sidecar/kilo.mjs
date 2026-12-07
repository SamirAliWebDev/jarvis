import { providerRegistry } from '@kenkaiiii/gg-ai';

export const KILO_BASE_URL = 'https://ai-gateway.kilo.ai/api/v1';
export const KILO_MODELS_URL = `${KILO_BASE_URL}/models`;
export const KILO_KEY_URL = 'https://kilo.ai/docs/getting-started/setup-authentication#kilo-gateway-api-key';
export const KILO_MODEL_PREFIX = 'kilo/';

export const kiloModelId = (id) => `${KILO_MODEL_PREFIX}${id}`;
export const kiloWireModelId = (id) => String(id).startsWith(KILO_MODEL_PREFIX) ? String(id).slice(KILO_MODEL_PREFIX.length) : String(id);

export function kiloProviderEntry(openaiCompatibleStream) {
  return {
    stream: (options) => openaiCompatibleStream({
      ...options,
      provider: 'openrouter',
      model: kiloWireModelId(options.model),
      baseUrl: options.baseUrl ?? KILO_BASE_URL,
    }),
  };
}

const openrouter = providerRegistry.get('openrouter');
if (openrouter?.stream) providerRegistry.register('kilo', kiloProviderEntry(openrouter.stream));
