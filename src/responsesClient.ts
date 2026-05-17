import type * as vscode from 'vscode';
import { redactApiKey, validateHttpsEndpoint, fetchWithTimeout, isWslEndpoint } from './utils';
import { WslBridge, type WslBridgeResponse, type WslBridgeStreamResponse } from './wslBridge';

export type ResponseEvent =
  | { type: 'output_text.delta'; delta: string }
  | { type: 'output_reasoning.delta'; delta: string }
  | { type: 'output_item.delta'; item: { type: 'function_call'; call_id: string; name: string; arguments: string } }
  | { type: 'output_item.done'; item: { type: 'function_call'; call_id: string; name: string; arguments: string } }
  | { type: 'completed'; usage?: { input_tokens: number; output_tokens: number } }
  | { type: 'error'; message: string };

export interface ResponsesRequestBody {
  model: string;
  input: unknown[];
  reasoning?: { effort: 'low' | 'medium' | 'high' };
  tools?: unknown[];
  max_output_tokens?: number;
  stream: true;
}

export interface ChatCompletionsRequestBody {
  model: string;
  messages: unknown[];
  tools?: unknown[];
  max_tokens?: number;
  stream: true;
  stream_options?: { include_usage: boolean };
}

export interface ApiAvailabilityResult {
  modelsAvailable: boolean;
  responsesAvailable: boolean;
  modelsError?: string;
  responsesError?: string;
}

interface ModelInfoMetadata {
  max_tokens?: number;
  max_input_tokens?: number;
  max_output_tokens?: number;
  supports_vision?: boolean | null;
  supports_function_calling?: boolean | null;
  supported_parameters?: unknown;
  input_modalities?: unknown;
  architecture?: {
    input_modalities?: unknown;
  };
  mode?: string;
  source?: string;
}

interface ModelInfoRow {
  model_name?: string;
  model_info?: ModelInfoMetadata;
  litellm_params?: {
    model?: unknown;
    custom_llm_provider?: unknown;
    api_base?: unknown;
  };
}

export class ResponsesClient {
  private _wslBridge: WslBridge | undefined;

  constructor(private readonly _log: vscode.LogOutputChannel) {}

  initWslBridge(endpoint: string, extensionPath: string): void {
    if (isWslEndpoint(endpoint)) {
      if (!this._wslBridge) {
        this._wslBridge = new WslBridge(endpoint, extensionPath, this._log);
      }
    } else {
      this.stopWslBridge();
    }
  }

  stopWslBridge(): void {
    this._wslBridge?.stop();
    this._wslBridge = undefined;
  }

  private async _wslFetch(
    endpoint: string,
    reqPath: string,
    options: { method: string; headers: Record<string, string>; body?: string },
  ): Promise<Response> {
    if (!this._wslBridge) throw new Error('WSL bridge not initialized');
    const resp = await this._wslBridge.request(options.method, reqPath, options.headers, options.body) as WslBridgeResponse;
    const responseHeaders = new Headers();
    for (const [k, v] of Object.entries(resp.headers)) {
      responseHeaders.set(k, v);
    }
    return new Response(resp.body, {
      status: resp.status,
      headers: responseHeaders,
    });
  }

