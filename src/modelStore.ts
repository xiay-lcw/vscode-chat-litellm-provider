import * as vscode from 'vscode';
import { resolveModelInfo } from './modelResolver';
import { validateHttpsEndpoint } from './utils';

/** VS Code configuration key constants (short names for getConfiguration('litellm-provider')). */
const CONFIG_KEYS = {
  SCHEMA_VERSION: 'schemaVersion',
  SERVER_ENDPOINT: 'serverEndpoint',
  SERVER_API_KEY_SECRET_ID: 'serverApiKeySecretId',
  MODELS_LEGACY: 'models',
} as const;

const PROVIDER_MODEL_ID_PREFIX = 'litellm/';

function toProviderModelId(modelId: string): string {
  return modelId.startsWith(PROVIDER_MODEL_ID_PREFIX) ? modelId : `${PROVIDER_MODEL_ID_PREFIX}${modelId}`;
}

export interface ModelDefinition {
  id: string;
  name: string;
  endpoint: string;
  modelId: string;
  apiKeySecretId: string;
  maxInputTokens: number;
  maxOutputTokens: number;
  capabilities: {
    imageInput?: boolean;
    toolCalling?: boolean | number;
  };
  reasoning?: {
    supported: boolean;
    efforts?: ('low' | 'medium' | 'high')[];
  };
}

export interface ServerConfig {
  endpoint: string;
  apiKeySecretId: string;
}

export class ModelStore {
  readonly onDidChange: vscode.Event<void>;
  private readonly _onDidChange: vscode.EventEmitter<void>;
  private readonly _context: vscode.ExtensionContext;
  private readonly _log: vscode.LogOutputChannel;
  private _models: ModelDefinition[] = [];
  private _serverConfig: ServerConfig | undefined;
  private _initialized: boolean = false;

  constructor(
    context: vscode.ExtensionContext,
    log: vscode.LogOutputChannel,
  ) {
    this._context = context;
    this._log = log;
    this._onDidChange = new vscode.EventEmitter<void>();
    this.onDidChange = this._onDidChange.event;
  }

  /**
   * Initialize the model store from persisted configuration.
   *
   * Precondition: Must be called once during extension activation.
   *
   * Side Effects: If schemaVersion < 2, performs v1→v2 migration and updates
   * VS Code configuration. This mutates workspace settings.
   *
   * @throws If migration fails or configuration read/write fails.
   */
  async initialize(): Promise<void> {
    const config = vscode.workspace.getConfiguration('litellm-provider');
    const schemaVersion = config.get<number>(CONFIG_KEYS.SCHEMA_VERSION);

    if (schemaVersion === undefined || schemaVersion < 2) {
      // Migrate from v1 (per-model list) to v2 (server-centric)
      try {
        await this._migrateV1ToV2(config);
        await config.update('schemaVersion', 2, true);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this._log.error(`[ModelStore] Migration from v1 to v2 failed: ${message}`);
        throw new Error(`Configuration migration failed: ${message}`);
      }
    }

    const endpoint = config.get<string>(CONFIG_KEYS.SERVER_ENDPOINT, '');
    const secretId = config.get<string>(CONFIG_KEYS.SERVER_API_KEY_SECRET_ID, '');

    if (endpoint) {
      const expectedSecretId = this._deriveSecretId(endpoint);

      if (secretId && secretId !== expectedSecretId) {
        // Endpoint was changed in settings.json — migrate the API key to the new secret ID
        this._log.info(`[ModelStore] Endpoint changed: migrating API key from ${secretId} to ${expectedSecretId}`);
        const existingKey = await this._context.secrets.get(secretId);
        if (existingKey) {
          await this._context.secrets.store(expectedSecretId, existingKey);
          await this._context.secrets.delete(secretId);
        }
        await config.update(CONFIG_KEYS.SERVER_API_KEY_SECRET_ID, expectedSecretId, true);
        this._serverConfig = { endpoint, apiKeySecretId: expectedSecretId };
      } else if (secretId) {
        this._serverConfig = { endpoint, apiKeySecretId: secretId };
      }
      // If no secretId at all, server is partially configured (no key yet)
    }

    this._initialized = true;
  }

  /** Returns the current server configuration, if any. */
  getServerConfig(): ServerConfig | undefined {
    return this._serverConfig;
  }

  /** Returns the API key for the configured server. */
  async getServerApiKey(): Promise<string | undefined> {
    if (!this._serverConfig) {
      return undefined;
    }
    return this._context.secrets.get(this._serverConfig.apiKeySecretId);
  }

