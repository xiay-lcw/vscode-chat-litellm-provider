import * as vscode from 'vscode';
import { ModelStore, ModelDefinition } from './modelStore';
import { ResponseEvent, ResponsesClient, ResponsesRequestBody } from './responsesClient';
import { REQUEST_TOKEN_SAFETY_MARGIN } from './modelResolver';
import { redactApiKey } from './utils';
import { encode } from 'gpt-tokenizer';

/** Maximum accumulated reasoning text in characters. */
const MAX_REASONING_CHARS = 500_000;
/** Maximum number of concurrent tool calls. */
const MAX_TOOL_CALLS = 50;
/** Maximum tool call arguments length in characters. */
const MAX_TOOL_CALL_ARGS_CHARS = 50_000;

/** Extra metadata for a LiteLLM model, keyed by model id. */
interface LiteLLMModelMetadata {
  readonly endpoint: string;
  readonly modelId: string;
  readonly apiKeySecretId: string;
  readonly reasoningSupported: boolean;
  readonly reasoning?: { supported: boolean; efforts?: ('low' | 'medium' | 'high')[] };
}

type PickerLanguageModelChatInformation = vscode.LanguageModelChatInformation & {
  readonly tooltip: string;
  readonly detail: string;
  readonly multiplierNumeric: number;
  readonly isUserSelectable: boolean;
};

