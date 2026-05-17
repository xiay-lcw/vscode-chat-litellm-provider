import * as vscode from 'vscode';
import { WorkbenchPatcher } from './patcher';
import { ModelStore } from './modelStore';
import { ResponsesClient } from './responsesClient';
import { LiteLLMProvider } from './provider';
import { ModelManagerPanel } from './modelManagerPanel';

let activeResponsesClient: ResponsesClient | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const outputChannel = vscode.window.createOutputChannel('LiteLLM Provider', { log: true });
  context.subscriptions.push(outputChannel);
  outputChannel.info('[Bootstrap] === ACTIVATE v2.1 ===');

  // 1. Workbench patcher — must complete before any proposed API usage
  const patcher = new WorkbenchPatcher(outputChannel);
  patcher.registerCommands(context);
  try {
    await patcher.ensurePatch();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    outputChannel.error(`[Bootstrap] Patcher failed: ${message}`);
    vscode.window.showErrorMessage(
      `LiteLLM Provider: Workbench patch failed. ${message} You may need to manually enable proposed APIs.`,
    );
  }

  // 2. Model store — load persisted server config
  const modelStore = new ModelStore(context, outputChannel);
  try {
    await modelStore.initialize();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    outputChannel.error(`[Bootstrap] Model store initialization failed: ${message}`);
    vscode.window.showErrorMessage(`LiteLLM Provider: Failed to load configuration. ${message}`);
  }

  // 3. Responses client
  const responsesClient = new ResponsesClient(outputChannel);
  activeResponsesClient = responsesClient;

  // 3b. WSL bridge — initialize if the endpoint uses wsl:// scheme
  const serverConfig = modelStore.getServerConfig();
  if (serverConfig) {
    responsesClient.initWslBridge(serverConfig.endpoint, context.extensionPath);
  }

  // 4. Auto-discovery flow — MUST happen before provider registration so
  // that when VS Code queries the provider for the first time, models exist.
  if (serverConfig) {
    await _performAutoDiscovery(modelStore, responsesClient, outputChannel);
  } else {
    // No server configured — show a one-time informational message guiding the user
    const choice = await vscode.window.showInformationMessage(
      'LiteLLM Provider: No server configured. Open the Model Manager to set your LiteLLM endpoint and API key.',
      'Open Manager',
      'Dismiss',
    );
    if (choice === 'Open Manager') {
      vscode.commands.executeCommand('litellm-provider.manageModels');
    }
  }

  // 5. Provider — created AFTER models are in the store
  const provider = new LiteLLMProvider(modelStore, responsesClient, outputChannel);

  // 6. Proposed API availability check
  if (!vscode.lm) {
    outputChannel.error('[Bootstrap] vscode.lm API is undefined. Proposed APIs are not enabled.');
    vscode.window.showErrorMessage(
      'LiteLLM Provider: The VS Code Language Model API (vscode.lm) is not available. Ensure you are running VS Code Insiders with proposed APIs enabled, apply the patch, and restart VS Code.',
    );
    return;
  }
  if (typeof vscode.lm.registerLanguageModelChatProvider !== 'function') {
    outputChannel.error('[Bootstrap] registerLanguageModelChatProvider is not a function. Proposed APIs are not enabled.');
    vscode.window.showErrorMessage(
      'LiteLLM Provider: registerLanguageModelChatProvider is missing. Ensure proposed APIs are enabled for this extension, apply the patch, and restart VS Code.',
    );
    return;
  }

  // 7. Register provider with VS Code LM API
  let providerRegistration: vscode.Disposable | undefined;
  try {
    providerRegistration = vscode.lm.registerLanguageModelChatProvider('litellm', provider);
    context.subscriptions.push(providerRegistration);
    outputChannel.info('[Bootstrap] Provider registered successfully as "litellm"');
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    outputChannel.error(`[Bootstrap] Provider registration failed: ${message}`);
    vscode.window.showErrorMessage(
      `LiteLLM Provider: Registration failed. ${message} Ensure proposed APIs are enabled and restart VS Code.`,
    );
    return;
  }

  // 7b. If models were discovered before registration, re-register to force
  // VS Code to query the provider fresh (bypassing any empty-cache).
  if (modelStore.readModels().length > 0) {
    outputChannel.info('[Bootstrap] Models exist — re-registering provider to force fresh query');
    try {
      providerRegistration.dispose();
      providerRegistration = vscode.lm.registerLanguageModelChatProvider('litellm', provider);
      context.subscriptions.push(providerRegistration);
      outputChannel.info('[Bootstrap] Provider re-registered successfully');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      outputChannel.error(`[Bootstrap] Provider re-registration failed: ${message}`);
    }
  }
  // 7c. Auto re-register provider whenever the model store changes.
  // This ensures the Copilot Chat picker updates without a window reload
  // when models are reloaded or the server config changes.
  let reRegisterTimeout: NodeJS.Timeout | undefined;
  const modelChangeDisposable = modelStore.onDidChange(() => {
    // Re-init WSL bridge if the endpoint changed
    const currentConfig = modelStore.getServerConfig();
    if (currentConfig) {
      responsesClient.initWslBridge(currentConfig.endpoint, context.extensionPath);
    }

    if (reRegisterTimeout) {
      clearTimeout(reRegisterTimeout);
    }
    reRegisterTimeout = setTimeout(() => {
      outputChannel.info('[Bootstrap] Model store changed — re-registering provider');
      try {
        providerRegistration?.dispose();
        providerRegistration = vscode.lm.registerLanguageModelChatProvider('litellm', provider);
        context.subscriptions.push(providerRegistration);
        outputChannel.info('[Bootstrap] Provider re-registered after model change');
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        outputChannel.error(`[Bootstrap] Provider re-registration after model change failed: ${message}`);
      }
    }, 500);
  });
  context.subscriptions.push(modelChangeDisposable);
  // 8. Model manager panel
  let modelManagerPanel: ModelManagerPanel;
  try {
    modelManagerPanel = new ModelManagerPanel(context, modelStore, responsesClient, outputChannel);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    outputChannel.error(`[Bootstrap] Model manager panel creation failed: ${message}`);
    vscode.window.showErrorMessage(`LiteLLM Provider: Model Manager failed to initialize. ${message}`);
    return;
  }

  // 9. Register bootstrap commands
  const manageModelsCmd = vscode.commands.registerCommand('litellm-provider.manageModels', () => {
    try {
      modelManagerPanel.createOrReveal();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      outputChannel.error(`[Command] manageModels failed: ${message}`);
      vscode.window.showErrorMessage(`LiteLLM Provider: Could not open Model Manager. ${message}`);
    }
  });

  const reloadModelsCmd = vscode.commands.registerCommand('litellm-provider.reloadModels', async () => {
    try {
      await _performAutoDiscovery(modelStore, responsesClient, outputChannel);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      outputChannel.error(`[Command] Reload models failed: ${message}`);
      vscode.window.showErrorMessage(`LiteLLM Provider: Failed to reload models. ${message}`);
    }
  });

  const testConnectionCmd = vscode.commands.registerCommand('litellm-provider.testConnection', async () => {
    const config = modelStore.getServerConfig();
    if (!config) {
      vscode.window.showWarningMessage('No LiteLLM server configured. Use "Manage LiteLLM Models" to configure one.');
      return;
    }
    let apiKey: string | undefined;
    try {
      apiKey = await modelStore.getServerApiKey();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      outputChannel.error(`[Command] Failed to retrieve API key: ${message}`);
      vscode.window.showErrorMessage(`LiteLLM Provider: Failed to retrieve API key. ${message}`);
      return;
    }
    try {
      const availability = await responsesClient.checkApiAvailability(config.endpoint, apiKey ?? '');
      if (availability.modelsAvailable && availability.responsesAvailable) {
        const models = await responsesClient.fetchModels(config.endpoint, apiKey ?? '');
        vscode.window.showInformationMessage(
          `Connection successful! Found ${models.length} model(s). Both /v1/models and /v1/responses are available.`,
        );
      } else {
        const errors: string[] = [];
        if (!availability.modelsAvailable && availability.modelsError) {
          errors.push(`/v1/models: ${availability.modelsError}`);
        }
        if (!availability.responsesAvailable && availability.responsesError) {
          errors.push(`/v1/responses: ${availability.responsesError}`);
        }
        vscode.window.showErrorMessage(`Connection issues detected: ${errors.join('; ')}`);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      outputChannel.error(`[Command] Connection test failed: ${message}`);
      vscode.window.showErrorMessage(`LiteLLM Provider: Connection test failed. ${message}`);
    }
  });

  // ── Network diagnostics ─────────────────────────────────────────────────
  const diagnoseNetworkCmd = vscode.commands.registerCommand('litellm-provider.diagnoseNetwork', async () => {
    const config = modelStore.getServerConfig();
    const endpoint = config?.endpoint ?? 'http://localhost:4000';
    const url = `${endpoint}/v1/models`;
    outputChannel.info(`[NetDiag] === START === target: ${url}`);
    outputChannel.show(true);

    // 0. DNS resolution
    try {
      const dns = require('node:dns') as typeof import('node:dns');
      const { resolve4, resolve6 } = dns.promises;
      const parsed = new URL(url);
      if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
        // Also check dns.lookup
        const result = await new Promise<string>((res, rej) => {
          dns.lookup(parsed.hostname, (err: Error | null, addr: string, fam: number) => {
            if (err) rej(err); else res(`${addr} (IPv${fam})`);
          });
        });
        outputChannel.info(`[NetDiag] dns.lookup('${parsed.hostname}'): ${result}`);
      }
    } catch (e) {
      outputChannel.warn(`[NetDiag] DNS lookup failed: ${e instanceof Error ? e.message : e}`);
    }

    // 1. globalThis.fetch (VS Code patched)
    try {
      const r = await fetch(url, { method: 'GET' });
      outputChannel.info(`[NetDiag] 1/globalThis.fetch: OK status=${r.status}`);
    } catch (e) {
      outputChannel.error(`[NetDiag] 1/globalThis.fetch: FAIL ${e instanceof Error ? e.message : e}`);
    }

    // 2. __vscodeOriginalFetch
    const origFetch = (globalThis as any).__vscodeOriginalFetch as typeof fetch | undefined;
    outputChannel.info(`[NetDiag] __vscodeOriginalFetch exists: ${!!origFetch}`);
    if (origFetch) {
      try {
        const r = await origFetch(url, { method: 'GET' });
        outputChannel.info(`[NetDiag] 2/__vscodeOriginalFetch: OK status=${r.status}`);
      } catch (e) {
        outputChannel.error(`[NetDiag] 2/__vscodeOriginalFetch: FAIL ${e instanceof Error ? e.message : e}`);
      }
    }

    // 3. node:http to localhost hostname
    try {
      const http = require('node:http') as typeof import('node:http');
      const status = await new Promise<number | string>((resolve) => {
        const req = http.get(url, (res) => { resolve(res.statusCode ?? 0); res.resume(); });
        req.on('error', (e) => resolve(`ERROR: ${e.message}`));
        req.setTimeout(5000, () => { req.destroy(); resolve('TIMEOUT'); });
      });
      outputChannel.info(`[NetDiag] 3/http.get('${url}'): ${status}`);
    } catch (e) {
      outputChannel.error(`[NetDiag] 3/http.get: FAIL ${e instanceof Error ? e.message : e}`);
    }

    // 4. node:http to explicit 127.0.0.1
    try {
      const http = require('node:http') as typeof import('node:http');
      const parsed = new URL(url);
      const ipUrl = url.replace(parsed.hostname, '127.0.0.1');
      const status = await new Promise<number | string>((resolve) => {
        const req = http.get(ipUrl, (res) => { resolve(res.statusCode ?? 0); res.resume(); });
        req.on('error', (e) => resolve(`ERROR: ${e.message}`));
        req.setTimeout(5000, () => { req.destroy(); resolve('TIMEOUT'); });
      });
      outputChannel.info(`[NetDiag] 4/http.get('${ipUrl}'): ${status}`);
    } catch (e) {
      outputChannel.error(`[NetDiag] 4/http.get(127.0.0.1): FAIL ${e instanceof Error ? e.message : e}`);
    }

    // 5. node:net raw TCP connect
    try {
      const net = require('node:net') as typeof import('node:net');
      const parsed = new URL(url);
      const port = parseInt(parsed.port || '80', 10);
      const tcpResult = await new Promise<string>((resolve) => {
        const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
          sock.destroy();
          resolve('CONNECTED');
        });
        sock.on('error', (e) => resolve(`ERROR: ${e.message}`));
        sock.setTimeout(5000, () => { sock.destroy(); resolve('TIMEOUT'); });
      });
      outputChannel.info(`[NetDiag] 5/net.connect(127.0.0.1:${port}): ${tcpResult}`);
    } catch (e) {
      outputChannel.error(`[NetDiag] 5/net.connect: FAIL ${e instanceof Error ? e.message : e}`);
    }

    // 6. Test external connectivity (proves Node.js networking works at all)
    try {
      const r = await fetch('https://httpbin.org/status/200', { method: 'HEAD', signal: AbortSignal.timeout(5000) });
      outputChannel.info(`[NetDiag] 6/external fetch (httpbin.org): OK status=${r.status}`);
    } catch (e) {
      outputChannel.error(`[NetDiag] 6/external fetch: FAIL ${e instanceof Error ? e.message : e}`);
    }

    // 7. Test spawning curl as child process (the only method known to work)
    try {
      const cp = require('node:child_process') as typeof import('node:child_process');
      const result = await new Promise<string>((resolve) => {
        cp.exec(`curl -s -o NUL -w "http=%{http_code}" http://127.0.0.1:4000/v1/models`, { timeout: 5000 }, (err, stdout) => {
          resolve(err ? `ERROR: ${err.message}` : stdout.trim());
        });
      });
      outputChannel.info(`[NetDiag] 7/child_process curl 127.0.0.1:4000: ${result}`);
    } catch (e) {
      outputChannel.error(`[NetDiag] 7/child_process curl: FAIL ${e instanceof Error ? e.message : e}`);
    }

    // 8. Detect WSL IP and try connecting to it directly
    try {
      const cp = require('node:child_process') as typeof import('node:child_process');
      const wslIp = await new Promise<string>((resolve) => {
        cp.exec('wsl -d Ubuntu hostname -I', { timeout: 5000 }, (err, stdout) => {
          resolve(err ? '' : stdout.trim().split(' ')[0]);
        });
      });
      if (wslIp) {
        outputChannel.info(`[NetDiag] WSL IP: ${wslIp}`);
        const http = require('node:http') as typeof import('node:http');
        const wslUrl = `http://${wslIp}:4000/v1/models`;
        const status = await new Promise<number | string>((resolve) => {
          const req = http.get(wslUrl, (res) => { resolve(res.statusCode ?? 0); res.resume(); });
          req.on('error', (e) => resolve(`ERROR: ${e.message}`));
          req.setTimeout(5000, () => { req.destroy(); resolve('TIMEOUT'); });
        });
        outputChannel.info(`[NetDiag] 8/http.get WSL IP (${wslUrl}): ${status}`);
      } else {
        outputChannel.info('[NetDiag] 8/WSL IP: could not detect');
      }
    } catch (e) {
      outputChannel.error(`[NetDiag] 8/WSL IP test: FAIL ${e instanceof Error ? e.message : e}`);
    }

    outputChannel.info('[NetDiag] === DONE ===');
    vscode.window.showInformationMessage('Network diagnostics complete. Check the LiteLLM Provider output channel.');
  });

  const diagnoseModelsCmd = vscode.commands.registerCommand('litellm-provider.diagnoseModels', async () => {
    try {
      outputChannel.info('[Diagnose] Querying vscode.lm.selectChatModels()...');
      const allModels = await vscode.lm.selectChatModels();
      outputChannel.info(`[Diagnose] selectChatModels returned ${allModels.length} total model(s)`);
      const vendors = new Set(allModels.map(m => m.vendor));
      outputChannel.info(`[Diagnose] Vendors present: ${Array.from(vendors).join(', ')}`);
      const litellmModels = allModels.filter(m => m.vendor === 'litellm');
      outputChannel.info(`[Diagnose] ${litellmModels.length} model(s) with vendor='litellm'`);
      for (const m of litellmModels) {
        outputChannel.info(`[Diagnose]   - ${m.id} (${m.name}) family=${m.family}`);
      }

      // Also directly call our provider to verify it works
      outputChannel.info('[Diagnose] Directly calling provider.provideLanguageModelChatInformation...');
      const direct = await provider.provideLanguageModelChatInformation({} as any, { isCancellationRequested: false } as any);
      outputChannel.info(`[Diagnose] Direct call returned ${direct.length} model(s)`);

      vscode.window.showInformationMessage(
        `Diagnosis: ${allModels.length} total LM models, ${litellmModels.length} from litellm vendor. See output channel for details.`,
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      outputChannel.error(`[Diagnose] selectChatModels failed: ${message}`);
      vscode.window.showErrorMessage(`LiteLLM Provider: Diagnosis failed. ${message}`);
    }
  });

  const refreshProviderCmd = vscode.commands.registerCommand('litellm-provider.refreshProvider', async () => {
    try {
      outputChannel.info('[Refresh] Disposing old provider registration...');
      if (providerRegistration) {
        providerRegistration.dispose();
      }
      outputChannel.info('[Refresh] Re-registering provider...');
      providerRegistration = vscode.lm.registerLanguageModelChatProvider('litellm', provider);
      context.subscriptions.push(providerRegistration);
      outputChannel.info('[Refresh] Provider re-registered');

      // Check results after re-registration
      setTimeout(async () => {
        const models = await vscode.lm.selectChatModels({ vendor: 'litellm' });
        outputChannel.info(`[Refresh] selectChatModels returned ${models.length} model(s)`);
        vscode.window.showInformationMessage(`Provider refreshed: ${models.length} litellm model(s) found.`);
      }, 1500);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      outputChannel.error(`[Refresh] Failed: ${message}`);
      vscode.window.showErrorMessage(`Refresh failed: ${message}`);
    }
  });

  const resetConfigurationCmd = vscode.commands.registerCommand('litellm-provider.resetConfiguration', async () => {
    const choice = await vscode.window.showWarningMessage(
      'Reset all LiteLLM configuration? This cannot be undone.',
      'Reset',
      'Cancel',
    );
    if (choice !== 'Reset') {
      return;
    }
    try {
      await modelStore.clearServerConfig();
      vscode.window.showInformationMessage('LiteLLM configuration reset.');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      outputChannel.error(`[Command] Reset configuration failed: ${message}`);
      vscode.window.showErrorMessage(`LiteLLM Provider: Reset failed. ${message}`);
    }
  });

  // 10. Push all disposables into context.subscriptions
  context.subscriptions.push(
    manageModelsCmd,
    reloadModelsCmd,
    testConnectionCmd,
    diagnoseNetworkCmd,
    diagnoseModelsCmd,
    refreshProviderCmd,
    resetConfigurationCmd,
    modelManagerPanel,
  );
}