  /**
   * Set or update the LiteLLM server configuration.
   * This replaces any previously stored server config and models.
   */
  async setServerConfig(endpoint: string, apiKey: string): Promise<void> {
    validateHttpsEndpoint(endpoint);

    const secretId = this._deriveSecretId(endpoint);
    const config = vscode.workspace.getConfiguration('litellm-provider');

    // Persist settings first so the secret is never orphaned
    try {
      await config.update(CONFIG_KEYS.SERVER_ENDPOINT, endpoint, true);
      await config.update(CONFIG_KEYS.SERVER_API_KEY_SECRET_ID, secretId, true);
      // Clear any stale per-model list from v1
      await config.update(CONFIG_KEYS.MODELS_LEGACY, undefined, true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this._log.error(`[ModelStore] Failed to update configuration: ${message}`);
      throw new Error(`Failed to save server configuration: ${message}`);
    }

    // Only store the secret after settings succeeded
    try {
      await this._context.secrets.store(secretId, apiKey);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this._log.error(`[ModelStore] Failed to store API key secret: ${message}`);
      // Attempt rollback
      try {
        await config.update(CONFIG_KEYS.SERVER_ENDPOINT, undefined, true);
        await config.update(CONFIG_KEYS.SERVER_API_KEY_SECRET_ID, undefined, true);
      } catch (rollbackErr) {
        this._log.error(`[ModelStore] Failed to rollback settings after secret store failure: ${rollbackErr}`);
      }
      throw new Error(`Failed to store API key: ${message}`);
    }

    this._serverConfig = { endpoint, apiKeySecretId: secretId };
    this._onDidChange.fire();
  }

  /** Clear the server configuration and all discovered models. */
  async clearServerConfig(): Promise<void> {
    const config = vscode.workspace.getConfiguration('litellm-provider');
    try {
      await config.update(CONFIG_KEYS.SERVER_ENDPOINT, undefined, true);
      await config.update(CONFIG_KEYS.SERVER_API_KEY_SECRET_ID, undefined, true);
      await config.update(CONFIG_KEYS.MODELS_LEGACY, undefined, true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this._log.error(`[ModelStore] Failed to clear configuration: ${message}`);
      throw new Error(`Failed to clear configuration: ${message}`);
    }

    if (this._serverConfig) {
      try {
        await this._context.secrets.delete(this._serverConfig.apiKeySecretId);
      } catch (err) {
        this._log.error(`[ModelStore] Failed to delete server API key secret: ${err}`);
      }
    }

    this._serverConfig = undefined;
    this._models = [];
    this._onDidChange.fire();
  }

  /**
   * Populate the model list from a LiteLLM /v1/models response.
   * Each entry is enriched with known capabilities via the resolver.
   * LiteLLM metadata (max tokens, vision, function calling) is merged and
   * takes precedence over the built-in database.
   */
  async populateModelsFromDiscovery(
    rawModels: Array<{
      id: string;
      name?: string;
      maxInputTokens?: number;
      maxOutputTokens?: number;
      supportsVision?: boolean;
      supportsFunctionCalling?: boolean;
      mode?: string;
      source?: string;
    }>,
  ): Promise<void> {
    if (!this._serverConfig) {
      throw new Error('Server config must be set before populating models');
    }

    const defs: ModelDefinition[] = rawModels.map((raw) => {
      const resolved = resolveModelInfo(raw.id, {
        maxInputTokens: raw.maxInputTokens,
        maxOutputTokens: raw.maxOutputTokens,
        supportsVision: raw.supportsVision,
        supportsFunctionCalling: raw.supportsFunctionCalling,
        mode: raw.mode,
        source: raw.source,
      });
      this._log.info(`[ModelStore] Resolved ${raw.id}: input=${resolved.maxInputTokens}, output=${resolved.maxOutputTokens}, vision=${resolved.capabilities.imageInput}, tools=${resolved.capabilities.toolCalling}`);
      const displayName = raw.name && raw.name !== raw.id ? raw.name : resolved.name;
      return {
        id: toProviderModelId(raw.id),
        name: displayName,
        endpoint: this._serverConfig!.endpoint,
        modelId: raw.id,
        apiKeySecretId: this._serverConfig!.apiKeySecretId,
        maxInputTokens: resolved.maxInputTokens,
        maxOutputTokens: resolved.maxOutputTokens,
        capabilities: resolved.capabilities,
        ...(resolved.reasoning && { reasoning: resolved.reasoning }),
      };
    });

    this._models = defs;
    this._log.info(`[ModelStore] Firing onDidChange with ${defs.length} model(s)`);
    this._onDidChange.fire();
  }

  readModels(): ModelDefinition[] {
    if (!this._initialized) {
      this._log.warn('[ModelStore] readModels called before initialize');
      return [];
    }
    return [...this._models];
  }

  /** Manually fire the onDidChange event to force VS Code to re-query. */
  fireChange(): void {
    this._log.info('[ModelStore] Manually firing onDidChange');
    this._onDidChange.fire();
  }

  // ── Legacy helpers (kept for backward compat, mostly no-ops in v2) ──

  async getApiKey(secretId: string): Promise<string | undefined> {
    return this._context.secrets.get(secretId);
  }

  async setApiKey(id: string, apiKey: string): Promise<string> {
    const secretId = `litellm-provider.apiKey.${id}`;
    await this._context.secrets.store(secretId, apiKey);
    return secretId;
  }

  // ── Private ──

  private async _migrateV1ToV2(config: vscode.WorkspaceConfiguration): Promise<void> {
    const rawModels = config.get<unknown[]>(CONFIG_KEYS.MODELS_LEGACY, []);
    if (!Array.isArray(rawModels) || rawModels.length === 0) {
      return;
    }

    // Attempt to infer a single server endpoint from the first model
    const first = rawModels[0] as Record<string, unknown>;
    const endpoint = typeof first.endpoint === 'string' ? first.endpoint : '';
    const apiKeySecretId = typeof first.apiKeySecretId === 'string' ? first.apiKeySecretId : '';

    if (endpoint && apiKeySecretId) {
      await config.update(CONFIG_KEYS.SERVER_ENDPOINT, endpoint, true);
      await config.update(CONFIG_KEYS.SERVER_API_KEY_SECRET_ID, apiKeySecretId, true);
      this._log.info('[ModelStore] Migrated v1 model list to v2 server config');
    }
  }

  /** Derive a unique secret storage key from the endpoint URL. */
  private _deriveSecretId(endpoint: string): string {
    // Simple hash to avoid special characters in secret IDs
    let hash = 0;
    for (let i = 0; i < endpoint.length; i++) {
      const char = endpoint.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash |= 0;
    }
    return `litellm-provider.apiKey.${Math.abs(hash)}`;
  }
}
