# LiteLLM Provider — Architecture & Design

> **Version:** 2.2  
> **Last Updated:** May 16, 2026  
> **Repository:** `vscode-chat-litellm-provider`

---

## 1. Overview

The **LiteLLM Provider** is a VS Code: extension that registers LiteLLM-exposed models as native chat models in the Copilot Chat picker. It speaks the OpenAI Responses API end-to-end without transformation, and supports reasoning controls, vision, and tool calling.

### Key Design Principles

1. **Native Protocol** — No Chat Completions adapter. The extension speaks Responses API on both sides.
2. **Server-Centric** — One endpoint + one API key auto-discovers all available models.
3. **Zero Hard-Coding** — Token limits and capabilities come from LiteLLM's `/model/info` endpoint; heuristics only fill gaps.
4. **Secure by Default** — API keys in VS Code: secret storage, HTTPS enforced, keys redacted from logs.
5. **Auto-Refresh** — Model store changes trigger provider re-registration so the picker updates without window reload.
6. **Transport-Agnostic** — Supports HTTP/HTTPS (direct fetch) and WSL stdio bridge (IPC via `wsl -e`) depending on endpoint scheme.

---

## 2. System Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              VS Code: Insiders                               │
│  ┌──────────────┐  ┌────────────────┐  ┌───────────────────────────────┐   │
│  │ Model Picker │  │ Chat Interface │  │ Model Manager Panel (webview) │   │
│  └──────┬───────┘  └───────┬────────┘  └───────────────┬───────────────┘   │
│         │                  │                           │                   │
│  ┌──────▼──────────────────▼───────────────────────────▼────────────────┐  │
│  │                    Language Model Provider                            │  │
│  │  ┌─────────────┐  ┌───────────────┐  ┌───────────────────────────┐  │  │
│  │  │ Model Store │  │ Request Builder│  │ Stream Parser / Emitter  │  │  │
│  │  └──────┬──────┘  └───────┬───────┘  └─────────────┬─────────────┘  │  │
│  └─────────┼─────────────────┼────────────────────────┼────────────────┘  │
└────────────┼─────────────────┼────────────────────────┼───────────────────┘
             │                 │                        │
        ┌────▼─────────────────▼────────────────────────▼────┐
        │              Responses Client (HTTP + SSE)         │
        │              or WSL Stdio Bridge (IPC)               │
        └─────────────────────┬──────────────────────────────┘
                              │  HTTPS POST /v1/responses
                              │  SSE stream  — or —
                              │  wsl -e node bridge-worker.js (stdin/stdout JSON-line)
                    ┌─────────▼──────────┐
                    │   LiteLLM Proxy    │
                    │  ┌──────┐ ┌──────┐ │
                    │  │Router│ │ Auth │ │
                    │  └──┬───┘ └──┬───┘ │
                    └─────┼────────┼─────┘
                          │        │
              ┌───────────┼────────┼───────────┐
              │           │        │           │
         ┌────▼────┐ ┌───▼────┐ ┌─▼──────┐ ┌──▼─────┐
         │ Azure   │ │ OpenAI │ │Anthropic│ │ Google │
         │ Foundry │ │        │ │         │ │        │
         └─────────┘ └────────┘ └─────────┘ └────────┘
