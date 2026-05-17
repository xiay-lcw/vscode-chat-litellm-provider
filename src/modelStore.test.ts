import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as vscode from 'vscode';
import { ModelStore } from './modelStore';

// Mock vscode module
vi.mock('vscode', () => {
  const EventEmitter = class<T = void> {
    private _listeners: Array<(e: T) => void> = [];
    event = (listener: (e: T) => any, thisArgs?: any, disposables?: any[]): any => {
      const wrapped = thisArgs ? listener.bind(thisArgs) : listener;
      this._listeners.push(wrapped);
      const disposable = { dispose: () => { this._listeners = this._listeners.filter(l => l !== wrapped); } };
      if (disposables) disposables.push(disposable);
      return disposable;
    };
    fire = (e: T) => { this._listeners.forEach(l => l(e)); };
    dispose = () => { this._listeners = []; };
  };

  return {
    EventEmitter,
    workspace: {
      getConfiguration: vi.fn(),
    },
  };
});

// ─── Helpers ────────────────────────────────────────────────────────────────

function createMockContext(): vscode.ExtensionContext {
  const secretsStore = new Map<string, string>();
  return {
    secrets: {
      store: vi.fn(async (key: string, value: string) => { secretsStore.set(key, value); }),
      get: vi.fn(async (key: string) => secretsStore.get(key)),
      delete: vi.fn(async (key: string) => { secretsStore.delete(key); }),
    },
    globalStorageUri: { fsPath: '/tmp/storage' } as vscode.Uri,
    globalState: { get: vi.fn(), update: vi.fn() } as any,
    subscriptions: [],
  } as unknown as vscode.ExtensionContext;
}

function createMockLog(): vscode.LogOutputChannel {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    append: vi.fn(),
    appendLine: vi.fn(),
    replace: vi.fn(),
    clear: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    dispose: vi.fn(),
    onDidChangeLogLevel: vi.fn(),
    name: 'test',
  } as unknown as vscode.LogOutputChannel;
}

function createMockConfig(overrides: {
  serverEndpoint?: string;
  serverApiKeySecretId?: string;
  schemaVersion?: number;
  models?: unknown[];
} = {}) {
  const state = { ...overrides };
  const normalizeKey = (section: string): string => section.replace(/^litellm-provider\./, '');
  return {
    get: vi.fn((section: string) => {
      const key = normalizeKey(section);
      if (key === 'serverEndpoint') return state.serverEndpoint ?? '';
      if (key === 'serverApiKeySecretId') return state.serverApiKeySecretId ?? '';
      if (key === 'schemaVersion') return state.schemaVersion;
      if (key === 'models') return state.models ?? [];
      return undefined;
    }),
    update: vi.fn(async (section: string, value: any, _global: boolean) => {
      const key = normalizeKey(section);
      (state as any)[key] = value;
    }),
  };
}

// ─── Test Suite ─────────────────────────────────────────────────────────────