/**
 * Perform auto-discovery against the configured LiteLLM server.
 * Checks API availability, fetches models, and surfaces any errors as UI notifications.
 */
async function _performAutoDiscovery(
  modelStore: ModelStore,
  responsesClient: ResponsesClient,
  log: vscode.LogOutputChannel,
): Promise<void> {
  const config = modelStore.getServerConfig();
  if (!config) {
    return;
  }

  const apiKey = await modelStore.getServerApiKey();

  // 1. Check API availability
  let availability: import('./responsesClient').ApiAvailabilityResult;
  try {
    availability = await responsesClient.checkApiAvailability(config.endpoint, apiKey ?? '');
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    log.error(`[AutoDiscovery] API availability check failed: ${message}`);
    vscode.window.showErrorMessage(`LiteLLM server unreachable: ${message}`);
    return;
  }

  if (!availability.modelsAvailable) {
    const err = availability.modelsError ?? 'Unknown error';
    log.error(`[AutoDiscovery] /v1/models unavailable: ${err}`);
    vscode.window.showErrorMessage(`LiteLLM /v1/models unavailable: ${err}`);
    return;
  }

  if (!availability.responsesAvailable) {
    const err = availability.responsesError ?? 'Unknown error';
    log.warn(`[AutoDiscovery] /v1/responses unavailable: ${err}`);
    vscode.window.showWarningMessage(
      `LiteLLM /v1/responses unavailable: ${err}. Models will still appear in the picker, but chat requests may fail.`,
    );
    // Continue — models can still be discovered and shown in the picker.
    // The responses endpoint is only needed when actually sending requests.
  }

  // 2. Fetch models
  let rawModels: Array<{ id: string; name?: string }>;
  try {
    rawModels = await responsesClient.fetchModels(config.endpoint, apiKey ?? '');
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    log.error(`[AutoDiscovery] fetchModels failed: ${message}`);
    vscode.window.showErrorMessage(`Failed to fetch models from LiteLLM: ${message}`);
    return;
  }

  if (rawModels.length === 0) {
    log.warn('[AutoDiscovery] Server returned zero models');
    vscode.window.showWarningMessage('LiteLLM server returned no models. Check your proxy configuration.');
    return;
  }

  // 3. Populate store
  try {
    await modelStore.populateModelsFromDiscovery(rawModels);
    log.info(`[AutoDiscovery] Discovered ${rawModels.length} model(s)`);
    vscode.window.showInformationMessage(`LiteLLM: ${rawModels.length} model(s) discovered.`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    log.error(`[AutoDiscovery] populateModelsFromDiscovery failed: ${message}`);
    vscode.window.showErrorMessage(`Failed to populate models: ${message}`);
  }
}

export function deactivate(): void {
  activeResponsesClient?.stopWslBridge();
  activeResponsesClient = undefined;
}