```

---

## 3. Component Inventory

| Component | File | Responsibility |
|---|---|---|
| **Extension Bootstrap** | `src/extension.ts` | Activation sequence, dependency wiring, command registration, provider lifecycle management |
| **Provider** | `src/provider.ts` | `LanguageModelChatProvider` implementation — model discovery, request building, streaming response emission, token counting |
| **Responses Client** | `src/responsesClient.ts` | HTTP client for LiteLLM APIs — SSE stream parsing, API availability probes, model fetching; delegates to WSL bridge for `wsl://` endpoints |
| **WSL Bridge** | `src/wslBridge.ts` | Manages a long-lived `wsl -e node` child process for IPC-based transport; JSON-line protocol over stdin/stdout with multiplexed request IDs |
| **WSL Bridge Worker** | `src/wslBridgeWorker.js` | WSL-side relay — reads JSON-line requests from stdin, makes `http.request()` to Unix socket or TCP, streams responses back on stdout |
| **Model Store** | `src/modelStore.ts` | Persistence layer — server config in VS Code: settings, API keys in secret storage, model list in memory, change events; auto-migrates API key on endpoint change |
| **Model Resolver** | `src/modelResolver.ts` | Capability database — maps model IDs to known token limits, vision/tool/reasoning support; merges with LiteLLM metadata |
| **Model Manager Panel** | `src/modelManagerPanel.ts` | Webview panel for server configuration, connection testing, model discovery trigger |
| **Workbench Patcher** | `src/patcher.ts` | Patches `product.json` to enable `chatProvider` proposed API for third-party extensions |
| **Utilities** | `src/utils.ts` | Shared helpers — API key redaction, endpoint validation (HTTPS + WSL schemes), fetch with timeout, WSL endpoint parsing |

---

## 4. Data Flow

### 4.1 Activation & Auto-Discovery Flow

```
VS Code: startup / extension activation
    │
    ▼
extension.ts → WorkbenchPatcher.ensurePatch()
    │
    ▼
extension.ts → ModelStore.initialize()
    │           (loads persisted server config, migrates v1→v2 if needed)
    ▼
extension.ts → _performAutoDiscovery()
    │           ├── ResponsesClient.checkApiAvailability(endpoint, apiKey)
    │           ├── ResponsesClient.fetchModels(endpoint, apiKey) → /model/info
    │           └── ModelStore.populateModelsFromDiscovery(rawModels)
    │               └── ModelResolver.resolveModelInfo(id, litellmMetadata)
    ▼
extension.ts → LiteLLMProvider constructor
    │           (wires provider.onDidChangeLanguageModelChatInformation = modelStore.onDidChange)
    ▼
extension.ts → vscode.lm.registerLanguageModelChatProvider('litellm', provider)
    │
    ▼
(if models exist) → dispose + re-register to force fresh query
    │
    ▼
modelStore.onDidChange listener → debounced re-registration
    │   (ensures picker updates when models reload without window reload)
```

### 4.2 Chat Request Flow

```
User selects model in picker + optionally sets reasoning level
    │
    ▼
User sends chat message
    │
    ▼
VS Code: calls provider.provideLanguageModelChatResponse(model, messages, options, progress, token)
    │
    ▼
provider.ts → extracts reasoning effort from options.modelOptions['thinkingLevel']
    │
    ▼
provider.ts → validates reasoning config against model metadata
    │
    ▼
provider.ts → converts VS Code: LanguageModelChatRequestMessage[] to Responses API input[]
    │
    ▼
provider.ts → builds request body:
    │   { model, input, reasoning: { effort }, tools, max_output_tokens, stream: true }
    ▼
responsesClient.ts → POST https://<endpoint>/v1/responses
    │
    ▼
LiteLLM Proxy → forwards to backend provider without protocol transformation
    │
    ▼
Backend streams SSE events → responsesClient._parseSseStream()
    │
    ▼
provider.ts → processes events:
    ├─ output_text.delta → progress.report(new LanguageModelTextPart(text))
    ├─ output_reasoning.delta → buffers reasoning deltas
    ├─ output_item.delta (function_call) → buffers tool call arguments
    ├─ output_item.done (function_call) → progress.report(new LanguageModelToolCallPart(...))
    └─ completed → reports any buffered reasoning as formatted summary
    │
    ▼
Stream completes → promise resolves
```

### 4.3 Model Management Flow