describe('ModelStore', () => {
  let store: ModelStore;
  let mockContext: vscode.ExtensionContext;
  let mockLog: vscode.LogOutputChannel;
  let mockConfig: ReturnType<typeof createMockConfig>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockContext = createMockContext();
    mockLog = createMockLog();
    mockConfig = createMockConfig();
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(mockConfig as any);
    store = new ModelStore(mockContext, mockLog);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Constructor ──────────────────────────────────────────────────────────

  describe('constructor', () => {
    it('creates an instance with onDidChange event', () => {
      expect(store).toBeDefined();
      expect(store.onDidChange).toBeDefined();
      expect(typeof store.onDidChange).toBe('function');
    });
  });

  // ── initialize ───────────────────────────────────────────────────────────

  describe('initialize', () => {
    it('loads server config from settings when present', async () => {
      mockConfig = createMockConfig({
        serverEndpoint: 'https://api.example.com',
        serverApiKeySecretId: 'litellm-provider.apiKey.379580806',
        schemaVersion: 2,
      });
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(mockConfig as any);

      await store.initialize();
      expect(store.getServerConfig()).toEqual({
        endpoint: 'https://api.example.com',
        apiKeySecretId: 'litellm-provider.apiKey.379580806',
      });
    });

    it('completes with no server config when settings are empty', async () => {
      mockConfig = createMockConfig({ schemaVersion: 2 });
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(mockConfig as any);

      await store.initialize();
      expect(store.getServerConfig()).toBeUndefined();
    });

    it('migrates v1 to v2 when schemaVersion is missing', async () => {
      mockConfig = createMockConfig({
        schemaVersion: undefined,
        models: [
          {
            id: 'legacy-1',
            endpoint: 'https://legacy.example.com',
            apiKeySecretId: 'key-1',
            maxInputTokens: 4096,
            maxOutputTokens: 1024,
          },
        ],
      });
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(mockConfig as any);

      await store.initialize();
      expect(mockConfig.update).toHaveBeenCalledWith('schemaVersion', 2, true);
      expect(mockConfig.update).toHaveBeenCalledWith('serverEndpoint', 'https://legacy.example.com', true);
      expect(mockConfig.update).toHaveBeenCalledWith('serverApiKeySecretId', 'key-1', true);
    });

    it('does not fire onDidChange during initialization', async () => {
      mockConfig = createMockConfig({ schemaVersion: 2 });
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(mockConfig as any);

      let eventFired = false;
      store.onDidChange(() => { eventFired = true; });

      await store.initialize();
      expect(eventFired).toBe(false);
    });
  });

  // ── readModels ───────────────────────────────────────────────────────────

  describe('readModels', () => {
    it('returns empty array and logs warning when called before initialize', () => {
      const result = store.readModels();
      expect(result).toEqual([]);
      expect(mockLog.warn).toHaveBeenCalled();
    });

    it('returns empty array when no models have been populated', async () => {
      mockConfig = createMockConfig({ schemaVersion: 2 });
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(mockConfig as any);
      await store.initialize();
      expect(store.readModels()).toEqual([]);
    });
  });

  // ── setServerConfig ──────────────────────────────────────────────────────

  describe('setServerConfig', () => {
    beforeEach(async () => {
      mockConfig = createMockConfig({ schemaVersion: 2 });
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(mockConfig as any);
      await store.initialize();
    });

    it('stores endpoint and api key secret, fires onDidChange', async () => {
      let eventFired = false;
      store.onDidChange(() => { eventFired = true; });

      await store.setServerConfig('https://api.example.com', 'sk-secret');

      expect(store.getServerConfig()).toEqual({
        endpoint: 'https://api.example.com',
        apiKeySecretId: 'litellm-provider.apiKey.379580806',
      });
      expect(eventFired).toBe(true);
      expect(mockContext.secrets.store).toHaveBeenCalledWith('litellm-provider.apiKey.379580806', 'sk-secret');
    });

    it('rejects non-https endpoints for remote hosts', async () => {
      await expect(store.setServerConfig('http://insecure.com', 'key')).rejects.toThrow('HTTPS');
    });

    it('accepts http://localhost endpoints', async () => {
      let eventFired = false;
      store.onDidChange(() => { eventFired = true; });

      await store.setServerConfig('http://localhost:4000', 'sk-secret');

      expect(store.getServerConfig()).toEqual({
        endpoint: 'http://localhost:4000',
        apiKeySecretId: 'litellm-provider.apiKey.1859907477',
      });
      expect(eventFired).toBe(true);
    });

    it('accepts http://127.0.0.1 endpoints', async () => {
      await store.setServerConfig('http://127.0.0.1:4000', 'sk-secret');
      expect(store.getServerConfig()?.endpoint).toBe('http://127.0.0.1:4000');
    });

    it('clears stale per-model list from settings', async () => {
      await store.setServerConfig('https://api.example.com', 'sk-secret');
      expect(mockConfig.update).toHaveBeenCalledWith('models', undefined, true);
    });
  });

  // ── getServerApiKey ──────────────────────────────────────────────────────

  describe('getServerApiKey', () => {
    it('returns undefined when no server config is set', async () => {
      mockConfig = createMockConfig({ schemaVersion: 2 });
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(mockConfig as any);
      await store.initialize();

      const result = await store.getServerApiKey();
      expect(result).toBeUndefined();
    });

    it('returns the stored API key', async () => {
      mockConfig = createMockConfig({
        schemaVersion: 2,
        serverEndpoint: 'https://api.example.com',
        serverApiKeySecretId: 'litellm-provider.apiKey.379580806',
      });
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(mockConfig as any);
      await mockContext.secrets.store('litellm-provider.apiKey.379580806', 'sk-test');
      await store.initialize();

      const result = await store.getServerApiKey();
      expect(result).toBe('sk-test');
    });
  });

  // ── clearServerConfig ────────────────────────────────────────────────────

  describe('clearServerConfig', () => {
    beforeEach(async () => {
      mockConfig = createMockConfig({ schemaVersion: 2 });
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(mockConfig as any);
      await store.initialize();
      await store.setServerConfig('https://api.example.com', 'sk-secret');
      await store.populateModelsFromDiscovery([
        { id: 'gpt-4', name: 'GPT-4' },
      ]);
    });

    it('removes server config, models, and secret, fires onDidChange', async () => {
      let eventFired = false;
      store.onDidChange(() => { eventFired = true; });

      await store.clearServerConfig();

      expect(store.getServerConfig()).toBeUndefined();
      expect(store.readModels()).toEqual([]);
      expect(mockContext.secrets.delete).toHaveBeenCalledWith('litellm-provider.apiKey.379580806');
      expect(eventFired).toBe(true);
    });

    it('completes even if secret deletion fails', async () => {
      vi.mocked(mockContext.secrets.delete).mockRejectedValue(new Error('Delete failed'));

      await store.clearServerConfig();
      expect(store.getServerConfig()).toBeUndefined();
      expect(mockLog.error).toHaveBeenCalled();
    });
  });

  // ── populateModelsFromDiscovery ──────────────────────────────────────────

  describe('populateModelsFromDiscovery', () => {
    beforeEach(async () => {
      mockConfig = createMockConfig({ schemaVersion: 2 });
      vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(mockConfig as any);
      await store.initialize();
      await store.setServerConfig('https://api.example.com', 'sk-secret');
    });

    it('populates models from raw discovery data and fires onDidChange', async () => {
      let eventFired = false;
      store.onDidChange(() => { eventFired = true; });

      await store.populateModelsFromDiscovery([
        { id: 'gpt-4o', name: 'GPT-4o' },
        { id: 'claude-3-sonnet', name: 'Claude 3 Sonnet' },
      ]);

      const models = store.readModels();
      expect(models).toHaveLength(2);
      expect(models[0].id).toBe('litellm/gpt-4o');
      expect(models[0].modelId).toBe('gpt-4o');
      expect(models[0].endpoint).toBe('https://api.example.com');
      expect(models[0].apiKeySecretId).toBe('litellm-provider.apiKey.379580806');
      expect(eventFired).toBe(true);
    });

    it('does not double-prefix discovered provider ids', async () => {
      await store.populateModelsFromDiscovery([{ id: 'litellm/already-prefixed' }]);
      const models = store.readModels();
      expect(models[0].id).toBe('litellm/already-prefixed');
      expect(models[0].modelId).toBe('litellm/already-prefixed');
    });

    it('uses LiteLLM discovery metadata for model capabilities', async () => {
      await store.populateModelsFromDiscovery([
        {
          id: 'gpt-4o',
          maxInputTokens: 128000,
          maxOutputTokens: 64000,
          supportsVision: true,
          supportsFunctionCalling: true,
        },
      ]);
      const models = store.readModels();
      expect(models[0].capabilities.imageInput).toBe(true);
      expect(models[0].capabilities.toolCalling).toBe(true);
      expect(models[0].maxInputTokens).toBe(128000);
      expect(models[0].maxOutputTokens).toBe(64000);
    });

    it('advertises derived maxOutputTokens when discovery output cap looks like context', async () => {
      await store.populateModelsFromDiscovery([
        {
          id: 'kimi-k2.6',
          maxInputTokens: 262144,
          maxOutputTokens: 262144,
        },
      ]);

      const models = store.readModels();
      expect(models[0].maxInputTokens).toBe(262144);
      expect(models[0].maxOutputTokens).toBe(8192);
    });

    it('does not infer capabilities from hardcoded model ids when LiteLLM metadata is missing', async () => {
      await store.populateModelsFromDiscovery([{ id: 'gpt-4o' }]);
      const models = store.readModels();
      expect(models[0].capabilities.imageInput).toBeUndefined();
      expect(models[0].capabilities.toolCalling).toBeUndefined();
    });

    it('falls back to defaults for unknown models', async () => {
      await store.populateModelsFromDiscovery([{ id: 'custom-unknown-model' }]);
      const models = store.readModels();
      expect(models[0].name).toBe('Custom Unknown Model');
      expect(models[0].maxInputTokens).toBe(128000);
    });

    it('formats discovered model names with explicit source labels', async () => {
      await store.populateModelsFromDiscovery([{ id: 'kimi-k2.6', source: 'Cloudflare' }]);
      const models = store.readModels();
      expect(models[0].name).toBe('Kimi K2.6 (Cloudflare)');
    });

    it('uses resolved display names when discovery name only repeats the model id', async () => {
      await store.populateModelsFromDiscovery([{ id: 'kimi-k2.6', name: 'kimi-k2.6', source: 'Cloudflare' }]);
      const models = store.readModels();
      expect(models[0].name).toBe('Kimi K2.6 (Cloudflare)');
    });

    it('preserves explicit custom discovery names', async () => {
      await store.populateModelsFromDiscovery([{ id: 'kimi-k2.6', name: 'Kimi Custom Label', source: 'Cloudflare' }]);
      const models = store.readModels();
      expect(models[0].name).toBe('Kimi Custom Label');
    });

    it('infers OpenRouter Free source labels from free model ids', async () => {
      await store.populateModelsFromDiscovery([{ id: 'qwen3-coder_free' }]);
      const models = store.readModels();
      expect(models[0].name).toBe('Qwen3 Coder (OpenRouter Free)');
    });

    it('throws when server config is not set', async () => {
      await store.clearServerConfig();
      await expect(store.populateModelsFromDiscovery([{ id: 'x' }])).rejects.toThrow('Server config must be set');
    });
  });

  // ── getApiKey / setApiKey (legacy helpers) ───────────────────────────────

  describe('getApiKey', () => {
    it('returns the stored key for a valid secretId', async () => {
      await mockContext.secrets.store('secret-1', 'my-api-key');
      const result = await store.getApiKey('secret-1');
      expect(result).toBe('my-api-key');
    });

    it('returns undefined for a missing secretId', async () => {
      const result = await store.getApiKey('nonexistent');
      expect(result).toBeUndefined();
    });
  });

  describe('setApiKey', () => {
    it('stores raw key in ExtensionContext.secrets with deterministic key', async () => {
      const secretId = await store.setApiKey('model-1', 'raw-key');
      expect(secretId).toBe('litellm-provider.apiKey.model-1');
      expect(mockContext.secrets.store).toHaveBeenCalledWith('litellm-provider.apiKey.model-1', 'raw-key');
    });
  });
});