  private async _wslFetchStream(
    endpoint: string,
    reqPath: string,
    options: { method: string; headers: Record<string, string>; body?: string },
    abortSignal?: AbortSignal,
  ): Promise<Response> {
    if (!this._wslBridge) throw new Error('WSL bridge not initialized');
    const resp = await this._wslBridge.requestStream(options.method, reqPath, options.headers, options.body, abortSignal) as WslBridgeStreamResponse;
    const responseHeaders = new Headers();
    for (const [k, v] of Object.entries(resp.headers)) {
      responseHeaders.set(k, v);
    }
    const encoder = new TextEncoder();
    const iter = resp.stream[Symbol.asyncIterator]();
    const readable = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await iter.next();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(encoder.encode(value));
          }
        } catch (err) {
          controller.error(err);
        }
      },
    });
    return new Response(readable, {
      status: resp.status,
      headers: responseHeaders,
    });
  }

  /**
   * Check whether the required LiteLLM APIs are exposed by the server.
   * Performs lightweight HEAD/GET probes against /v1/models and /v1/responses.
   */
  async checkApiAvailability(
    endpoint: string,
    apiKey: string,
  ): Promise<ApiAvailabilityResult> {
    try {
      validateHttpsEndpoint(endpoint);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Endpoint must use HTTPS';
      return {
        modelsAvailable: false,
        responsesAvailable: false,
        modelsError: msg,
        responsesError: msg,
      };
    }

    const result: ApiAvailabilityResult = {
      modelsAvailable: false,
      responsesAvailable: false,
    };

    const useWsl = isWslEndpoint(endpoint);

    // Probe /v1/models
    try {
      const modelsResponse = useWsl
        ? await this._wslFetch(endpoint, '/v1/models', {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey}` },
        })
        : await fetchWithTimeout(`${endpoint}/v1/models`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey}` },
        }, 15_000);
      if (modelsResponse.ok) {
        result.modelsAvailable = true;
      } else {
        result.modelsError = await this._normalizeHttpError(modelsResponse, apiKey);
      }
    } catch (err) {
      result.modelsError = this._normalizeNetworkError(err, apiKey);
    }

    // Probe /v1/responses with a minimal OPTIONS-like payload (LiteLLM may not support OPTIONS,
    // so we send a tiny POST and expect either 4xx validation error or 200 — anything but 404/connection failure)
    try {
      const responsesResponse = useWsl
        ? await this._wslFetch(endpoint, '/v1/responses', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: 'probe', input: [], stream: true }),
        })
        : await fetchWithTimeout(`${endpoint}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'probe', input: [], stream: true }),
      }, 15_000);
      // If we get 404, the endpoint is not exposed. 401/403/422/200 all mean the route exists.
      if (responsesResponse.status === 404) {
        result.responsesError = 'The /v1/responses endpoint is not exposed by this LiteLLM server. Ensure responses API is enabled.';
      } else {
        result.responsesAvailable = true;
      }
    } catch (err) {
      result.responsesError = this._normalizeNetworkError(err, apiKey);
    }

    return result;
  }

  async streamResponse(
    endpoint: string,
    apiKey: string,
    body: ResponsesRequestBody,
    abortSignal: AbortSignal,
  ): Promise<AsyncIterable<ResponseEvent>> {
    validateHttpsEndpoint(endpoint);

    const url = `${endpoint}/v1/responses`;
    let response: Response;
    const useWsl = isWslEndpoint(endpoint);

    try {
      response = useWsl
        ? await this._wslFetchStream(endpoint, '/v1/responses', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        }, abortSignal)
        : await fetchWithTimeout(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: abortSignal,
      }, 60_000);
    } catch (err) {
      const message = this._normalizeNetworkError(err, apiKey);
      throw new Error(message);
    }

    if (!response.ok) {
      const message = await this._normalizeHttpError(response, apiKey);
      throw new Error(message);
    }

    return this._parseSseStream(response, apiKey, abortSignal);
  }

  async streamChatCompletions(
    endpoint: string,
    apiKey: string,
    body: ChatCompletionsRequestBody,
    abortSignal: AbortSignal,
  ): Promise<AsyncIterable<ResponseEvent>> {
    validateHttpsEndpoint(endpoint);

    const url = `${endpoint}/v1/chat/completions`;
    let response: Response;
    const useWsl = isWslEndpoint(endpoint);

    try {
      response = useWsl
        ? await this._wslFetchStream(endpoint, '/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        }, abortSignal)
        : await fetchWithTimeout(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: abortSignal,
      }, 60_000);
    } catch (err) {
      const message = this._normalizeNetworkError(err, apiKey);
      throw new Error(message);
    }

    if (!response.ok) {
      const message = await this._normalizeHttpError(response, apiKey);
      throw new Error(message);
    }

    return this._parseChatCompletionsSseStream(response, apiKey, abortSignal);
  }

  async fetchModels(
    endpoint: string,
    apiKey: string,
  ): Promise<Array<{
    id: string;
    name?: string;
    maxInputTokens?: number;
    maxOutputTokens?: number;
    supportsVision?: boolean;
    supportsFunctionCalling?: boolean;
    mode?: string;
    source?: string;
  }>> {
    validateHttpsEndpoint(endpoint);

    const url = `${endpoint}/v1/models`;
    let response: Response;
    const useWsl = isWslEndpoint(endpoint);

    try {
      response = useWsl
        ? await this._wslFetch(endpoint, '/v1/models', {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey}` },
        })
        : await fetchWithTimeout(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      }, 15_000);
    } catch (err) {
      const message = this._normalizeNetworkError(err, apiKey);
      throw new Error(message);
    }

    if (!response.ok) {
      const message = await this._normalizeHttpError(response, apiKey);
      this._log.warn(`[ResponsesClient] fetchModels failed: ${message}`);
      throw new Error(message);
    }

    const data = (await response.json()) as { data?: Array<{ id?: string }> };
    if (!Array.isArray(data.data)) {
      throw new Error('Invalid response format from /v1/models');
    }

    const metadataByModel = await this._fetchMergedModelInfoMetadata(endpoint, apiKey);
    const seen = new Set<string>();
    const models: Array<{
      id: string;
      name?: string;
      maxInputTokens?: number;
      maxOutputTokens?: number;
      supportsVision?: boolean;
      supportsFunctionCalling?: boolean;
      mode?: string;
      source?: string;
    }> = [];

    for (const model of data.data) {
      if (typeof model.id !== 'string' || model.id.length === 0) {
        this._log.warn('[ResponsesClient] Skipping /v1/models entry with missing id');
        continue;
      }
      if (seen.has(model.id)) {
        this._log.warn(`[ResponsesClient] Skipping duplicate /v1/models id: ${model.id}`);
        continue;
      }
      seen.add(model.id);
      const metadata = metadataByModel.get(model.id);
      models.push({
        id: model.id,
        name: model.id,
        maxInputTokens: this._resolveMaxInputTokens(metadata),
        maxOutputTokens: this._resolveMaxOutputTokens(metadata),
        supportsVision: this._resolveSupportsVision(metadata),
        supportsFunctionCalling: this._resolveSupportsFunctionCalling(metadata),
        mode: metadata?.mode,
        source: metadata?.source,
      });
    }

    return models;
  }

  private async _fetchMergedModelInfoMetadata(endpoint: string, apiKey: string): Promise<Map<string, ModelInfoMetadata>> {
    const url = `${endpoint}/model/info`;
    let response: Response;
    const useWsl = isWslEndpoint(endpoint);

    try {
      response = useWsl
        ? await this._wslFetch(endpoint, '/model/info', {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey}` },
        })
        : await fetchWithTimeout(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      }, 15_000);
    } catch (err) {
      const message = this._normalizeNetworkError(err, apiKey);
      this._log.warn(`[ResponsesClient] /model/info metadata enrichment unavailable: ${message}`);
      return new Map();
    }

    if (!response.ok) {
      const message = await this._normalizeHttpError(response, apiKey);
      this._log.warn(`[ResponsesClient] /model/info metadata enrichment failed: ${message}`);
      return new Map();
    }

    const data = (await response.json()) as { data?: ModelInfoRow[] };
    if (!Array.isArray(data.data)) {
      this._log.warn('[ResponsesClient] /model/info metadata enrichment returned invalid response format');
      return new Map();
    }

    const rowsByName = new Map<string, ModelInfoMetadata[]>();
    for (const row of data.data) {
      if (typeof row.model_name !== 'string' || row.model_name.length === 0) {
        continue;
      }
      const rows = rowsByName.get(row.model_name) ?? [];
      rows.push({
        ...(row.model_info ?? {}),
        ...this._resolveModelInfoSource(row),
      });
      rowsByName.set(row.model_name, rows);
    }

    const metadataByModel = new Map<string, ModelInfoMetadata>();
    for (const [modelName, rows] of rowsByName) {
      if (rows.length === 1) {
        metadataByModel.set(modelName, rows[0]);
        continue;
      }
      const { merged, conflictingFields } = this._mergeConsistentMetadata(rows);
      metadataByModel.set(modelName, merged);
      if (conflictingFields.length > 0) {
        this._log.warn(`[ResponsesClient] /model/info has ${rows.length} entries for ${modelName}; reconciled conflicting field(s): ${conflictingFields.join(', ')}`);
      }
    }

    return metadataByModel;
  }

  private _resolveMaxInputTokens(metadata: ModelInfoMetadata | undefined): number | undefined {
    return metadata?.max_input_tokens ?? metadata?.max_tokens;
  }

  private _resolveMaxOutputTokens(metadata: ModelInfoMetadata | undefined): number | undefined {
    if (typeof metadata?.max_output_tokens !== 'number' || metadata.max_output_tokens <= 0) {
      return undefined;
    }
    return metadata.max_output_tokens;
  }

  /**
  * Merge metadata rows for the same model_name. Context-size fields use the
  * largest discovered value so the picker does not fall back to defaults for
  * multi-backend model groups; ambiguous output-token caps remain excluded.
   */
  private _mergeConsistentMetadata(rows: ModelInfoMetadata[]): { merged: ModelInfoMetadata; conflictingFields: string[] } {
    const merged: ModelInfoMetadata = {};
    const conflictingFields: string[] = [];
    const fields: Array<keyof ModelInfoMetadata> = [
      'max_tokens',
      'max_input_tokens',
      'max_output_tokens',
      'supports_vision',
      'supports_function_calling',
      'supported_parameters',
      'input_modalities',
      'architecture',
      'mode',
      'source',
    ];
    for (const field of fields) {
      const defined = rows.map((row) => row[field]).filter((value) => value !== undefined && value !== null);
      if (defined.length === 0) {
        continue;
      }
      const allEqual = defined.every((value) => this._metadataValuesEqual(value, defined[0]));
      if (allEqual) {
        (merged as Record<string, unknown>)[field] = defined[0];
      } else {
        if (field === 'max_input_tokens' || field === 'max_tokens') {
          const numericValues = defined.filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
          if (numericValues.length > 0) {
            (merged as Record<string, unknown>)[field] = Math.max(...numericValues);
          }
        } else if (field === 'source') {
          (merged as Record<string, unknown>)[field] = 'Auto';
        }
        conflictingFields.push(field);
      }
    }
    return { merged, conflictingFields };
  }

  private _resolveModelInfoSource(row: ModelInfoRow): Pick<ModelInfoMetadata, 'source'> {
    const provider = this._asString(row.litellm_params?.custom_llm_provider);
    const providerFromModel = this._sourceFromModelPath(this._asString(row.litellm_params?.model));
    const providerFromApiBase = this._sourceFromApiBase(this._asString(row.litellm_params?.api_base));
    const source = provider ? this._formatSourceLabel(provider) : providerFromModel ?? providerFromApiBase;
    return source ? { source } : {};
  }

  private _sourceFromModelPath(modelPath: string | undefined): string | undefined {
    if (!modelPath) {
      return undefined;
    }
    const provider = modelPath.includes('/') ? modelPath.split('/')[0] : undefined;
    const source = this._formatSourceLabel(provider);
    return modelPath.toLowerCase().includes(':free') && source === 'OpenRouter' ? 'OpenRouter Free' : source;
  }

  private _sourceFromApiBase(apiBase: string | undefined): string | undefined {
    if (!apiBase) {
      return undefined;
    }
    try {
      return this._formatSourceLabel(new URL(apiBase).hostname.split('.')[0]);
    } catch {
      return undefined;
    }
  }

  private _formatSourceLabel(value: string | undefined): string | undefined {
    if (!value) {
      return undefined;
    }
    const normalized = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const labels: Record<string, string> = {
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
      openai: 'OpenAI',
      openrouter: 'OpenRouter',
      together: 'Together AI',
      together_ai: 'Together AI',
      vertex_ai: 'Vertex AI',
      vertexai: 'Vertex AI',
      workers_ai: 'Cloudflare',
      xai: 'xAI',
    };
    return labels[normalized];
  }

  private _resolveSupportsFunctionCalling(metadata: ModelInfoMetadata | undefined): boolean | undefined {
    if (typeof metadata?.supports_function_calling === 'boolean') {
      return metadata.supports_function_calling;
    }
    const supportedParameters = this._asStringArray(metadata?.supported_parameters);
    if (!supportedParameters) {
      return undefined;
    }
    return supportedParameters.includes('tools') || supportedParameters.includes('tool_choice');
  }

  private _resolveSupportsVision(metadata: ModelInfoMetadata | undefined): boolean | undefined {
    if (typeof metadata?.supports_vision === 'boolean') {
      return metadata.supports_vision;
    }
    const inputModalities = this._asStringArray(metadata?.input_modalities)
      ?? this._asStringArray(metadata?.architecture?.input_modalities);
    if (!inputModalities) {
      return undefined;
    }
    return inputModalities.includes('image');
  }

  private _asStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      return undefined;
    }
    return value;
  }

  private _asString(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }

  private _metadataValuesEqual(a: unknown, b: unknown): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  private async _normalizeHttpError(response: Response, apiKey: string): Promise<string> {
    let bodyText = '';
    try {
      bodyText = await response.text();
    } catch {
      // ignore
    }

    const retryAfter = response.headers.get('retry-after') ?? '';
    let message: string;

    switch (response.status) {
      case 401:
      case 403:
        message = 'Check API key in Model Manager';
        break;
      case 404:
        message = response.url.includes('/v1/responses')
          ? 'The /v1/responses endpoint is unavailable or the model route is missing. Ensure LiteLLM exposes Responses API for this model.'
          : 'Verify model ID matches LiteLLM configuration';
        break;
      case 413:
        message = 'Input too long. Try a shorter message.';
        break;
      case 422:
        message = 'Unsupported reasoning configuration. Check model capabilities.';
        break;
      case 429:
        message = retryAfter
          ? `Rate limited. Retry after: ${retryAfter}`
          : 'Rate limited. Please retry later.';
        break;
      default:
        message = `HTTP ${response.status}: ${response.statusText}`;
    }

    return redactApiKey(message + ' ' + bodyText, apiKey);
  }

  private _normalizeNetworkError(err: unknown, apiKey: string): string {
    const errMessage = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined;
    this._log.warn(`[ResponsesClient] Network error raw: ${errMessage}${cause ? ` (cause: ${cause})` : ''}`);
    let message: string;

    if (
      errMessage.includes('ECONNREFUSED') ||
      errMessage.includes('ETIMEDOUT') ||
      errMessage.includes('fetch failed')
    ) {
      message = 'Check LiteLLM proxy URL and network';
    } else {
      message = errMessage;
    }

    return redactApiKey(message, apiKey);
  }

  private async *_parseSseStream(response: Response, apiKey: string, abortSignal?: AbortSignal): AsyncGenerator<ResponseEvent> {
    if (!response.body) {
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        if (abortSignal?.aborted) {
          break;
        }
        const { done, value } = await reader.read();
        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const event = this._parseSseLine(line, apiKey);
          if (event) {
            yield event;
          }
        }
      }

      if (buffer) {
        const event = this._parseSseLine(buffer, apiKey);
        if (event) {
          yield event;
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      const errMessage = err instanceof Error ? err.message : String(err);
      const message = redactApiKey(`Stream interrupted: ${errMessage}`, apiKey);
      yield { type: 'error', message };
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be released; ignore
      }
    }
  }

  private _parseSseLine(line: string, apiKey: string): ResponseEvent | null {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(':')) {
      return null;
    }

    if (!trimmed.startsWith('data:')) {
      return null;
    }

    const data = trimmed.slice(5).trim();
    if (data === '[DONE]') {
      return null;
    }

    if (!data) {
      return null;
    }

    try {
      const parsed = JSON.parse(data) as unknown;
      if (typeof parsed !== 'object' || parsed === null) {
        throw new Error('Invalid SSE event structure');
      }
      const obj = parsed as Record<string, unknown>;
      const rawType = typeof obj.type === 'string' ? obj.type : '';
      const type = rawType.startsWith('response.') ? rawType.slice('response.'.length) : rawType;

      switch (type) {
        case 'output_text.delta':
          return { type: 'output_text.delta', delta: String(obj.delta ?? '') };
        case 'reasoning_summary_text.delta':
        case 'output_reasoning.delta':
          return { type: 'output_reasoning.delta', delta: String(obj.delta ?? '') };
        case 'output_item.delta': {
          const item = this._parseFunctionCallResponseItem(obj.item);
          return item ? { type: 'output_item.delta', item } : null;
        }
        case 'output_item.done': {
          const item = this._parseFunctionCallResponseItem(obj.item);
          return item ? { type: 'output_item.done', item } : null;
        }
        case 'completed':
          return {
            type: 'completed',
            usage: (obj.usage ?? (obj.response as Record<string, unknown> | undefined)?.usage) as { input_tokens: number; output_tokens: number } | undefined,
          };
        default:
          return null;
      }
    } catch {
      const redacted = redactApiKey(data, apiKey);
      this._log.error(`Stream parse error. Raw event: ${redacted}`);
      return { type: 'error', message: 'Stream parse error. See logs for raw event.' };
    }
  }

  private _parseFunctionCallResponseItem(item: unknown): { type: 'function_call'; call_id: string; name: string; arguments: string } | undefined {
    if (typeof item !== 'object' || item === null) {
      return undefined;
    }
    const record = item as Record<string, unknown>;
    if (record.type !== 'function_call') {
      return undefined;
    }
    return {
      type: 'function_call',
      call_id: String(record.call_id ?? ''),
      name: String(record.name ?? ''),
      arguments: String(record.arguments ?? ''),
    };
  }

  private async *_parseChatCompletionsSseStream(response: Response, apiKey: string, abortSignal?: AbortSignal): AsyncGenerator<ResponseEvent> {
    if (!response.body) {
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const toolCalls = new Map<number, { callId: string; name: string; arguments: string }>();

    try {
      while (true) {
        if (abortSignal?.aborted) {
          break;
        }
        const { done, value } = await reader.read();
        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          yield* this._parseChatCompletionsSseLine(line, toolCalls, apiKey);
        }
      }

      if (buffer) {
        yield* this._parseChatCompletionsSseLine(buffer, toolCalls, apiKey);
      }
      for (const toolCall of toolCalls.values()) {
        yield {
          type: 'output_item.done',
          item: {
            type: 'function_call',
            call_id: toolCall.callId,
            name: toolCall.name,
            arguments: toolCall.arguments,
          },
        };
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      const errMessage = err instanceof Error ? err.message : String(err);
      const message = redactApiKey(`Stream interrupted: ${errMessage}`, apiKey);
      yield { type: 'error', message };
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be released; ignore
      }
    }
  }

  private *_parseChatCompletionsSseLine(
    line: string,
    toolCalls: Map<number, { callId: string; name: string; arguments: string }>,
    apiKey: string,
  ): Generator<ResponseEvent> {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) {
      return;
    }

    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') {
      return;
    }

    try {
      const parsed = JSON.parse(data) as {
        choices?: Array<{
          delta?: {
            content?: string;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
      };
      for (const choice of parsed.choices ?? []) {
        const content = choice.delta?.content;
        if (content) {
          yield { type: 'output_text.delta', delta: content };
        }

        for (const deltaToolCall of choice.delta?.tool_calls ?? []) {
          const index = deltaToolCall.index ?? 0;
          const existing = toolCalls.get(index) ?? { callId: '', name: '', arguments: '' };
          if (deltaToolCall.id) {
            existing.callId = deltaToolCall.id;
          }
          if (deltaToolCall.function?.name) {
            existing.name = deltaToolCall.function.name;
          }
          if (deltaToolCall.function?.arguments) {
            existing.arguments += deltaToolCall.function.arguments;
          }
          toolCalls.set(index, existing);
        }
      }
    } catch {
      const redacted = redactApiKey(data, apiKey);
      this._log.error(`Chat completions stream parse error. Raw event: ${redacted}`);
      yield { type: 'error', message: 'Stream parse error. See logs for raw event.' };
    }
  }
}
