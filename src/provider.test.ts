import { describe, it, expect, vi, beforeEach } from 'vitest';

const { encodeMock } = vi.hoisted(() => ({
  encodeMock: vi.fn((text: string) => Array.from(text)),
}));

vi.mock('gpt-tokenizer', () => ({
  encode: encodeMock,
}));

// ---------------------------------------------------------------------------
// Mock vscode module (runtime stub for vitest node environment)
// ---------------------------------------------------------------------------
vi.mock('vscode', () => {
  const eventEmitters: Array<{ fire: () => void; event: () => void }> = [];

  class EventEmitter<T = void> {
    private _listeners: Array<(e: T) => void> = [];
    fire = (e?: T) => this._listeners.forEach((l) => l(e as T));
    get event() {
      return (listener: (e: T) => void) => {
        this._listeners.push(listener);
        return { dispose: () => { /* no-op */ } };
      };
    }
  }

  class LanguageModelError extends Error {
    constructor(message: string, public readonly code?: string) {
      super(message);
    }
  }

  class LanguageModelTextPart {
    constructor(public readonly value: string) {}
  }

  class LanguageModelToolCallPart {
    constructor(
      public readonly callId: string,
      public readonly name: string,
      public readonly input: unknown,
    ) {}
  }

  class LanguageModelThinkingPart {
    constructor(public readonly value: string, public readonly id?: string, public readonly metadata?: unknown) {}
  }

  class CancellationTokenSource {
    token = {
      isCancellationRequested: false,
      onCancellationRequested: (listener: () => void) => {
        CancellationTokenSource._listeners.push(listener);
        return { dispose: () => { /* no-op */ } };
      },
    };
    static _listeners: Array<() => void> = [];
    cancel() {
      this.token.isCancellationRequested = true;
      CancellationTokenSource._listeners.forEach((l) => l());
    }
  }

  return {
    EventEmitter,
    LanguageModelError,
    LanguageModelTextPart,
    LanguageModelToolCallPart,
    LanguageModelThinkingPart,
    CancellationTokenSource,
  };
});

// ---------------------------------------------------------------------------
// Dependency type stubs (mirror the interface matrix & spec)
// ---------------------------------------------------------------------------
interface ModelDefinition {
  id: string;
  name: string;
  endpoint: string;
  modelId: string;
  apiKeySecretId: string;
  maxInputTokens: number;
  maxOutputTokens: number;
  capabilities: { imageInput?: boolean; toolCalling?: boolean | number };
  reasoning?: { supported: boolean; efforts?: Array<'low' | 'medium' | 'high'> };
}

interface ModelStore {
  readModels(): ModelDefinition[];
  getApiKey(secretId: string): Promise<string | undefined>;
  onDidChange: (listener: () => void) => { dispose: () => void };
}

interface ResponsesRequestBody {
  model: string;
  input: unknown[];
  reasoning?: { effort: 'low' | 'medium' | 'high' };
  tools?: unknown[];
  max_output_tokens?: number;
  stream: boolean;
}

type ResponseEvent =
  | { type: 'output_text.delta'; delta: string }
  | { type: 'output_reasoning.delta'; delta: string }
  | { type: 'output_item.delta'; item: { type: 'function_call'; call_id: string; name: string; arguments: string } }
  | { type: 'output_item.done'; item: { type: 'function_call'; call_id: string; name: string; arguments: string } }
  | { type: 'completed'; usage?: { input_tokens: number; output_tokens: number } };

interface ResponsesClient {
  streamResponse(
    endpoint: string,
    apiKey: string,
    body: ResponsesRequestBody,
    abortSignal: AbortSignal,
  ): AsyncIterable<ResponseEvent>;
  streamChatCompletions(
    endpoint: string,
    apiKey: string,
    body: unknown,
    abortSignal: AbortSignal,
  ): AsyncIterable<ResponseEvent>;
  fetchModels(endpoint: string, apiKey: string): Promise<Array<{ id: string; name?: string }>>;
}