```
User runs "LiteLLM: Manage Models" command
    │
    ▼
extension.ts → modelManagerPanel.createOrReveal()
    │
    ▼
modelManagerPanel.ts → renders HTML with server config form + model list
    │
    ▼
User enters endpoint + API key → clicks "Test Connection"
    │
    ▼
modelManagerPanel.ts → _handleTestConnection()
    │   ├── ResponsesClient.checkApiAvailability(endpoint, apiKey)
    │   └── ResponsesClient.fetchModels(endpoint, apiKey)
    ▼
User clicks "Save & Discover Models"
    │
    ▼
modelManagerPanel.ts → _handleConfigureServer(endpoint, apiKey)
    │   ├── ModelStore.setServerConfig(endpoint, apiKey)
    │   ├── ResponsesClient.checkApiAvailability()
    │   ├── ResponsesClient.fetchModels()
    │   └── ModelStore.populateModelsFromDiscovery()
    │       └── fires onDidChange
    ▼
provider re-registration triggered → VS Code: refreshes picker
```

---

## 5. State Management

| State | Location | Persistence | Notes |
|---|---|---|---|
| Server endpoint | VS Code: settings (`litellm-provider.serverEndpoint`) | ✅ Persisted | Plain text URL |
| API key secret ID | VS Code: settings (`litellm-provider.serverApiKeySecretId`) | ✅ Persisted | Opaque reference, not the key itself |
| Raw API key | `ExtensionContext.secrets` | ✅ Encrypted | OS-native keychain |
| Schema version | VS Code: settings (`litellm-provider.schemaVersion`) | ✅ Persisted | For migration tracking (current: 2) |
| Model definitions | `ModelStore._models` (in-memory) | ❌ Ephemeral | Re-discovered on each activation |
| Reasoning buffer | Provider instance (per-request) | ❌ Ephemeral | Cleared after each request |
| Tool call buffers | Provider instance (per-request) | ❌ Ephemeral | Map<callId, {name, arguments}> |
| Provider registration | `vscode.lm` API | ❌ Ephemeral | Re-registered on model changes |

---

## 6. Configuration Schema (v2)

```json
{
  "litellm-provider.schemaVersion": 2,
  "litellm-provider.serverEndpoint": "https://litellm.example.com",
  "litellm-provider.serverApiKeySecretId": "litellm-provider.apiKey.12345678"
}
```

The actual API key is stored in VS Code: secret storage under the `serverApiKeySecretId` key. The v1 schema (per-model list in `litellm-provider.models`) is automatically migrated on first activation.

---

## 7. API Endpoints

| Endpoint | Method | Purpose | Called By |
|---|---|---|---|
| `/model/info` | GET | Fetch models with metadata (max tokens, vision, function calling) | `ResponsesClient.fetchModels()` |
| `/v1/models` | GET | Standard OpenAI models list (fallback) | `ResponsesClient.checkApiAvailability()` |
| `/v1/responses` | POST | Chat completions via Responses API | `ResponsesClient.streamResponse()` |

**Why `/model/info` over `/v1/models`:**
- `/v1/models` only returns `id`, `object`, `created`, `owned_by`
- `/model/info` returns `model_info` with `max_input_tokens`, `max_output_tokens`, `supports_vision`, `supports_function_calling`
- This eliminates hard-coding token limits for discovered models

---

## 8. Model Capability Resolution

The `ModelResolver` merges LiteLLM metadata with a built-in knowledge base:

1. **LiteLLM metadata takes precedence** — If `/model/info` returns `max_input_tokens`, `supports_vision`, etc., those values are used directly.
2. **Heuristic fallback** — For unknown models or missing fields:
   - Name patterns: `kimi`, `claude`, `gpt`, `gemini`, `deepseek`, etc.
   - Vision: name contains `vision`, `claude-3`, `gpt-4o`, `gemini`
   - Tools: name contains `claude`, `gpt-4`, `gemini`, `deepseek`, `mistral`, `llama-3.1+`
   - Reasoning: name contains `o1`, `o3`, `o4`, `reasoner`, `thinking`, `kimi-k2`
3. **Default fallback** — `128000` input / `4096` output tokens, no vision, no tools

---

## 9. Provider Re-Registration Strategy

VS Code: caches the provider's model list at registration time. To update the picker without reloading the window:

