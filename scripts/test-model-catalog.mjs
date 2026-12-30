import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const ROOT = path.resolve(import.meta.dirname, '..');
const stored = new Map();
const mockStorage = {
  getItem: key => stored.get(String(key)) ?? null,
  setItem: (key, value) => stored.set(String(key), String(value)),
};
let localStorage = mockStorage;
let fetchImpl = async () => { throw new Error('Fetch mock belum diatur.'); };

function loadTs(name, extraModules = {}) {
  const source = fs.readFileSync(path.join(ROOT, 'src', name + '.ts'), 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, {
    exports,
    module: { exports },
    console,
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Number,
    Array,
    Map,
    Promise,
    localStorage,
    fetch: (...args) => fetchImpl(...args),
    require(id) {
      if (id === './http-fetch') return { httpFetch: (...args) => fetchImpl(...args) };
      if (id in extraModules) return extraModules[id];
      throw new Error(`Unexpected import "${id}" while loading ${name}.ts`);
    },
  }, { filename: name + '.ts' });
  return exports;
}

const catalog = loadTs('model-catalog');
const plain = value => JSON.parse(JSON.stringify(value));
let checks = 0;
function check(value, message) {
  checks++;
  assert.ok(value, message);
}

fetchImpl = async (url, options) => {
  check(url === 'https://openrouter.ai/api/v1/models', 'OpenAI-compatible URL harus mengarah ke /models.');
  check(options.headers.Authorization === 'Bearer secret-openai', 'OpenAI harus memakai bearer token.');
  return {
    ok: true,
    async json() {
      return {
        data: [
          {
            id: 'plain-model', created: 1700000000, owned_by: 'example-owner',
          },
          {
            id: 'vendor/reasoning-model', name: 'Reasoning Model', description: 'Model dengan metadata lengkap',
            context_length: 262144, architecture: { modality: 'text+image->text' },
            top_provider: { max_completion_tokens: 32768 },
            supported_parameters: ['tools', 'reasoning'],
            pricing: { prompt: '0.0000025', completion: '0.00001' }, created: 1710000000,
          },
        ],
      };
    },
  };
};
const openAiModels = await catalog.fetchModelCatalog({ apiType: 'openai', apiKey: 'secret-openai', apiUrl: 'https://openrouter.ai/api/v1/chat/completions' });
check(openAiModels.length === 2, 'Semua model OpenAI-compatible harus dipetakan.');
check(openAiModels[0].id === 'plain-model', 'Model harus diurutkan berdasarkan ID.');
check(openAiModels[0].contextWindow === null && openAiModels[0].maxOutputTokens === null, 'Limit yang tidak tersedia harus null.');
check(openAiModels[0].reasoning === null && openAiModels[0].pricing === null, 'Reasoning dan harga yang tidak tersedia harus null.');
check(openAiModels[0].ownedBy === 'example-owner' && openAiModels[0].created === 1700000000, 'Owner dan created OpenAI harus dipertahankan.');
const routed = openAiModels[1];
check(routed.contextWindow === 262144 && routed.maxOutputTokens === 32768, 'Context dan output OpenRouter harus dipetakan.');
check(routed.inputModalities.join(',') === 'text,image' && routed.outputModalities.join(',') === 'text', 'Modality OpenRouter harus diuraikan.');
check(routed.reasoning === true && routed.supportedMethods.includes('tools'), 'Supported parameters dan reasoning harus dipetakan.');
check(routed.pricing.inputPerMillion === 2.5 && routed.pricing.outputPerMillion === 10 && routed.pricing.currency === 'USD', 'Harga OpenRouter harus dikonversi dari token ke 1M token USD.');
check(catalog.getCachedModelInfo('VENDOR/REASONING-MODEL')?.contextWindow === 262144, 'Cache harus mendukung ID ternormalisasi.');
check(!stored.get('cstl_model_catalog').includes('secret-openai'), 'API key tidak boleh masuk cache.');