// ---------------------------------------------------------------------------
// Import the unit under test
// ---------------------------------------------------------------------------
import { LiteLLMProvider } from './provider';
import * as vscode from 'vscode';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function createMockModelStore(overrides?: Partial<ModelStore>): ModelStore {
  return {
    readModels: vi.fn(() => []),
    getApiKey: vi.fn(() => Promise.resolve('sk-test-key')),
    onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
    ...overrides,
  };
}

function createMockResponsesClient(overrides?: Partial<ResponsesClient>): ResponsesClient {
  return {
    streamResponse: vi.fn(async function* () {}),
    streamChatCompletions: vi.fn(async function* () {}),
    fetchModels: vi.fn(() => Promise.resolve([])),
    ...overrides,
  };
}

function createMockLog(): any {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  };
}

function baseModelDef(): ModelDefinition {
  return {
    id: 'gpt-4',
    name: 'GPT-4',
    endpoint: 'https://api.litellm.local',
    modelId: 'gpt-4o',
    apiKeySecretId: 'key.gpt-4',
    maxInputTokens: 128000,
    maxOutputTokens: 4096,
    capabilities: { toolCalling: true },
    reasoning: { supported: true, efforts: ['low', 'medium', 'high'] },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('LiteLLMProvider', () => {
  let store: ModelStore;
  let client: ResponsesClient;
  let log: ReturnType<typeof createMockLog>;
  let provider: LiteLLMProvider;

  beforeEach(() => {
    encodeMock.mockReset();
    encodeMock.mockImplementation((text: string) => Array.from(text));
    store = createMockModelStore();
    client = createMockResponsesClient();
    log = createMockLog();
    provider = new LiteLLMProvider(store as any, client as any, log);
    vi.mocked(store.readModels).mockReturnValue([baseModelDef()]);
  });

  // ========================================================================
  // provideLanguageModelChatInformation
  // ========================================================================
  describe('provideLanguageModelChatInformation', () => {
    it('returns cached store models when silent is true (no network call)', async () => {
      const def = baseModelDef();
      vi.mocked(store.readModels).mockReturnValue([def]);

      const result = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(client.fetchModels).not.toHaveBeenCalled();
      expect(result).toHaveLength(1);
      const info = result[0];
      expect(info.id).toBe(def.id);
      expect(info.name).toBe(def.name);
      expect((info as any).detail).toBe('LiteLLM Provider Extension');
      expect(info.version).toMatch(/^1\.1\.[a-z0-9]+$/);
      expect((info as any).isUserSelectable).toBe(true);
      expect((info as any).multiplierNumeric).toBe(0);
      expect((info as any).tooltip).toContain('LiteLLM provider');
    });

    it('returns empty array when store has no models', async () => {
      vi.mocked(store.readModels).mockReturnValue([]);

      const result = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(result).toEqual([]);
    });

    it('maps capabilities correctly', async () => {
      const def: ModelDefinition = {
        ...baseModelDef(),
        capabilities: { imageInput: true, toolCalling: 2 },
      };
      vi.mocked(store.readModels).mockReturnValue([def]);

      const result = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      const info = result[0];
      expect(info.capabilities.imageInput).toBe(true);
      expect(info.capabilities.toolCalling).toBe(2);
    });

    it('changes picker version when token metadata changes', async () => {
      vi.mocked(store.readModels).mockReturnValue([{ ...baseModelDef(), maxInputTokens: 128000 }]);
      const first = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      vi.mocked(store.readModels).mockReturnValue([{ ...baseModelDef(), maxInputTokens: 262144 }]);
      const second = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(first[0].version).not.toBe(second[0].version);
    });

    it('uses the model id as the fallback family for unknown LiteLLM model ids', async () => {
      const def: ModelDefinition = {
        ...baseModelDef(),
        id: 'litellm/kimi-k2.6',
        name: 'kimi-k2.6',
        modelId: 'kimi-k2.6',
      };
      vi.mocked(store.readModels).mockReturnValue([def]);

      const result = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      const info = result[0];
      expect(info.id).toBe('litellm/kimi-k2.6');
      expect(info.family).toBe('kimi-k2.6');
    });

    it('maps known model families without changing model ids', async () => {
      const defs: ModelDefinition[] = [
        { ...baseModelDef(), id: 'gpt-4o-mini-custom', name: 'GPT-4o Mini', modelId: 'gpt-4o-mini' },
        { ...baseModelDef(), id: 'claude-3-5-sonnet-latest', name: 'Claude 3.5 Sonnet', modelId: 'claude-3-5-sonnet-latest' },
        { ...baseModelDef(), id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', modelId: 'deepseek-reasoner' },
      ];
      vi.mocked(store.readModels).mockReturnValue(defs);

      const result = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(result.map((info) => info.id)).toEqual([
        'gpt-4o-mini-custom',
        'claude-3-5-sonnet-latest',
        'deepseek-reasoner',
      ]);
      expect(result.map((info) => info.family)).toEqual([
        'gpt-4o-mini',
        'claude-3.5-sonnet',
        'o1',
      ]);
    });
  });

  // ========================================================================
  // onDidChangeLanguageModelChatInformation wiring
  // ========================================================================
  describe('onDidChangeLanguageModelChatInformation', () => {
    it('forwards model store change events', () => {
      const emitter = new vscode.EventEmitter<void>();
      store = createMockModelStore({
        onDidChange: emitter.event,
      });
      provider = new LiteLLMProvider(store as any, client as any, log);

      const listener = vi.fn();
      provider.onDidChangeLanguageModelChatInformation(listener);

      emitter.fire();
      expect(listener).toHaveBeenCalledTimes(1);
    });
  });

  // ========================================================================
  // provideLanguageModelChatResponse — reasoning validation
  // ========================================================================
  describe('provideLanguageModelChatResponse reasoning validation', () => {
    it('throws when thinkingLevel is present but model.reasoningSupported is false', async () => {
      const def: ModelDefinition = {
        ...baseModelDef(),
        reasoning: { supported: false },
      };
      vi.mocked(store.readModels).mockReturnValue([def]);
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      await expect(
        provider.provideLanguageModelChatResponse(
          model,
          [],
          { modelOptions: { thinkingLevel: 'low' }, toolMode: 0 } as any,
          { report: vi.fn() },
          { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
        ),
      ).rejects.toBeInstanceOf(vscode.LanguageModelError);
    });

    it('throws when thinkingLevel is not in model.reasoning.efforts', async () => {
      const def: ModelDefinition = {
        ...baseModelDef(),
        reasoning: { supported: true, efforts: ['low', 'high'] },
      };
      vi.mocked(store.readModels).mockReturnValue([def]);
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      await expect(
        provider.provideLanguageModelChatResponse(
          model,
          [],
          { modelOptions: { thinkingLevel: 'medium' }, toolMode: 0 } as any,
          { report: vi.fn() },
          { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
        ),
      ).rejects.toBeInstanceOf(vscode.LanguageModelError);
    });

    it('throws when thinkingLevel is not low|medium|high', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      await expect(
        provider.provideLanguageModelChatResponse(
          model,
          [],
          { modelOptions: { thinkingLevel: 'extreme' }, toolMode: 0 } as any,
          { report: vi.fn() },
          { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
        ),
      ).rejects.toBeInstanceOf(vscode.LanguageModelError);
    });

    it('does not throw for valid reasoning configuration', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      let capturedBody: ResponsesRequestBody | undefined;
      vi.mocked(client.streamResponse).mockImplementation(async function* (_ep, _key, body) {
        capturedBody = body;
        yield { type: 'completed' };
      });

      await expect(
        provider.provideLanguageModelChatResponse(
          model,
          [],
          { modelOptions: { thinkingLevel: 'medium' }, toolMode: 0 } as any,
          { report: vi.fn() },
          { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
        ),
      ).resolves.toBeUndefined();
      expect(capturedBody?.reasoning).toEqual({ effort: 'medium' });
      expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('Ignoring reasoning effort'));
    });
  });

  // ========================================================================
  // provideLanguageModelChatResponse — message conversion
  // ========================================================================
  describe('provideLanguageModelChatResponse message conversion', () => {
    it('converts VS Code messages to Responses API input format', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      let capturedBody: ResponsesRequestBody | undefined;
      vi.mocked(client.streamResponse).mockImplementation(async function* (_ep, _key, body) {
        capturedBody = body;
        yield { type: 'completed' };
      });

      const messages = [
        { role: 'system', content: [{ value: 'Be helpful' }], name: undefined },
        { role: 'user', content: [{ value: 'Hello' }], name: 'alice' },
        { role: 'assistant', content: [{ value: 'Hi there' }], name: undefined },
      ] as any;

      await provider.provideLanguageModelChatResponse(
        model,
        messages,
        { modelOptions: {}, toolMode: 0 } as any,
        { report: vi.fn() },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(capturedBody).toBeDefined();
      expect(capturedBody!.model).toBe('gpt-4o');
      expect(capturedBody!.stream).toBe(true);
      expect((capturedBody as any).messages).toBeUndefined();
      expect((capturedBody as any).max_tokens).toBeUndefined();
      expect((capturedBody as any).stream_options).toBeUndefined();
      expect(Array.isArray(capturedBody!.input)).toBe(true);
      expect(capturedBody!.input).toEqual([
        { role: 'system', content: 'Be helpful' },
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi there' },
      ]);
      expect(client.streamChatCompletions).not.toHaveBeenCalled();
    });

    it('preserves assistant tool-call history and user tool-result protocol items', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      let capturedBody: ResponsesRequestBody | undefined;
      vi.mocked(client.streamResponse).mockImplementation(async function* (_ep, _key, body) {
        capturedBody = body;
        yield { type: 'completed' };
      });

      await provider.provideLanguageModelChatResponse(
        model,
        [
          { role: 'assistant', content: [{ value: 'checking' }, { callId: 'call_1', name: 'lookup', input: { q: 'x' } }] },
          { role: 'user', content: [{ callId: 'call_1', content: [{ value: 'result text' }] }] },
        ] as any,
        { modelOptions: {}, toolMode: 0 } as any,
        { report: vi.fn() },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(capturedBody!.input).toEqual([
        { role: 'assistant', content: [{ type: 'output_text', text: 'checking' }] },
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'result text' },
      ]);
    });

    it('preserves part order when a tool result precedes text in the same message', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      let capturedBody: ResponsesRequestBody | undefined;
      vi.mocked(client.streamResponse).mockImplementation(async function* (_ep, _key, body) {
        capturedBody = body;
        yield { type: 'completed' };
      });

      await provider.provideLanguageModelChatResponse(
        model,
        [
          { role: 'user', content: [{ callId: 'call_1', content: [{ value: 'result text' }] }, { value: 'continue with that result' }] },
        ] as any,
        { modelOptions: {}, toolMode: 0 } as any,
        { report: vi.fn() },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(capturedBody!.input).toEqual([
        { type: 'function_call_output', call_id: 'call_1', output: 'result text' },
        { role: 'user', content: [{ type: 'input_text', text: 'continue with that result' }] },
      ]);
    });

    it('maps VS Code tools to Responses function tool definitions', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      let capturedBody: ResponsesRequestBody | undefined;
      vi.mocked(client.streamResponse).mockImplementation(async function* (_ep, _key, body) {
        capturedBody = body;
        yield { type: 'completed' };
      });

      await provider.provideLanguageModelChatResponse(
        model,
        [],
        { modelOptions: {}, toolMode: 0, tools: [{ name: 'lookup', description: 'Lookup records', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }] } as any,
        { report: vi.fn() },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(capturedBody).toMatchObject({
        input: expect.any(Array),
        max_output_tokens: expect.any(Number),
        stream: true,
      });
      expect(capturedBody).not.toHaveProperty('messages');
      expect(capturedBody).not.toHaveProperty('max_tokens');
      expect(capturedBody!.tools).toEqual([
        { type: 'function', name: 'lookup', description: 'Lookup records', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      ]);
      expect(capturedBody!.tools).not.toEqual([
        { type: 'function', function: { name: 'lookup', description: 'Lookup records', parameters: { type: 'object', properties: { q: { type: 'string' } } } } },
      ]);
      expect((capturedBody!.tools as any[])[0]).not.toHaveProperty('function');
    });

    it('uses an empty object schema when a VS Code tool has no inputSchema', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      let capturedBody: ResponsesRequestBody | undefined;
      vi.mocked(client.streamResponse).mockImplementation(async function* (_ep, _key, body) {
        capturedBody = body;
        yield { type: 'completed' };
      });

      await provider.provideLanguageModelChatResponse(
        model,
        [],
        { modelOptions: {}, toolMode: 0, tools: [{ name: 'ping', description: 'Ping' }] } as any,
        { report: vi.fn() },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(capturedBody!.tools).toEqual([
        { type: 'function', name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } },
      ]);
      expect(capturedBody!.tools).not.toEqual([
        { type: 'function', function: { name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } } },
      ]);
      expect((capturedBody!.tools as any[])[0]).not.toHaveProperty('function');
    });

    it('retrieves API key via modelStore.getApiKey', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      vi.mocked(client.streamResponse).mockImplementation(async function* () {
        yield { type: 'completed' };
      });

      await provider.provideLanguageModelChatResponse(
        model,
        [],
        { modelOptions: {}, toolMode: 0 } as any,
        { report: vi.fn() },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(store.getApiKey).toHaveBeenCalledWith('key.gpt-4');
    });

    it('sends sanitized suspicious-output cap as max_output_tokens', async () => {
      const def: ModelDefinition = {
        ...baseModelDef(),
        id: 'litellm/kimi-k2.6',
        name: 'kimi-k2.6',
        modelId: 'kimi-k2.6',
        maxInputTokens: 262144,
        maxOutputTokens: 8192,
      };
      vi.mocked(store.readModels).mockReturnValue([def]);
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      let capturedBody: ResponsesRequestBody | undefined;
      vi.mocked(client.streamResponse).mockImplementation(async function* (_ep, _key, body) {
        capturedBody = body;
        yield { type: 'completed' };
      });

      await provider.provideLanguageModelChatResponse(
        model,
        [{ role: 'user', content: [{ value: 'hello' }] }] as any,
        { modelOptions: {}, toolMode: 0 } as any,
        { report: vi.fn() },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(capturedBody!.max_output_tokens).toBe(8192);
    });

    it('caps max_output_tokens to the remaining input context', async () => {
      const def: ModelDefinition = {
        ...baseModelDef(),
        maxInputTokens: 5000,
        maxOutputTokens: 4500,
      };
      vi.mocked(store.readModels).mockReturnValue([def]);
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      let capturedBody: ResponsesRequestBody | undefined;
      vi.mocked(client.streamResponse).mockImplementation(async function* (_ep, _key, body) {
        capturedBody = body;
        yield { type: 'completed' };
      });

      await provider.provideLanguageModelChatResponse(
        model,
        [],
        { modelOptions: {}, toolMode: 0 } as any,
        { report: vi.fn() },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(capturedBody!.max_output_tokens).toBe(4486);
    });

    it('throws InputLengthExceeded before HTTP when request leaves no output budget', async () => {
      const def: ModelDefinition = {
        ...baseModelDef(),
        maxInputTokens: 520,
        maxOutputTokens: 100,
      };
      vi.mocked(store.readModels).mockReturnValue([def]);
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      await expect(
        provider.provideLanguageModelChatResponse(
          model,
          [{ role: 'user', content: [{ value: 'hello world' }] }] as any,
          { modelOptions: {}, toolMode: 0 } as any,
          { report: vi.fn() },
          { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
        ),
      ).rejects.toMatchObject({ code: 'InputLengthExceeded' });
      expect(client.streamResponse).not.toHaveBeenCalled();
    });

    it('throws before HTTP when token estimation fails', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];
      encodeMock.mockImplementationOnce(() => { throw new Error('tokenizer unavailable'); });

      await expect(
        provider.provideLanguageModelChatResponse(
          model,
          [{ role: 'user', content: [{ value: 'hello' }] }] as any,
          { modelOptions: {}, toolMode: 0 } as any,
          { report: vi.fn() },
          { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
        ),
      ).rejects.toMatchObject({ code: 'InvalidConfiguration' });
      expect(client.streamResponse).not.toHaveBeenCalled();
    });

    it('does not retry without tools when Responses rejects the tool schema', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];
      vi.mocked(client.streamResponse).mockRejectedValueOnce(new Error('tool schema rejected'));

      await expect(
        provider.provideLanguageModelChatResponse(
          model,
          [],
          { modelOptions: {}, toolMode: 0, tools: [{ name: 'bad_tool', description: 'bad', inputSchema: { type: 'object' } }] } as any,
          { report: vi.fn() },
          { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
        ),
      ).rejects.toThrow('tool schema rejected');
      expect(client.streamResponse).toHaveBeenCalledTimes(1);
      expect(client.streamChatCompletions).not.toHaveBeenCalled();
    });
  });

  // ========================================================================
  // provideLanguageModelChatResponse — streaming
  // ========================================================================
  describe('provideLanguageModelChatResponse streaming', () => {
    it('reports LanguageModelTextPart for each output_text.delta', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      vi.mocked(client.streamResponse).mockImplementation(async function* () {
        yield { type: 'output_text.delta', delta: 'Hello' };
        yield { type: 'output_text.delta', delta: ' world' };
        yield { type: 'completed' };
      });

      const report = vi.fn();
      await provider.provideLanguageModelChatResponse(
        model,
        [],
        { modelOptions: {}, toolMode: 0 } as any,
        { report },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      const textParts = report.mock.calls
        .map((c) => c[0])
        .filter((p) => p instanceof vscode.LanguageModelTextPart);
      expect(textParts).toHaveLength(2);
      expect(textParts[0].value).toBe('Hello');
      expect(textParts[1].value).toBe(' world');
    });

    it('buffers reasoning deltas and prepends formatted summary before first text chunk', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      vi.mocked(client.streamResponse).mockImplementation(async function* () {
        yield { type: 'output_reasoning.delta', delta: 'Step 1' };
        yield { type: 'output_reasoning.delta', delta: ' -> Step 2' };
        yield { type: 'output_text.delta', delta: 'Final answer' };
        yield { type: 'completed' };
      });

      const report = vi.fn();
      await provider.provideLanguageModelChatResponse(
        model,
        [],
        { modelOptions: {}, toolMode: 0 } as any,
        { report },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      const calls = report.mock.calls.map((c) => c[0]);
      // First call: ThinkingPart with reasoning
      expect(calls[0]).toBeInstanceOf(vscode.LanguageModelThinkingPart);
      expect((calls[0] as any).value).toContain('Step 1');
      expect((calls[0] as any).value).toContain('Step 2');
      // Second call: TextPart with final answer
      expect(calls[1]).toBeInstanceOf(vscode.LanguageModelTextPart);
      expect((calls[1] as any).value).toBe('Final answer');
    });

    it('emits reasoning summary as first chunk when no text follows', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      vi.mocked(client.streamResponse).mockImplementation(async function* () {
        yield { type: 'output_reasoning.delta', delta: 'Thinking...' };
        yield { type: 'completed' };
      });

      const report = vi.fn();
      await provider.provideLanguageModelChatResponse(
        model,
        [],
        { modelOptions: {}, toolMode: 0 } as any,
        { report },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      const calls = report.mock.calls.map((c) => c[0]);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toBeInstanceOf(vscode.LanguageModelThinkingPart);
      expect((calls[0] as any).value).toContain('Thinking...');
    });

    it('buffers partial function_call arguments and emits LanguageModelToolCallPart on output_item.done', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      vi.mocked(client.streamResponse).mockImplementation(async function* () {
        yield { type: 'output_item.delta', item: { type: 'function_call', call_id: 'call_1', name: 'my_tool', arguments: '{"a":' } };
        yield { type: 'output_item.delta', item: { type: 'function_call', call_id: 'call_1', name: 'my_tool', arguments: '1}' } };
        yield { type: 'output_item.done', item: { type: 'function_call', call_id: 'call_1', name: 'my_tool', arguments: '{"a":1}' } };
        yield { type: 'completed' };
      });

      const report = vi.fn();
      await provider.provideLanguageModelChatResponse(
        model,
        [],
        { modelOptions: {}, toolMode: 0 } as any,
        { report },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      const toolCalls = report.mock.calls
        .map((c) => c[0])
        .filter((p) => p instanceof vscode.LanguageModelToolCallPart);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].callId).toBe('call_1');
      expect(toolCalls[0].name).toBe('my_tool');
      expect(toolCalls[0].input).toEqual({ a: 1 });
    });
  });

  // ========================================================================
  // provideLanguageModelChatResponse — cancellation & abort
  // ========================================================================
  describe('provideLanguageModelChatResponse cancellation', () => {
    it('aborts the HTTP request when CancellationToken fires', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      let capturedSignal: AbortSignal | undefined;
      vi.mocked(client.streamResponse).mockImplementation(async function* (_ep, _key, _body, signal) {
        capturedSignal = signal;
        yield { type: 'output_text.delta', delta: 'x' };
        yield { type: 'completed' };
      });

      const cts = new vscode.CancellationTokenSource();
      const report = vi.fn();

      const promise = provider.provideLanguageModelChatResponse(
        model,
        [],
        { modelOptions: {}, toolMode: 0 } as any,
        { report },
        cts.token as any,
      );

      cts.cancel();
      await promise;

      expect(capturedSignal).toBeDefined();
      expect(capturedSignal!.aborted).toBe(true);
    });

    it('disposes the abort listener when stream completes', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      vi.mocked(client.streamResponse).mockImplementation(async function* () {
        yield { type: 'completed' };
      });

      const disposeSpy = vi.fn();
      const token = {
        isCancellationRequested: false,
        onCancellationRequested: () => ({ dispose: disposeSpy }),
      };

      await provider.provideLanguageModelChatResponse(
        model,
        [],
        { modelOptions: {}, toolMode: 0 } as any,
        { report: vi.fn() },
        token as any,
      );

      expect(disposeSpy).toHaveBeenCalled();
    });

    it('disposes the abort listener when stream errors', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      vi.mocked(client.streamResponse).mockImplementation(async function* () {
        throw new Error('network failure');
      });

      const disposeSpy = vi.fn();
      const token = {
        isCancellationRequested: false,
        onCancellationRequested: () => ({ dispose: disposeSpy }),
      };

      await expect(
        provider.provideLanguageModelChatResponse(
          model,
          [],
          { modelOptions: {}, toolMode: 0 } as any,
          { report: vi.fn() },
          token as any,
        ),
      ).rejects.toThrow();

      expect(disposeSpy).toHaveBeenCalled();
    });
  });

  // ========================================================================
  // provideLanguageModelChatResponse — error redaction
  // ========================================================================
  describe('provideLanguageModelChatResponse error redaction', () => {
    it('redacts API keys from error messages', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      vi.mocked(store.getApiKey).mockResolvedValue('sk-live-abc123');
      vi.mocked(client.streamResponse).mockImplementation(async function* () {
        const err = new Error('Request failed with key sk-live-abc123');
        throw err;
      });

      try {
        await provider.provideLanguageModelChatResponse(
          model,
          [],
          { modelOptions: {}, toolMode: 0 } as any,
          { report: vi.fn() },
          { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
        );
      } catch (e: any) {
        expect(e.message).not.toContain('sk-live-abc123');
        expect(e.message).toContain('***');
      }
    });

    it('surfaces Responses endpoint 404 diagnostics from request time', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      vi.mocked(client.streamResponse).mockRejectedValueOnce(
        new Error('The /v1/responses endpoint is unavailable or the model route is missing.'),
      );

      await expect(
        provider.provideLanguageModelChatResponse(
          model,
          [],
          { modelOptions: {}, toolMode: 0 } as any,
          { report: vi.fn() },
          { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
        ),
      ).rejects.toThrow('/v1/responses endpoint is unavailable');
    });
  });

  // ========================================================================
  // provideTokenCount
  // ========================================================================
  describe('provideTokenCount', () => {
    it('returns a non-negative number for plain text', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      const count = await provider.provideTokenCount(
        model,
        'Hello world',
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(typeof count).toBe('number');
      expect(count).toBeGreaterThanOrEqual(0);
    });

    it('returns a non-negative number for a chat message', async () => {
      const infos = await provider.provideLanguageModelChatInformation(
        { silent: true } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );
      const model = infos[0];

      const count = await provider.provideTokenCount(
        model,
        { role: 'user', content: [{ value: 'Hello' }], name: undefined } as any,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as any,
      );

      expect(typeof count).toBe('number');
      expect(count).toBeGreaterThanOrEqual(0);
    });
  });
});