function resolveFallbackPickerFamily(def: ModelDefinition): string {
  const raw = (def.modelId || def.id).replace(/^litellm\//, '');
  return raw
    .replace(/[:_]+/g, '-')
    .replace(/[^a-zA-Z0-9.-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'litellm';
}

function resolvePickerFamily(def: ModelDefinition): string {
  const normalized = `${def.id} ${def.modelId} ${def.name}`.toLowerCase();

  if (normalized.includes('gpt-4o-mini')) {
    return 'gpt-4o-mini';
  }
  if (normalized.includes('gpt-4o')) {
    return 'gpt-4o';
  }
  if (normalized.includes('o1-mini')) {
    return 'o1-mini';
  }
  if (/(^|[^a-z0-9])o[134]([^a-z0-9]|$)/.test(normalized) || normalized.includes('reasoner')) {
    return 'o1';
  }
  if (normalized.includes('claude-3-5-sonnet') || normalized.includes('claude-3.5-sonnet')) {
    return 'claude-3.5-sonnet';
  }

  return resolveFallbackPickerFamily(def);
}



function resolvePickerVersion(def: ModelDefinition, family: string): string {
  const value = JSON.stringify({
    name: def.name,
    family,
    maxInputTokens: def.maxInputTokens,
    maxOutputTokens: def.maxOutputTokens,
    capabilities: def.capabilities,
  });
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  }
  return `1.1.${(hash >>> 0).toString(36)}`;
}

export class LiteLLMProvider implements vscode.LanguageModelChatProvider<vscode.LanguageModelChatInformation> {
  readonly onDidChangeLanguageModelChatInformation: vscode.Event<void>;
  private readonly _metadata = new Map<string, LiteLLMModelMetadata>();

  constructor(
    private readonly _modelStore: ModelStore,
    private readonly _responsesClient: ResponsesClient,
    private readonly _log: vscode.LogOutputChannel,
  ) {
    this.onDidChangeLanguageModelChatInformation = _modelStore.onDidChange;
    this._log.info('[Provider] Constructor finished. Event wired.');
  }

  async provideLanguageModelChatInformation(
    _options: vscode.PrepareLanguageModelChatModelOptions,
    _token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelChatInformation[]> {
    this._log.info('[Provider] provideLanguageModelChatInformation ENTER');
    try {
      const defs = this._modelStore.readModels();
      this._log.info(`[Provider] Store has ${defs.length} model(s)`);

      this._metadata.clear();
      const result: vscode.LanguageModelChatInformation[] = [];

      for (let i = 0; i < defs.length; i++) {
        const def = defs[i];
        try {
          // Validate required fields
          if (!def.id || typeof def.id !== 'string') {
            this._log.warn(`[Provider] Skipping model ${i}: invalid id`);
            continue;
          }
          if (!def.name || typeof def.name !== 'string') {
            this._log.warn(`[Provider] Skipping model ${i}: invalid name`);
            continue;
          }
          if (typeof def.maxInputTokens !== 'number' || def.maxInputTokens <= 0) {
            this._log.warn(`[Provider] Skipping model ${i}: invalid maxInputTokens`);
            continue;
          }
          if (typeof def.maxOutputTokens !== 'number' || def.maxOutputTokens <= 0) {
            this._log.warn(`[Provider] Skipping model ${i}: invalid maxOutputTokens`);
            continue;
          }

          this._metadata.set(def.id, {
            endpoint: def.endpoint,
            modelId: def.modelId,
            apiKeySecretId: def.apiKeySecretId,
            reasoningSupported: def.reasoning?.supported ?? false,
            reasoning: def.reasoning,
          });

          const capabilities: vscode.LanguageModelChatCapabilities = {};
          if (def.capabilities?.imageInput !== undefined) {
            capabilities.imageInput = Boolean(def.capabilities.imageInput);
          }
          if (def.capabilities?.toolCalling !== undefined) {
            capabilities.toolCalling = typeof def.capabilities.toolCalling === 'number'
              ? def.capabilities.toolCalling
              : Boolean(def.capabilities.toolCalling);
          }

          const family = resolvePickerFamily(def);
          const info: PickerLanguageModelChatInformation = {
            id: def.id,
            name: def.name,
            family,
            tooltip: `${def.name} is contributed via the LiteLLM provider.`,
            detail: 'LiteLLM Provider Extension',
            multiplierNumeric: 0,
            isUserSelectable: true,
            version: resolvePickerVersion(def, family),
            maxInputTokens: def.maxInputTokens,
            maxOutputTokens: def.maxOutputTokens,
            capabilities,
          };

          result.push(info);
          this._log.info(`[Provider] Added model ${i}: ${def.id} name=${def.name} family=${family} version=${info.version} input=${def.maxInputTokens} output=${def.maxOutputTokens}`);
        } catch (modelErr) {
          const m = modelErr instanceof Error ? modelErr.message : String(modelErr);
          this._log.error(`[Provider] Error processing model ${i}: ${m}`);
        }
      }

      this._log.info(`[Provider] EXIT, returning ${result.length} model(s)`);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this._log.error(`[Provider] THREW: ${message}`);
      return [];
    }
  }

  async provideLanguageModelChatResponse(
    model: vscode.LanguageModelChatInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const meta = this._metadata.get(model.id);
    if (!meta) {
      throw new vscode.LanguageModelError(
        `Model metadata not found for ${model.id}. Try reloading models.`,
        'NotFound',
      );
    }
    // Create AbortController and wire cancellation early so abort works even
    // if the token fires while we are awaiting getApiKey.
    const controller = new AbortController();
    const disposable = token.onCancellationRequested(() => {
      controller.abort();
    });
    if (token.isCancellationRequested) {
      controller.abort();
    }

    let apiKey: string | undefined;

    try {
      // 1. Validate reasoning configuration
      const thinkingLevel = options.modelOptions?.['thinkingLevel'] as string | undefined;
      this._validateReasoning(meta, thinkingLevel);

      // 2. Extract reasoning effort
      const reasoning = thinkingLevel && meta.reasoningSupported
        ? { effort: thinkingLevel as 'low' | 'medium' | 'high' }
        : undefined;

      // 3. Convert messages
      const input = this._convertMessagesToResponsesInput(messages);
      const requestMaxOutputTokens = this._resolveRequestMaxOutputTokens(model, input);

      // 4. Retrieve API key
      this._log.info(`[Provider] Retrieving API key for ${meta.modelId}...`);
      apiKey = await this._modelStore.getApiKey(meta.apiKeySecretId);
      if (!apiKey) {
        throw new vscode.LanguageModelError('API key not found. Check Model Manager.', 'NoPermissions');
      }
      this._log.info(`[Provider] API key retrieved, sending request to ${meta.endpoint}...`);

      // 5. Build request body
      const tools = options.tools && options.tools.length > 0
        ? options.tools.map(t => ({
          type: 'function',
          name: t.name,
          description: t.description,
          parameters: t.inputSchema ?? { type: 'object', properties: {} },
        }))
        : undefined;
      const body: ResponsesRequestBody = {
        model: meta.modelId,
        input,
        ...(reasoning && { reasoning }),
        ...(tools && { tools }),
        max_output_tokens: requestMaxOutputTokens,
        stream: true,
      };

      // 6. Call LiteLLM Responses
      const stream = await this._responsesClient.streamResponse(
        meta.endpoint,
        apiKey,
        body,
        controller.signal,
      );

      // 7. Iterate SSE events
      const reasoningBuffer: string[] = [];
      let reasoningCharCount = 0;
      const toolCallBuffers = new Map<string, { name: string; arguments: string }>();
      let reasoningReported = false;

      for await (const event of stream) {
        if (token.isCancellationRequested) {
          reasoningBuffer.length = 0;
          break;
        }

        switch (event.type) {
          case 'output_text.delta': {
            const delta = (event as any).delta ?? '';
            if (reasoningBuffer.length > 0 && !reasoningReported) {
              // Emit accumulated reasoning as a ThinkingPart (VS Code renders it as a collapsible block)
              const ThinkingPart = (vscode as any).LanguageModelThinkingPart;
              if (ThinkingPart) {
                progress.report(new ThinkingPart(reasoningBuffer.join('')));
              }
              reasoningReported = true;
              progress.report(new vscode.LanguageModelTextPart(delta));
            } else {
              progress.report(new vscode.LanguageModelTextPart(delta));
            }
            break;
          }

          case 'output_reasoning.delta': {
            const delta = (event as any).delta ?? '';
            reasoningCharCount += delta.length;
            if (reasoningCharCount > MAX_REASONING_CHARS) {
              throw new vscode.LanguageModelError(
                'Reasoning output exceeded maximum size.',
                'OutputLengthExceeded',
              );
            }
            reasoningBuffer.push(delta);
            break;
          }

          case 'output_item.delta': {
            const item = (event as Extract<ResponseEvent, { type: 'output_item.delta' }>).item;
            if (item.type !== 'function_call') {
              break;
            }
            const callId = item.call_id;
            const args = item.arguments;
            if (typeof callId !== 'string') {
              this._log.warn(`[Provider] Ignoring tool call delta with invalid call_id type: ${typeof callId}`);
              break;
            }
            if (typeof args !== 'string') {
              this._log.warn(`[Provider] Ignoring tool call delta with invalid arguments type: ${typeof args}`);
              break;
            }
            if (toolCallBuffers.size >= MAX_TOOL_CALLS) {
              throw new vscode.LanguageModelError(
                'Too many concurrent tool calls.',
                'OutputLengthExceeded',
              );
            }
            const existing = toolCallBuffers.get(callId);
            if (existing) {
              existing.arguments += args;
              if (existing.arguments.length > MAX_TOOL_CALL_ARGS_CHARS) {
                throw new vscode.LanguageModelError(
                  'Tool call arguments exceeded maximum size.',
                  'OutputLengthExceeded',
                );
              }
            } else {
              const name = item.name ?? '';
              if (typeof name !== 'string') {
                this._log.warn(`[Provider] Ignoring tool call with invalid name type: ${typeof name}`);
                break;
              }
              toolCallBuffers.set(callId, { name, arguments: args });
            }
            break;
          }

          case 'output_item.done': {
            const item = (event as Extract<ResponseEvent, { type: 'output_item.done' }>).item;
            if (item.type !== 'function_call') {
              break;
            }
            const callId = item.call_id;
            const name = item.name;
            if (callId && name !== undefined) {
              const buffered = toolCallBuffers.get(callId);
              const parsedArgs = this._safeParseArguments(item.arguments ?? buffered?.arguments ?? '{}');
              progress.report(new vscode.LanguageModelToolCallPart(callId, name, parsedArgs));
              toolCallBuffers.delete(callId);
            }
            break;
          }

          case 'completed': {
            if (reasoningBuffer.length > 0 && !reasoningReported) {
              const ThinkingPart = (vscode as any).LanguageModelThinkingPart;
              if (ThinkingPart) {
                progress.report(new ThinkingPart(reasoningBuffer.join('')));
              }
              reasoningReported = true;
            }
            break;
          }

          case 'error': {
            const message = redactApiKey((event as any).message ?? 'Stream error', apiKey ?? '');
            throw new vscode.LanguageModelError(message, 'Unknown');
          }
        }
      }

      // If stream ended and we still have unreported reasoning (but not cancelled)
      if (reasoningBuffer.length > 0 && !reasoningReported && !token.isCancellationRequested) {
        const ThinkingPart = (vscode as any).LanguageModelThinkingPart;
        if (ThinkingPart) {
          progress.report(new ThinkingPart(reasoningBuffer.join('')));
        }
      }
    } catch (err) {
      if (err instanceof vscode.LanguageModelError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const redacted = redactApiKey(message, apiKey ?? '');
      const code = this._inferErrorCode(message);
      throw new vscode.LanguageModelError(redacted, code);
    } finally {
      disposable.dispose();
    }
  }

  provideTokenCount(
    model: vscode.LanguageModelChatInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
    token: vscode.CancellationToken,
  ): Thenable<number> {
    let content: string;
    if (typeof text === 'string') {
      content = text;
    } else {
      content = this._extractTextFromMessage(text);
    }
    try {
      const count = encode(content).length;
      return Promise.resolve(count);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this._log.error(`[Provider] Token counting failed: ${message}`);
      // Return 0 as a safe fallback so the chat request can still proceed
      return Promise.resolve(0);
    }
  }

  private _validateReasoning(meta: LiteLLMModelMetadata, thinkingLevel: string | undefined): void {
    if (!thinkingLevel) {
      return;
    }

    // Rule 1: If reasoningSupported is false and thinkingLevel is present → throw
    if (!meta.reasoningSupported) {
      throw new vscode.LanguageModelError(
        'Reasoning is not supported by this model.',
        'InvalidConfiguration',
      );
    }

    // Rule 3: If thinkingLevel is present but not one of 'low'|'medium'|'high' → throw
    const validLevels = ['low', 'medium', 'high'];
    if (!validLevels.includes(thinkingLevel)) {
      throw new vscode.LanguageModelError(
        `Invalid thinkingLevel: ${thinkingLevel}. Must be one of: low, medium, high.`,
        'InvalidConfiguration',
      );
    }

    // Rule 2: If reasoning.efforts is defined and thinkingLevel is not in that array → throw
    if (meta.reasoning?.efforts && !meta.reasoning.efforts.includes(thinkingLevel as 'low' | 'medium' | 'high')) {
      throw new vscode.LanguageModelError(
        `thinkingLevel '${thinkingLevel}' is not supported. Allowed: ${meta.reasoning.efforts.join(', ')}.`,
        'InvalidConfiguration',
      );
    }
  }

  private _convertMessagesToResponsesInput(messages: readonly vscode.LanguageModelChatRequestMessage[]): unknown[] {
    const input: unknown[] = [];
    for (const msg of messages) {
      const role = this._toResponsesRole(msg.role);
      const parts = this._messageParts(msg);
      const hasProtocolParts = parts.some((part) => this._isToolCallPart(part) || this._isToolResultPart(part));
      const contentParts: Array<{ type: 'input_text' | 'output_text'; text: string }> = [];
      const flushText = () => {
        if (contentParts.length === 0) {
          return;
        }
        input.push({
          role,
          content: hasProtocolParts || contentParts.length > 1
            ? [...contentParts]
            : contentParts[0].text,
        });
        contentParts.length = 0;
      };

      for (const part of parts) {
        if (this._isTextPart(part)) {
          const text = this._textPartValue(part);
          if (text.length > 0) {
            contentParts.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text });
          }
          continue;
        }

        if (this._isToolCallPart(part)) {
          flushText();
          input.push({
            type: 'function_call',
            call_id: part.callId,
            name: part.name,
            arguments: this._stringifyToolCallInput(part.input),
          });
          continue;
        }

        if (this._isToolResultPart(part)) {
          flushText();
          input.push({
            type: 'function_call_output',
            call_id: part.callId,
            output: this._serializeToolResult(part.content),
          });
          continue;
        }

        this._log.warn(`[Provider] Skipping unsupported message part for Responses input: ${this._partTypeName(part)}`);
      }

      flushText();
    }

    return input;
  }

  private _toResponsesRole(role: unknown): 'system' | 'user' | 'assistant' {
    if (role === 'system' || role === 3) {
      return 'system';
    }
    if (role === 'assistant' || role === 2) {
      return 'assistant';
    }
    return 'user';
  }

  private _resolveRequestMaxOutputTokens(
    model: vscode.LanguageModelChatInformation,
    input: unknown[],
  ): number {
    const maxInputTokens = this._positiveIntegerOrUndefined(model.maxInputTokens);
    const maxOutputTokens = this._positiveIntegerOrUndefined(model.maxOutputTokens);
    if (maxInputTokens === undefined || maxOutputTokens === undefined) {
      throw new vscode.LanguageModelError('Model token limits are invalid. Reload models from Model Manager.', 'InvalidConfiguration');
    }

    const inputTokens = this._estimateResponsesInputTokens(input);
    const available = maxInputTokens - inputTokens - REQUEST_TOKEN_SAFETY_MARGIN;
    if (available <= 0) {
      throw new vscode.LanguageModelError('Input too long. Try a shorter message.', 'InputLengthExceeded');
    }

    return Math.max(1, Math.min(Math.floor(maxOutputTokens), Math.floor(available)));
  }

  private _estimateResponsesInputTokens(input: unknown[]): number {
    try {
      return encode(JSON.stringify(input)).length;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this._log.warn(`[Provider] Token estimate failed while capping max_output_tokens: ${message}`);
      throw new vscode.LanguageModelError('Failed to estimate input tokens for request.', 'InvalidConfiguration');
    }
  }

  private _positiveIntegerOrUndefined(value: number | undefined): number | undefined {
    return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
  }

  private _extractTextFromMessage(msg: vscode.LanguageModelChatRequestMessage | { role: string; content: unknown[]; name?: string }): string {
    if (!msg.content || !Array.isArray(msg.content)) {
      return '';
    }
    return msg.content
      .map((part: any) => {
        if (typeof part === 'string') {
          return part;
        }
        if (part && typeof part === 'object' && 'value' in part) {
          return String(part.value);
        }
        return '';
      })
      .join('');
  }

  private _messageParts(msg: vscode.LanguageModelChatRequestMessage): unknown[] {
    return Array.isArray((msg as any).content) ? (msg as any).content : [];
  }

  private _isTextPart(part: unknown): boolean {
    return typeof part === 'string' || (typeof part === 'object' && part !== null && 'value' in part);
  }

  private _textPartValue(part: unknown): string {
    return typeof part === 'string' ? part : String((part as { value: unknown }).value);
  }

  private _isToolCallPart(part: unknown): part is { callId: string; name: string; input?: unknown } {
    return typeof part === 'object'
      && part !== null
      && typeof (part as any).callId === 'string'
      && typeof (part as any).name === 'string';
  }

  private _isToolResultPart(part: unknown): part is { callId: string; content: unknown } {
    return typeof part === 'object'
      && part !== null
      && typeof (part as any).callId === 'string'
      && 'content' in part
      && !('name' in part);
  }

  private _stringifyToolCallInput(input: unknown): string {
    try {
      return JSON.stringify(input ?? {});
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new vscode.LanguageModelError(`Failed to serialize tool call input: ${message}`, 'InvalidConfiguration');
    }
  }

  private _serializeToolResult(content: unknown): string {
    try {
      if (typeof content === 'string') {
        return content;
      }
      if (Array.isArray(content)) {
        return content.map((part) => {
          if (typeof part === 'string') {
            return part;
          }
          if (part && typeof part === 'object' && 'value' in part) {
            return String((part as { value: unknown }).value);
          }
          return JSON.stringify(part);
        }).join('');
      }
      return JSON.stringify(content);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new vscode.LanguageModelError(`Failed to serialize tool result: ${message}`, 'InvalidConfiguration');
    }
  }

  private _partTypeName(part: unknown): string {
    if (part === null) {
      return 'null';
    }
    if (typeof part !== 'object') {
      return typeof part;
    }
    return (part as any).constructor?.name ?? 'object';
  }

  private _formatReasoning(buffer: string[]): string {
    const content = buffer.join('').trim();
    const preview = content.length > 80 ? content.slice(0, 80) + '…' : content;
    return `<details><summary>💭 ${preview}</summary>\n\n${content}\n\n</details>\n\n`;
  }

  private _safeParseArguments(args: string): unknown {
    try {
      const parsed = JSON.parse(args);
      if (typeof parsed !== 'object' || parsed === null) {
        throw new Error('Parsed arguments must be an object');
      }
      return parsed;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new vscode.LanguageModelError(
        `Failed to parse tool arguments: ${message}`,
        'InvalidConfiguration',
      );
    }
  }

  private _inferErrorCode(message: string): string {
    if (message.includes('Check API key')) return 'NoPermissions';
    if (message.includes('Verify model ID')) return 'NotFound';
    if (message.includes('Input too long')) return 'InputLengthExceeded';
    if (message.includes('Unsupported reasoning')) return 'InvalidConfiguration';
    if (message.includes('Rate limited')) return 'RateLimitExceeded';
    if (message.includes('Check LiteLLM proxy URL')) return 'NetworkError';
    return 'Unknown';
  }
}