1. **Initial registration** — During activation, after auto-discovery
2. **Re-registration on discovery** — If models exist after auto-discovery, dispose + re-register immediately
3. **Debounced re-registration on changes** — A 500ms debounced listener on `modelStore.onDidChange` re-registers the provider whenever:
   - Models are reloaded via "Reload LiteLLM Models"
   - Server config is saved/cleared
   - Manual `fireChange()` is called

This is the only reliable mechanism to force VS Code: to re-query `provideLanguageModelChatInformation`.

---

## 10. Security Model

| Concern | Mitigation |
|---|---|
| API key exposure | Stored in `ExtensionContext.secrets` (OS keychain encryption) |
| Key in settings | Only opaque `secretId` is persisted to `settings.json` |
| Key in logs | `redactApiKey()` replaces all occurrences with `***` |
| Insecure endpoints | `validateHttpsEndpoint()` rejects HTTP except `localhost` / `127.0.0.1` |
| Workbench integrity | Patcher only modifies `product.json` and creates bundle backup |

---

## 11. Failure Modes

| Component | Failure | Behavior |
|---|---|---|
| **Workbench Patcher** | `product.json` not writable | Logs warning; user must launch with `--enable-proposed-api` |
| **Auto-Discovery** | Server unreachable | Shows error notification; provider registers with empty model list |
| **Auto-Discovery** | `/model/info` returns 404 | Falls back to `/v1/models` with default token limits |
| **Auto-Discovery** | `/v1/responses` unavailable | Warning notification; models still appear but chat requests fail |
| **Chat Request** | API key missing | `LanguageModelError` with `NoPermissions` code |
| **Chat Request** | Stream error | Error message redacted and thrown as `LanguageModelError` |
| **Chat Request** | Cancellation | `AbortController` aborts fetch; buffers cleared |
| **Provider** | Invalid model metadata | Skips individual model; logs warning; continues with valid models |

---

## 12. Testing Strategy

- **Framework:** Vitest
- **Coverage:** 68 tests across 3 test files
- **Mocking:** All VS Code: APIs and HTTP fetch are mocked
- **Test files:**
  - `src/responsesClient.test.ts` — SSE parsing, API probes, error handling
  - `src/modelStore.test.ts` — Persistence, migration, change events
  - `src/provider.test.ts` — Model discovery, request building, stream processing

---

## 13. Build & Distribution

```bash
# Development
npm install
npm run compile      # esbuild → dist/extension.js
npm run watch        # Watch mode
npm test             # Vitest

# Distribution
npm run package      # Minified build
```

**Bundle:** Single `dist/extension.js` via esbuild.

---

## 14. Dependencies

| Package | Purpose |
|---|---|
| `gpt-tokenizer` | Token counting for `provideTokenCount()` |
| `vscode` (types) | Proposed API type definitions |
| `esbuild` | Extension bundling |
| `vitest` | Unit testing |

---

## 15. Changelog

### v2.2 (May 16, 2026)
- WSL stdio bridge transport (`wsl+unix://` and `wsl://` endpoint schemes)
- WslBridge class with JSON-line protocol, multiplexed request IDs, abort propagation, backpressure
- Auto-migrate API key when endpoint changes in settings.json
- Native `LanguageModelThinkingPart` for reasoning block rendering
- Expand endpoint validation for private IPs, Docker-internal, `.local`, `.internal` hostnames
- `diagnoseNetwork` command for connectivity debugging
- Remove `nodeFetch`/`shellFetch` fallbacks (replaced by bridge)
- 107 tests

### v2.1 (April 29, 2026)
- Auto re-register provider on model store changes (no window reload needed)
- Use `/model/info` endpoint for accurate token limits
- Fix capability reporting (preserve numeric `toolCalling` values)
- Fix context window sizes from LiteLLM metadata

### v2.0 (April 2026)
- Server-centric configuration (v2 schema)
- Auto-discovery from LiteLLM `/v1/models`
- Model Manager Panel webview
- Workbench patcher for proposed API

---

## 16. License

MIT