fetchImpl = async (url, options) => {
  const parsed = new URL(url);
  check(parsed.origin + parsed.pathname === 'https://generativelanguage.googleapis.com/v1beta/models', 'Gemini harus memakai endpoint models.');
  check(parsed.searchParams.get('key') === 'new-gemini-key', 'Gemini key lama harus ditimpa.');
  check(!('Authorization' in options.headers), 'Gemini tidak memerlukan bearer header.');
  return {
    ok: true,
    async json() {
      return {
        models: [
          { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
          {
            name: 'models/gemini-test', displayName: 'Gemini Test', description: 'Model Gemini uji',
            inputTokenLimit: 1048576, outputTokenLimit: 65536,
            inputModalities: ['TEXT', 'IMAGE'], outputModalities: ['TEXT'],
            supportedGenerationMethods: ['generateContent', 'countTokens'], reasoning: false,
          },
        ],
      };
    },
  };
};
const geminiModels = await catalog.fetchModelCatalog({ apiType: 'gemini', apiKey: 'new-gemini-key', apiUrl: 'https://generativelanguage.googleapis.com/v1beta/models?key=old-key' });
check(geminiModels.length === 1 && geminiModels[0].id === 'gemini-test', 'Gemini harus difilter ke generateContent dan ID dinormalisasi.');
check(geminiModels[0].name === 'Gemini Test' && geminiModels[0].contextWindow === 1048576 && geminiModels[0].maxOutputTokens === 65536, 'Nama dan token limit Gemini harus dipetakan.');
check(geminiModels[0].reasoning === false && geminiModels[0].supportedMethods.length === 2, 'Nilai false dan generation methods Gemini harus dipertahankan.');
check(geminiModels[0].ownedBy === null && geminiModels[0].created === null && geminiModels[0].pricing === null, 'Metadata Gemini yang tidak disediakan harus null.');

fetchImpl = async (url, options) => {
  check(url === 'https://api.anthropic.com/v1/models', 'Endpoint /messages Anthropic harus diubah ke /models.');
  check(options.headers['x-api-key'] === 'secret-anthropic' && options.headers['anthropic-version'] === '2023-06-01', 'Header Anthropic harus lengkap.');
  check(!('Authorization' in options.headers), 'Anthropic tidak boleh mendapat bearer OpenAI.');
  return {
    ok: true,
    async json() {
      return { data: [{ id: 'claude-test', display_name: 'Claude Test', created_at: '2025-01-02T00:00:00Z', context_window: 200000, max_output_tokens: 64000 }] };
    },
  };
};
const anthropicModels = await catalog.fetchModelCatalog({ apiType: 'anthropic', apiKey: 'secret-anthropic', apiUrl: 'https://api.anthropic.com/v1/messages' });
check(anthropicModels[0].provider === 'anthropic' && anthropicModels[0].name === 'Claude Test', 'Provider dan display name Anthropic harus dipetakan.');
check(anthropicModels[0].created === Date.parse('2025-01-02T00:00:00Z') / 1000, 'created_at Anthropic harus menjadi Unix seconds.');
check(anthropicModels[0].contextWindow === 200000 && anthropicModels[0].maxOutputTokens === 64000, 'Limit Anthropic harus dipetakan.');

fetchImpl = async () => ({ ok: false, status: 401, async text() { return 'unauthorized'; } });
await assert.rejects(
  catalog.fetchModelCatalog({ apiType: 'openai', apiKey: 'bad', apiUrl: '' }),
  /API error 401: unauthorized/,
);
checks++;

const state = { aiContextWindow: 0, aiModel: 'vendor/reasoning-model' };
const agentContext = loadTs('agent-context', { './state': { state }, './model-catalog': catalog });
check(agentContext.lookupContextWindow('vendor/reasoning-model') === 262144, 'Registry harus mengutamakan metadata fetch exact ID.');
check(agentContext.lookupContextWindow('MODELS/VENDOR/REASONING-MODEL') === 262144, 'Registry harus mengenali normalized ID.');
check(agentContext.lookupContextWindow('gpt-4o-mini') === 128000, 'Fallback lama harus tetap digunakan tanpa metadata.');
check(agentContext.lookupContextWindow('gemini-1.5-flash-8b') === 1000000, 'Fallback terpanjang harus tetap menang.');
check(agentContext.lookupContextWindow('unknown-model') === agentContext.DEFAULT_CONTEXT_WINDOW, 'Model asing harus memakai default.');
check(agentContext.getEffectiveContextWindow() === 262144, 'Mode otomatis harus memakai metadata fetch.');
state.aiContextWindow = 99999;
check(agentContext.getEffectiveContextWindow() === 99999, 'Manual override harus tetap menang.');

localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
try {
  const isolatedCatalog = loadTs('model-catalog');
  check(isolatedCatalog.getCachedModelInfo('missing') === null, 'localStorage yang diblokir tidak boleh menggagalkan katalog.');
} finally {
  localStorage = mockStorage;
}

console.log(`PASS: ${checks} pemeriksaan katalog model dan context window.`);
