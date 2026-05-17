/**
 * Model metadata resolver.
 *
 * Capabilities are intentionally sourced from LiteLLM discovery metadata
 * instead of a baked-in model database. Configure LiteLLM `model_info` with
 * `supports_function_calling` / `supports_vision`, or with OpenRouter-style
 * `supported_parameters` / `input_modalities` fields that ResponsesClient
 * normalizes before calling this resolver.
 */

export interface ResolvedCapabilities {
  imageInput?: boolean;
  toolCalling?: boolean | number;
}
export interface ResolvedModelInfo {
  name: string;
  maxInputTokens: number;
  maxOutputTokens: number;
  capabilities: ResolvedCapabilities;
  reasoning?: {
    supported: boolean;
    efforts?: ('low' | 'medium' | 'high')[];
  };
}

export interface LiteLLMModelMetadata {
  maxInputTokens?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  supportsFunctionCalling?: boolean;
  mode?: string;
  source?: string;
}

const DEFAULT_MAX_INPUT_TOKENS = 128000;
const DEFAULT_MAX_OUTPUT_TOKEN_CEILING = 8192;
export const REQUEST_TOKEN_SAFETY_MARGIN = 512;

const SOURCE_LABELS: Record<string, string> = {
  anthropic: 'Anthropic',
  azure: 'Azure',
  azure_ai: 'Azure',
  azureai: 'Azure',
  bedrock: 'Bedrock',
  cerebras: 'Cerebras',
  cf_openai: 'Cloudflare',
  cloudflare: 'Cloudflare',
  deepinfra: 'DeepInfra',
  fireworks: 'Fireworks',
  fireworks_ai: 'Fireworks',
  gemini: 'Google',
  google: 'Google',
  groq: 'Groq',
  lm_studio: 'LM Studio',
  ollama: 'Ollama',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  together: 'Together AI',
  together_ai: 'Together AI',
  vertex_ai: 'Vertex AI',
  vertexai: 'Vertex AI',
  workers_ai: 'Cloudflare',
  xai: 'xAI',
};

const TOKEN_LABELS: Record<string, string> = {
  ai: 'AI',
  api: 'API',
  chatgpt: 'ChatGPT',
  claude: 'Claude',
  coder: 'Coder',
  deepseek: 'DeepSeek',
  flash: 'Flash',
  gemini: 'Gemini',
  gemma: 'Gemma',
  gpt: 'GPT',
  haiku: 'Haiku',
  hy3: 'Hy3',
  instruct: 'Instruct',
  k2: 'K2',
  kimi: 'Kimi',
  ling: 'Ling',
  llama: 'Llama',
  mini: 'Mini',
  minimax: 'MiniMax',
  mistral: 'Mistral',
  mixtral: 'Mixtral',
  nano: 'Nano',
  nemotron: 'Nemotron',
  next: 'Next',
  opus: 'Opus',
  preview: 'Preview',
  pro: 'Pro',
  qwen: 'Qwen',
  reasoning: 'Reasoning',
  reasoner: 'Reasoner',
  sonnet: 'Sonnet',
  super: 'Super',
  turbo: 'Turbo',
};

function sanitizeMaxInputTokens(value: number | undefined): number {
  if (value !== undefined && Number.isFinite(value) && Number.isInteger(value) && value > REQUEST_TOKEN_SAFETY_MARGIN) {
    return value;
  }
  return DEFAULT_MAX_INPUT_TOKENS;
}

function sanitizeMaxOutputTokens(value: number | undefined, maxInputTokens: number, modelId: string): number {
  if (value !== undefined && Number.isFinite(value) && Number.isInteger(value) && value > 0) {
    if (value < maxInputTokens) {
      return value;
    }
    console.warn(`[ModelResolver] Ignoring maxOutputTokens for ${modelId}: value ${value} looks like a context-window echo for maxInputTokens ${maxInputTokens}.`);
  }
  return Math.max(1, Math.min(Math.floor(maxInputTokens / 4), DEFAULT_MAX_OUTPUT_TOKEN_CEILING));
}

function normalizeSource(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return SOURCE_LABELS[normalized];
}

