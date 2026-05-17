import * as vscode from 'vscode';
import { ModelStore } from './modelStore';
import { ResponsesClient } from './responsesClient';

export class ModelManagerPanel {
  static readonly viewType = 'litellm-provider.modelManager';

  private _panel: vscode.WebviewPanel | undefined;
  private readonly _context: vscode.ExtensionContext;
  private readonly _modelStore: ModelStore;
  private readonly _responsesClient: ResponsesClient;
  private readonly _log: vscode.LogOutputChannel;

  constructor(
    context: vscode.ExtensionContext,
    modelStore: ModelStore,
    responsesClient: ResponsesClient,
    log: vscode.LogOutputChannel,
  ) {
    this._context = context;
    this._modelStore = modelStore;
    this._responsesClient = responsesClient;
    this._log = log;

    // Refresh panel when models change (e.g. after auto-discovery)
    modelStore.onDidChange(() => {
      if (this._panel) {
        this._sendState();
      }
    });
  }

  createOrReveal(): void {
    if (this._panel) {
      try {
        this._panel.reveal(vscode.ViewColumn.One);
        this._sendState();
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        this._log.error(`[ModelManagerPanel] Failed to reveal panel: ${message}`);
        vscode.window.showErrorMessage(`LiteLLM Provider: Model Manager error. ${message}`);
      }
      return;
    }

    try {
      this._panel = vscode.window.createWebviewPanel(
        ModelManagerPanel.viewType,
        'LiteLLM Model Manager',
        vscode.ViewColumn.One,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [],
        },
      );

      this._panel.webview.html = this._buildHtml();

      this._panel.webview.onDidReceiveMessage(
        async (message: unknown) => {
          await this._handleMessage(message);
        },
        undefined,
        this._context.subscriptions,
      );

      this._panel.onDidDispose(
        () => {
          this._panel = undefined;
        },
        undefined,
        this._context.subscriptions,
      );

      this._sendState();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this._log.error(`[ModelManagerPanel] Failed to create webview panel: ${message}`);
      vscode.window.showErrorMessage(`LiteLLM Provider: Could not open Model Manager. ${message}`);
    }
  }

  dispose(): void {
    if (this._panel) {
      this._panel.dispose();
      this._panel = undefined;
    }
  }

  private async _handleMessage(message: unknown): Promise<void> {
    if (!message || typeof message !== 'object') {
      this._log.warn('[ModelManagerPanel] Ignoring malformed message');
      return;
    }

    const msg = message as Record<string, unknown>;
    const type = msg.type;

    try {
      switch (type) {
        case 'configureServer': {
          const endpoint = String(msg.endpoint ?? '').trim();
          const apiKey = String(msg.apiKey ?? '').trim();
          await this._handleConfigureServer(endpoint, apiKey);
          break;
        }
        case 'testConnection': {
          const endpoint = String(msg.endpoint ?? '').trim();
          const apiKey = String(msg.apiKey ?? '').trim();
          await this._handleTestConnection(endpoint, apiKey);
          break;
        }
        case 'clearConfig': {
          await this._handleClearConfig();
          break;
        }
        default:
          this._log.warn(`[ModelManagerPanel] Unknown message type: ${type}`);
      }
    } catch (err) {
      const messageText = err instanceof Error ? err.message : String(err);
      this._postMessage({ type: 'error', message: messageText });
    }
  }

  private async _handleConfigureServer(endpoint: string, apiKey: string): Promise<void> {
    if (!endpoint) {
      throw new Error('Server endpoint is required');
    }
    if (!apiKey) {
      throw new Error('API key is required');
    }

    await this._modelStore.setServerConfig(endpoint, apiKey);

    // Trigger auto-discovery
    const config = this._modelStore.getServerConfig();
    if (config) {
      try {
        const availability = await this._responsesClient.checkApiAvailability(config.endpoint, apiKey);
        if (!availability.modelsAvailable) {
          throw new Error(availability.modelsError ?? '/v1/models is not available');
        }
        if (!availability.responsesAvailable) {
          throw new Error(availability.responsesError ?? '/v1/responses is not available');
        }

        const rawModels = await this._responsesClient.fetchModels(config.endpoint, apiKey);
        await this._modelStore.populateModelsFromDiscovery(rawModels);
        this._postMessage({ type: 'configureSuccess', count: rawModels.length });
      } catch (err) {
        const messageText = err instanceof Error ? err.message : String(err);
        this._postMessage({ type: 'configureError', message: messageText });
      }
    }

    try {
      this._sendState();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this._log.error(`[ModelManagerPanel] _sendState failed after configure: ${message}`);
    }
  }

  private async _handleTestConnection(endpoint: string, apiKey: string): Promise<void> {
    if (!endpoint) {
      throw new Error('Server endpoint is required');
    }
    if (!apiKey) {
      throw new Error('API key is required');
    }

    try {
      const availability = await this._responsesClient.checkApiAvailability(endpoint, apiKey);
      if (availability.modelsAvailable && availability.responsesAvailable) {
        const models = await this._responsesClient.fetchModels(endpoint, apiKey);
        this._postMessage({
          type: 'testResult',
          status: 'success',
          count: models.length,
        });
      } else {
        const errors: string[] = [];
        if (!availability.modelsAvailable && availability.modelsError) {
          errors.push(`/v1/models: ${availability.modelsError}`);
        }
        if (!availability.responsesAvailable && availability.responsesError) {
          errors.push(`/v1/responses: ${availability.responsesError}`);
        }
        this._postMessage({ type: 'testResult', status: 'error', message: errors.join('; ') });
      }
    } catch (err) {
      const messageText = err instanceof Error ? err.message : String(err);
      this._postMessage({ type: 'testResult', status: 'error', message: messageText });
    }
  }

  private async _handleClearConfig(): Promise<void> {
    await this._modelStore.clearServerConfig();
    this._postMessage({ type: 'clearSuccess' });
    try {
      this._sendState();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this._log.error(`[ModelManagerPanel] _sendState failed after clear: ${message}`);
    }
  }

  private _sendState(): void {
    const config = this._modelStore.getServerConfig();
    const models = this._modelStore.readModels();
    this._postMessage({
      type: 'init',
      serverConfigured: !!config,
      endpoint: config?.endpoint ?? '',
      models,
    });
  }

  private _postMessage(message: unknown): void {
    if (this._panel) {
      this._panel.webview.postMessage(message);
    }
  }

  private _buildHtml(): string {
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>LiteLLM Model Manager</title>
<style>
  :root {
    --bg: var(--vscode-editor-background);
    --fg: var(--vscode-editor-foreground);
    --border: var(--vscode-panel-border, #444);
    --button-bg: var(--vscode-button-background);
    --button-fg: var(--vscode-button-foreground);
    --button-hover: var(--vscode-button-hoverBackground);
    --input-bg: var(--vscode-input-background);
    --input-fg: var(--vscode-input-foreground);
    --input-border: var(--vscode-input-border);
    --error-bg: rgba(255,0,0,0.1);
    --error-border: rgba(255,0,0,0.3);
    --success-bg: rgba(0,255,0,0.1);
    --success-border: rgba(0,255,0,0.3);
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: var(--vscode-font-family, system-ui);
    font-size: 13px;
    color: var(--fg);
    background: var(--bg);
    padding: 16px;
    line-height: 1.5;
  }
  h1 { font-size: 18px; margin-bottom: 12px; }
  h2 { font-size: 14px; margin: 16px 0 8px; }
  .section {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 16px;
    margin-bottom: 16px;
    background: rgba(255,255,255,0.02);
  }
  .toolbar { display: flex; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }
  button {
    background: var(--button-bg);
    color: var(--button-fg);
    border: none;
    padding: 6px 14px;
    border-radius: 4px;
    cursor: pointer;
    font-size: 12px;
  }
  button:hover { background: var(--button-hover); }
  button.secondary {
    background: transparent;
    color: var(--fg);
    border: 1px solid var(--border);
  }
  button.secondary:hover { background: rgba(255,255,255,0.05); }
  button.danger { background: #c75450; }
  button.danger:hover { background: #d9736f; }
  .form-group { margin-bottom: 12px; }
  label { display: block; font-size: 12px; margin-bottom: 4px; font-weight: 500; }
  input[type="text"], input[type="password"] {
    width: 100%;
    background: var(--input-bg);
    color: var(--input-fg);
    border: 1px solid var(--input-border);
    padding: 6px 8px;
    border-radius: 4px;
    font-size: 13px;
  }
  .form-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 16px;
  }
  .model-list { display: flex; flex-direction: column; gap: 8px; }
  .model-card {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 12px;
    background: rgba(255,255,255,0.02);
  }
  .model-card-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 8px;
  }
  .model-name { font-weight: 600; font-size: 14px; }
  .model-meta { opacity: 0.7; font-size: 12px; margin-top: 4px; }
  .empty-state {
    text-align: center;
    padding: 40px 20px;
    opacity: 0.5;
  }
  .toast {
    position: fixed;
    top: 16px;
    right: 16px;
    padding: 10px 16px;
    border-radius: 6px;
    font-size: 13px;
    z-index: 200;
    display: none;
    max-width: 300px;
    word-break: break-word;
  }
  .toast.error {
    display: block;
    background: var(--error-bg);
    border: 1px solid var(--error-border);
  }
  .toast.success {
    display: block;
    background: var(--success-bg);
    border: 1px solid var(--success-border);
  }
  .capability-badge {
    display: inline-block;
    padding: 1px 6px;
    border-radius: 3px;
    font-size: 11px;
    background: var(--button-bg);
    color: var(--button-fg);
    margin-right: 4px;
  }
  .test-result { margin-top: 8px; font-size: 12px; }
  .test-result.success { color: #3fb950; }
  .test-result.error { color: #f85149; }
  .hidden { display: none !important; }
</style>
</head>
<body>

<h1>LiteLLM Model Manager</h1>

<div class="section" id="serverSection">
  <h2>Server Configuration</h2>
  <div id="configForm">
    <div class="form-group">
      <label for="inpEndpoint">LiteLLM Endpoint *</label>
      <input type="text" id="inpEndpoint" placeholder="https://litellm.example.com or http://localhost:4000">
    </div>
    <div class="form-group">
      <label for="inpApiKey">API Key (Master Key) *</label>
      <input type="password" id="inpApiKey" placeholder="sk-...">
    </div>
    <div class="form-actions">
      <button id="btnTest" class="secondary">Test Connection</button>
      <button id="btnSave">Save & Discover Models</button>
    </div>
    <div class="test-result" id="testResult"></div>
  </div>
  <div id="configSummary" class="hidden">
    <div class="model-meta">Endpoint: <span id="summaryEndpoint"></span></div>
    <div class="toolbar" style="margin-top: 12px;">
      <button id="btnEdit" class="secondary">Edit</button>
      <button id="btnClear" class="danger">Clear</button>
    </div>
  </div>
</div>

<div class="section">
  <h2>Discovered Models</h2>
  <div id="modelList" class="model-list"></div>
</div>

<div id="toast" class="toast"></div>

<script>
(function() {
  const vscode = acquireVsCodeApi();
  let serverConfigured = false;
  let models = [];

  const elConfigForm = document.getElementById('configForm');
  const elConfigSummary = document.getElementById('configSummary');
  const elSummaryEndpoint = document.getElementById('summaryEndpoint');
  const elModelList = document.getElementById('modelList');
  const elToast = document.getElementById('toast');
  const elTestResult = document.getElementById('testResult');

  const inpEndpoint = document.getElementById('inpEndpoint');
  const inpApiKey = document.getElementById('inpApiKey');

  function showToast(text, isError) {
    elToast.textContent = text;
    elToast.className = 'toast ' + (isError ? 'error' : 'success');
    setTimeout(() => { elToast.className = 'toast'; }, 4000);
  }

  function renderState() {
    if (serverConfigured) {
      elConfigForm.classList.add('hidden');
      elConfigSummary.classList.remove('hidden');
    } else {
      elConfigForm.classList.remove('hidden');
      elConfigSummary.classList.add('hidden');
    }

    if (models.length === 0) {
      elModelList.innerHTML = '<div class="empty-state">No models discovered yet. Configure a server to auto-discover models.</div>';
      return;
    }

    elModelList.innerHTML = models.map(m => {
      const caps = [];
      if (m.capabilities?.imageInput) caps.push('<span class="capability-badge">Vision</span>');
      if (m.capabilities?.toolCalling) {
        const toolCount = typeof m.capabilities.toolCalling === 'number' ? m.capabilities.toolCalling : null;
        caps.push('<span class="capability-badge">Tools' + (toolCount ? ' (' + toolCount + ')' : '') + '</span>');
      }
      if (m.reasoning?.supported) caps.push('<span class="capability-badge">Reasoning</span>');

      return '<div class="model-card">' +
        '<div class="model-card-header">' +
          '<div><div class="model-name">' + esc(m.name) + '</div>' +
          '<div class="model-meta">' + esc(m.id) + '</div></div>' +
          '<div>' + caps.join('') + '</div>' +
        '</div>' +
        '<div class="model-meta">Context: ' + (m.maxInputTokens ?? '?').toLocaleString() + ' tokens | Output: ' + (m.maxOutputTokens ?? '?').toLocaleString() + ' tokens</div>' +
      '</div>';
    }).join('');
  }

  function esc(s) {
    return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  document.getElementById('btnSave').addEventListener('click', () => {
    elTestResult.textContent = '';
    elTestResult.className = 'test-result';
    vscode.postMessage({
      type: 'configureServer',
      endpoint: inpEndpoint.value.trim(),
      apiKey: inpApiKey.value.trim(),
    });
  });

  document.getElementById('btnTest').addEventListener('click', () => {
    elTestResult.textContent = 'Testing...';
    elTestResult.className = 'test-result';
    vscode.postMessage({
      type: 'testConnection',
      endpoint: inpEndpoint.value.trim(),
      apiKey: inpApiKey.value.trim(),
    });
  });

  document.getElementById('btnEdit').addEventListener('click', () => {
    serverConfigured = false;
    renderState();
  });

  document.getElementById('btnClear').addEventListener('click', () => {
    if (confirm('Clear server configuration and all discovered models?')) {
      vscode.postMessage({ type: 'clearConfig' });
    }
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'init':
        serverConfigured = msg.serverConfigured;
        models = msg.models || [];
        if (msg.endpoint) {
          elSummaryEndpoint.textContent = msg.endpoint;
          inpEndpoint.value = msg.endpoint;
        }
        renderState();
        break;
      case 'configureSuccess':
        showToast('Server configured. Discovered ' + msg.count + ' model(s).', false);
        break;
      case 'configureError':
        showToast(msg.message, true);
        break;
      case 'clearSuccess':
        showToast('Configuration cleared.', false);
        break;
      case 'testResult':
        if (msg.status === 'success') {
          elTestResult.textContent = 'Connection OK (' + msg.count + ' models)';
          elTestResult.className = 'test-result success';
        } else {
          elTestResult.textContent = 'Error: ' + msg.message;
          elTestResult.className = 'test-result error';
        }
        break;
      case 'error':
        showToast(msg.message, true);
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
</script>

</body>
</html>`;
  }
}
