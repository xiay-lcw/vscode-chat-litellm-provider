# LiteLLM Reasoning Provider for Copilot Chat

A VS Code extension that registers LiteLLM-exposed models in the Copilot Chat picker, speaks the native OpenAI Responses API without transformation, and exposes reasoning controls.

## Features

- **Server-Centric Auto-Discovery** — Provide one LiteLLM endpoint and master key; the extension queries `/v1/models` and auto-configures all available models with known capabilities.
- **Native Responses API** — No Chat Completions adapter. Streams `output_text.delta`, `output_reasoning.delta`, and `output_item.delta` events directly.
- **Reasoning Controls** — Configure `thinkingLevel` (`low` | `medium` | `high`) per model via the Model Manager Panel. Reasoning output renders as native collapsible thinking blocks.
- **WSL Stdio Bridge** — For WSL2 environments where Hyper-V networking is unreliable, use `wsl+unix://` or `wsl://` endpoint schemes to communicate via IPC instead of TCP.
- **API Availability Detection** — Probes `/v1/models` and `/v1/responses` on setup and shows clear UI notifications if either endpoint is missing.
- **Secure API Key Storage** — API keys are stored in VS Code's encrypted secret storage, never in `settings.json`.
- **HTTPS Enforcement** — Remote endpoints must use `https://`. HTTP is allowed for localhost, private IPs, and Docker-internal addresses. WSL bridge schemes bypass HTTP entirely.
- **Workbench Patcher** — Automatically patches `product.json` to enable the `chatProvider` proposed API for third-party extensions.

## Requirements

- VS Code **Insiders** `^1.100.0` (the `chatProvider` proposed API is not available in stable)
- Node.js `^20.0.0`
- A running [LiteLLM Proxy](https://docs.litellm.ai/docs/proxy/quick_start) with `/v1/responses` and `/v1/models` exposed

## Installation

```bash
cd vscode-extensions/litellm-provider
npm install
npm run compile
```

## Setup

### 1. Enable the Proposed API

The extension can patch VS Code's `product.json` automatically on activation. Alternatively, launch VS Code with:

```bash
code-insiders --enable-proposed-api agentic.litellm-provider
```

### 2. Open the Model Manager

Run the command **"LiteLLM Provider: Manage LiteLLM Models"** (`litellm-provider.manageModels`) to open the Model Manager Panel.

### 3. Configure Your LiteLLM Server

Enter two values:
- **LiteLLM Endpoint** — Your proxy URL. Supported schemes:
  - `https://litellm.example.com` — Remote HTTPS endpoint
  - `http://localhost:4000` — Local HTTP (localhost/private IPs allowed)
  - `wsl+unix:///run/litellm/litellm.sock` — WSL Unix socket via stdio bridge
  - `wsl://localhost:4000` — WSL TCP port via stdio bridge
- **API Key (Master Key)** — Your LiteLLM proxy master key (stored securely)

Click **"Test Connection"** to verify both `/v1/models` and `/v1/responses` are reachable.

Click **"Save & Discover Models"** to persist the config and auto-populate the model list.

### 4. Use in Copilot Chat

Once configured, your LiteLLM models appear in the Copilot Chat model picker alongside built-in models. The extension automatically resolves known model capabilities (vision, tool calling, reasoning) from a built-in database.

## Commands

| Command | ID | Description |
|---|---|---|
| Manage LiteLLM Models | `litellm-provider.manageModels` | Open the Model Manager Panel |
| Reload LiteLLM Models | `litellm-provider.reloadModels` | Re-run auto-discovery against the server |
| Test LiteLLM Connection | `litellm-provider.testConnection` | Test connectivity and API availability |
| Diagnose LiteLLM Models | `litellm-provider.diagnoseModels` | Debug model visibility in the picker |
| Diagnose Network | `litellm-provider.diagnoseNetwork` | Test all network paths to the LiteLLM server |
| Refresh LiteLLM Provider | `litellm-provider.refreshProvider` | Force re-registration of the provider |
| Reset LiteLLM Configuration | `litellm-provider.resetConfiguration` | Clear server config and all discovered models |
| Enable Proposed API Patch | `litellm-provider.enablePatch` | Re-apply `product.json` patch |
| Disable Proposed API Patch | `litellm-provider.disablePatch` | Restore original `product.json` |

## Architecture

```
src/
├── extension.ts          # Extension bootstrap — wires all components, manages provider lifecycle
├── provider.ts           # LanguageModelChatProvider implementation — discovery, streaming, token counting
├── responsesClient.ts    # HTTP client for /v1/responses SSE stream + /model/info discovery
├── wslBridge.ts          # WSL stdio bridge — manages wsl -e child process for IPC-based transport
├── wslBridgeWorker.js    # WSL-side bridge worker — JSON-line HTTP relay over stdin/stdout
├── modelStore.ts         # Persistence layer (server config in settings, keys in secrets, v1→v2 migration)
├── modelResolver.ts      # Merges LiteLLM metadata with built-in capability heuristics
├── modelManagerPanel.ts  # Webview-based server config UI with connection testing
├── patcher.ts            # Workbench patcher for chatProvider proposed API enablement
└── utils.ts              # Shared helpers (redaction, endpoint validation, fetch with timeout)
```

## Development

```bash
# Compile
npm run compile

# Watch mode
npm run watch

# Run tests
npm test

# Package for distribution
npm run package
```

## Testing

The project uses **Vitest** for unit tests. All cross-component dependencies are mocked.

```bash
npx vitest run
```

Current coverage: 107 tests across Responses Client, Model Store, Provider, and Model Resolver.

## Security

- API keys are stored via `vscode.ExtensionContext.secrets` (OS-native keychain encryption)
- Raw keys are never persisted to `settings.json`
- HTTPS is enforced for remote endpoints; HTTP allowed for localhost, private IPs, Docker-internal, and `.local` hostnames
- WSL bridge schemes (`wsl://`, `wsl+unix://`) bypass TCP entirely via stdio IPC
- API keys are redacted from all logged error messages

## Known Limitations

- Requires VS Code: Insiders due to the `chatProvider` proposed API
- The `chatProvider` proposed API is allow-listed to Microsoft/GitHub by default; the included patcher works around this
- Token counting uses a default tokenizer (`cl100k_base`) — exact counts may vary by model
- Tool calling support is basic (Phase 1); advanced tool modes are not yet implemented
- Model list is ephemeral (not persisted across window reloads); auto-discovery runs on each activation

## License

MIT