function inferSource(modelId: string): string | undefined {
  const lower = modelId.toLowerCase();
  const providerPrefix = lower.includes('/') ? lower.split('/')[0] : undefined;
  const providerSource = normalizeSource(providerPrefix);
  const isFree = /(?:^|[-_:])free(?:$|[-_:])/.test(lower);

  if (providerSource) {
    return isFree && providerSource === 'OpenRouter' ? 'OpenRouter Free' : providerSource;
  }
  if (isFree) {
    return 'OpenRouter Free';
  }
  if (/(?:^|-)azure$/.test(lower)) {
    return 'Azure';
  }
  if (/(?:^|-)(cf|cloudflare)$/.test(lower)) {
    return 'Cloudflare';
  }
  return undefined;
}

function stripSourceMarkers(modelId: string): string {
  const withoutProvider = modelId.includes('/') ? modelId.split('/').pop() ?? modelId : modelId;
  return withoutProvider
    .replace(/[:_-]free$/i, '')
    .replace(/-(azure|cf|cloudflare|openrouter)$/i, '')
    .replace(/^(azure|cf|cloudflare|openrouter)-/i, '');
}

function formatToken(token: string): string {
  const lower = token.toLowerCase();
  if (TOKEN_LABELS[lower]) {
    return TOKEN_LABELS[lower];
  }
  const compactMatch = /^([a-z]+)([0-9].*)$/.exec(lower);
  if (compactMatch) {
    const prefix = TOKEN_LABELS[compactMatch[1]] ?? compactMatch[1][0].toUpperCase() + compactMatch[1].slice(1);
    return `${prefix}${compactMatch[2].replace(/b$/, 'B').replace(/t$/, 'T')}`;
  }
  if (/^[0-9]+[bt]$/.test(lower)) {
    return lower.toUpperCase();
  }
  if (/^[a-z][0-9]/.test(lower)) {
    return lower[0].toUpperCase() + lower.slice(1);
  }
  return lower[0].toUpperCase() + lower.slice(1);
}

function formatBaseName(modelId: string): string {
  const base = stripSourceMarkers(modelId)
    .replace(/[_:]+/g, '-')
    .replace(/[^a-zA-Z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const tokens = base.split('-').filter(Boolean);

  if (tokens[0]?.toLowerCase() === 'gpt' && tokens.length > 1) {
    return [`GPT-${tokens[1]}`, ...tokens.slice(2).map(formatToken)].join(' ');
  }

  return tokens.map(formatToken).join(' ') || modelId;
}

function formatDisplayName(modelId: string, explicitSource: string | undefined): string {
  const baseName = formatBaseName(modelId);
  const source = explicitSource || inferSource(modelId);
  return source ? `${baseName} (${source})` : baseName;
}

function resolveReasoning(modelId: string): ResolvedModelInfo['reasoning'] {
  const lower = modelId.toLowerCase();
  const supported =
    lower.includes('o1') ||
    lower.includes('o3') ||
    lower.includes('o4') ||
    lower.includes('reasoner') ||
    lower.includes('reasoning') ||
    lower.includes('deepseek-r');

  return {
    supported,
    efforts: supported ? ['low', 'medium', 'high'] : undefined,
  };
}

/**
 * Resolve a model using LiteLLM-discovered metadata.
 *
 * Token defaults remain conservative so malformed or sparse discovery data does
 * not make models disappear from VS Code. Tool and vision capabilities are only
 * emitted when LiteLLM supplies them.
 */
export function resolveModelInfo(
  modelId: string,
  liteLLM?: LiteLLMModelMetadata,
): ResolvedModelInfo {
  const capabilities: ResolvedCapabilities = {};
  const maxInputTokens = sanitizeMaxInputTokens(liteLLM?.maxInputTokens);
  const maxOutputTokens = sanitizeMaxOutputTokens(liteLLM?.maxOutputTokens, maxInputTokens, modelId);

  if (liteLLM?.supportsVision !== undefined) {
    capabilities.imageInput = liteLLM.supportsVision;
  }
  if (liteLLM?.supportsFunctionCalling !== undefined) {
    capabilities.toolCalling = liteLLM.supportsFunctionCalling;
  }
  if (liteLLM?.mode && liteLLM.mode !== 'chat') {
    capabilities.toolCalling = false;
  }

  return {
    name: formatDisplayName(modelId, liteLLM?.source),
    maxInputTokens,
    maxOutputTokens,
    capabilities,
    reasoning: resolveReasoning(modelId),
  };
}
