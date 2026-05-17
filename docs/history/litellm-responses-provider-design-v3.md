# LiteLLM Reasoning Provider for Copilot Chat

**Technical Design Document**

| | |
|---|---|
| **Version** | 3.0 |
| **Date** | April 25, 2026 |
| **Status** | Draft |

---

## Table of Contents

1. [Overview](#1-overview)
2. [Background](#2-background)
3. [Goals](#3-goals)
4. [Non-Goals](#4-non-goals)
5. [Requirements](#5-requirements)
6. [Design Decisions](#6-design-decisions)
7. [Architecture](#7-architecture)
8. [Component Design](#8-component-design)
9. [Data Flow](#9-data-flow)
10. [Configuration Model](#10-configuration-model)
11. [Error Handling](#11-error-handling)
12. [Security](#12-security)
13. [Testing Strategy](#13-testing-strategy)
14. [Risks and Mitigations](#14-risks-and-mitigations)
15. [Implementation Phases](#15-implementation-phases)
16. [Appendix A: Evaluated Extensions](#16-appendix-a-evaluated-extensions)
17. [Appendix B: Proposed API Workaround](#17-appendix-b-proposed-api-workaround)

---

## 1. Overview

This document describes **LiteLLM Reasoning Provider for Copilot Chat** (`litellm-provider`), a Visual Studio Code extension that registers language models exposed through a LiteLLM proxy as native chat models in the Copilot Chat model picker. The extension routes requests through the Responses API natively — without transforming Chat Completions into Responses API format at the extension layer — and exposes reasoning controls directly in the picker interface.

**Location:** `vscode-extensions/litellm-provider/` in the `agentic` workspace.

The extension is necessary because no existing third-party extension meets these requirements. All evaluated alternatives either speak Chat Completions exclusively or transform requests at the extension layer, violating the native protocol constraint.

With a LiteLLM proxy already deployed to handle provider connectivity, authentication, model discovery, and routing, the extension focuses purely on the VS Code integration layer.

---

## 2. Background

### 2.1 The Gap in Existing Extensions

Existing VS Code extensions that connect to LiteLLM or OpenAI-compatible endpoints fall into two categories:

1. **Chat Completions-only extensions.** These speak the Chat Completions protocol exclusively. They cannot leverage the Responses API semantics that LiteLLM exposes for reasoning-capable models.
2. **Transformation-based extensions.** These build Chat Completions requests internally, then transform them into Responses API format at the extension layer. This violates the principle that the extension should speak the native protocol without transformation.

Neither category supports native picker configuration schema for reasoning effort, which is required to expose reasoning controls directly in the model picker.

### 2.2 The LiteLLM Deployment Context

A LiteLLM proxy is already operational. It handles:

- Routing to any supported backend provider, including Azure AI Foundry, OpenAI, Anthropic, Google, and others
- API version and endpoint management per provider
- Authentication including API keys, Entra ID, and other provider-specific auth flows
- Model discovery via a unified endpoint
- Streaming request proxying
- Cost tracking and logging
- Load balancing across multiple deployments

LiteLLM exposes the Responses API natively through its own Responses API endpoint. The extension treats LiteLLM as a transparent proxy that speaks the same Responses API protocol on both sides. The extension does not construct provider-specific URLs, manage API versions, or handle provider authentication flows.

### 2.3 Evaluated Alternatives

Three extensions were evaluated. See [Appendix A](#16-appendix-a-evaluated-extensions) for details. None close the core gap. The gap is fundamental, not incremental.

---

## 3. Goals

1. Register LiteLLM-exposed models as native chat models in VS Code's Copilot Chat picker.
2. Speak the Responses API protocol natively end-to-end without transformation.
3. Surface reasoning strength controls in the native model picker for supported models.
4. Translate picker-selected reasoning configuration into backend request parameters.
5. Support streaming text responses.
6. Support tool calling where the selected model and backend endpoint support it.
7. Support image input for models configured with vision capability.
8. Display reasoning summaries when enabled and returned by the backend.
9. Store secrets in VS Code secret storage rather than plain settings.
10. Provide a model management UI for adding, editing, validating, and removing models.

---

## 4. Non-Goals

1. Replace the built-in Azure BYOK provider or any other built-in provider. This is a parallel provider.
2. Depend on the built-in `chatLanguageModels.json` path for runtime behavior.
3. Implement background Responses API workflows.
4. Implement image generation, computer use, or deployment management.
5. Handle provider-specific authentication directly. Authentication is delegated to LiteLLM.
6. Depend on VS Code providing a first-class native UI for selecting Responses API mode.

---

## 5. Requirements

### 5.1 Functional Requirements

| ID | Requirement | Priority |
|---|---|---|
| FR-1 | Register as a `LanguageModelChatProvider` with VS Code | P0 |
| FR-2 | Discover models from LiteLLM proxy via `/v1/models` | P0 |
| FR-3 | Send requests to LiteLLM `/v1/responses` using native Responses API format | P0 |
| FR-4 | Stream response events back to VS Code as native response parts | P0 |
| FR-5 | Expose `configurationSchema` for reasoning effort in picker-visible group | P1 |
| FR-6 | Read `options.modelConfiguration` and map to `reasoning.effort` in request | P1 |
| FR-7 | Support tool calling via `LanguageModelToolCallPart` and `LanguageModelToolResultPart` | P1 |
| FR-8 | Support vision input for models with vision capability | P1 |
| FR-9 | Collect and display reasoning summaries when enabled | P1 |
| FR-10 | Provide model manager webview for CRUD operations on model config | P1 |
| FR-11 | Test connectivity to LiteLLM proxy from model manager | P2 |
| FR-12 | Import legacy model definitions from `chatLanguageModels.json` | P2 |
| FR-13 | Log token usage internally for diagnostics | P2 |

### 5.2 Non-Functional Requirements

| ID | Requirement | Priority |
|---|---|---|
| NFR-1 | Never store raw API keys in settings JSON | P0 |
| NFR-2 | Require HTTPS endpoints for all model configurations | P0 |
| NFR-3 | Redact secrets from logs, errors, and telemetry | P0 |
| NFR-4 | Fail closed on invalid reasoning configuration | P0 |
| NFR-5 | Isolate all proposed API usage in a single compatibility layer | P1 |
| NFR-6 | Target VS Code Insiders with proposed API dependency declared | P1 |

---

## 6. Design Decisions

### Decision 1: Native Responses API Only

The extension speaks Responses API natively from end to end. No Chat Completions request is ever constructed. No transformation adapter exists between the extension and LiteLLM.

**Rationale:** The core value proposition is native Responses API support. Transforming at the extension layer defeats the purpose and introduces maintenance burden.

### Decision 2: LiteLLM as Transparent Proxy

The extension treats LiteLLM as a protocol-pass-through layer. LiteLLM handles provider connectivity, auth, and routing. The extension handles VS Code integration.

**Rationale:** LiteLLM already solves the hard problems of multi-provider routing, auth, and endpoint management. Rebuilding this in the extension is wasted effort.

### Decision 3: Picker-Driven Configuration

Reasoning effort is selected by the user in the native model picker, passed to the provider at request time via `options.modelConfiguration`, and mapped directly into the Responses API request body.

**Rationale:** This is the only path that provides a native, discoverable UI for reasoning controls without custom webviews or settings JSON editing.

### Decision 4: Work Around Proposed API Gating

The `chatProvider` proposed API is allow-listed to Microsoft and GitHub extensions only. The extension will work around this by either runtime patching of `product.json` or requiring the `--enable-proposed-api` CLI flag.

**Rationale:** There is no alternative path to register custom models in the Copilot Chat picker. Other third-party extensions in this workspace use the same workaround.

### Decision 5: LiteLLM-Only Authentication

The extension stores only LiteLLM proxy API keys in VS Code secret storage. Provider-specific authentication such as Entra ID is handled entirely by LiteLLM.

**Rationale:** LiteLLM already supports Entra ID, managed identity, and other auth flows. Adding direct auth handling in the extension would duplicate functionality and increase complexity.

---

## 7. Architecture

### 7.1 High-Level Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                        VS Code                               │
│  ┌─────────────┐  ┌──────────────┐  ┌─────────────────────┐ │
│  │ Model Picker│  │ Chat Interface│  │ Model Manager Panel │ │
│  └──────┬──────┘  └──────┬───────┘  └──────────┬──────────┘ │
│         │                │                     │            │
│  ┌──────▼────────────────▼─────────────────────▼──────────┐ │
│  │              Language Model Provider                     │ │
│  │  ┌─────────────┐  ┌──────────────┐  ┌───────────────┐  │ │
│  │  │ Model Store │  │ Request Builder│  │ Stream Parser │  │ │
│  │  └─────────────┘  └──────┬───────┘  └───────┬───────┘  │ │
│  └───────────────────────────┼──────────────────┼──────────┘ │
└──────────────────────────────┼──────────────────┼────────────┘
                               │                  │
                          ┌────▼──────────────────▼────┐
                          │      LiteLLM Proxy          │
                          │  ┌────────┐  ┌───────────┐  │
                          │  │ Router │  │ Auth Layer│  │
                          │  └───┬────┘  └───────────┘  │
                          └──────┼───────────────────────┘
                                 │
                    ┌────────────┼────────────┐
                    │            │            │
               ┌────▼────┐  ┌───▼────┐  ┌────▼─────┐
               │  Azure  │  │ OpenAI │  │ Anthropic│
               │ Foundry │  │        │  │          │
               └─────────┘  └────────┘  └──────────┘
```

### 7.2 Component Overview

| Component | Responsibility |
|---|---|
| Extension Bootstrap | Register provider, initialize storage, set up commands |
| Provider | Implement `LanguageModelChatProvider`; handle model discovery, request building, streaming |
| Model Store | Persist model definitions; store API key references; fire refresh events |
| Responses Client | HTTP interaction with LiteLLM; SSE stream parsing; error normalization |
| Model Manager Panel | Webview UI for model CRUD, validation, capability configuration, connectivity testing |

---

## 8. Component Design

### 8.1 Extension Bootstrap

- Registers the language model provider with VS Code on activation
- Initializes secret storage for API keys
- Registers commands: manage models, reload models, check connection, reset configuration
- Wires `onDidChangeLanguageModelChatInformation` emitter so model store changes trigger picker refresh

### 8.2 Provider

Implements `LanguageModelChatProvider` with three required methods:

**`provideLanguageModelChatInformation`**
- Reads model definitions from the model store
- Returns `LanguageModelChatInformation` for each model
- Includes `configurationSchema` for reasoning-capable models
- Caches results with TTL to avoid excessive proxy lookups

**`provideLanguageModelChatResponse`**
- Reads `options.modelConfiguration` for reasoning effort
- Converts VS Code chat messages to Responses API `input` items
- Builds request body with reasoning configuration, tools, and max output tokens
- Sends request via Responses Client
- Parses stream events and emits VS Code response parts
- Collects reasoning summary deltas if enabled

**`provideTokenCount`**
- Returns local token estimate for immediate UI response
- Optionally refines count via LiteLLM token counter endpoint in background

### 8.3 Model Store

- Reads and writes model definitions to VS Code settings
- Stores only API key references (secret IDs), never raw keys
- Validates model definitions on write
- Imports legacy definitions from `chatLanguageModels.json` when requested
- Emits change events that trigger provider refresh

### 8.4 Responses Client

- Builds request headers including authorization and optional cache-control
- Sends POST request to LiteLLM `/v1/responses`
- Parses SSE stream using a shared decoder
- Handles event types:
  - `response.output_text.delta` → text parts
  - `response.output_reasoning.delta` → reasoning summary buffer
  - `response.output_item.delta` with `function_call` → tool call buffering
  - `response.output_item.done` with `function_call` → completed tool calls
  - `response.completed` → usage metadata extraction
- Normalizes HTTP errors into user-meaningful messages

### 8.5 Model Manager Panel

- Webview panel for visual model management
- Supports add, edit, remove, duplicate operations
- Validates: HTTPS only, non-empty IDs, positive token limits, valid reasoning effort sets
- Configures capabilities: vision, tool calling, audio
- Configures reasoning: supported efforts, default effort, summary display toggle
- Tests connectivity to LiteLLM proxy and reports success or detailed error

---

## 9. Data Flow

### 9.1 Model Discovery Flow

1. Extension activates and registers provider
2. VS Code calls `provideLanguageModelChatInformation`
3. Provider reads model definitions from Model Store
4. Provider returns model metadata including `configurationSchema`
5. VS Code renders models in picker with reasoning controls where applicable

### 9.2 Chat Request Flow

1. User selects model in picker and optionally sets reasoning level
2. User sends chat message
3. VS Code calls `provideLanguageModelChatResponse` with messages and `modelConfiguration`
4. Provider extracts reasoning effort from `modelConfiguration`
5. Provider converts messages to Responses API `input` array
6. Provider builds request body with `reasoning.effort`, tools, `max_output_tokens`, `stream: true`
7. Responses Client sends request to LiteLLM `/v1/responses`
8. LiteLLM forwards to backend provider without protocol transformation
9. Backend streams response events through LiteLLM to Responses Client
10. Responses Client parses events and provider emits VS Code response parts
11. If reasoning summary is enabled and received, provider prepends formatted summary before first text chunk
12. On completion, provider extracts usage metadata and logs internally

---

## 10. Configuration Model

### 10.1 Model Definition

Each model is defined by a configuration record containing:

- `id`: Stable identifier used by the provider
- `name`: Human-readable display name in picker
- `endpoint`: LiteLLM proxy URL
- `apiVersion`: Optional API version string
- `apiKeySecretId`: Reference to key in VS Code secret storage
- `maxInputTokens`: Maximum input token limit
- `maxOutputTokens`: Maximum output token limit
- `capabilities`: Flags for vision, tool calling, audio
- `reasoning`: Optional block with supported flag, supported efforts array, default effort, and summary display toggle

### 10.2 Reasoning Configuration Schema

For reasoning-capable models, the provider exposes:

- Property name: `thinkingLevel` (or equivalent)
- Type: string enum
- Values: model-specific subset of `minimal`, `low`, `medium`, `high`, `xhigh`, `none`
- Default: per-model configured default
- Group: `navigation` (picker-visible)

### 10.3 Secret Storage

- API keys are stored in `ExtensionContext.secrets`
- Settings JSON contains only `apiKeySecretId` references
- Secret IDs are scoped per model or per backend

---

## 11. Error Handling

The provider normalizes backend failures into user-meaningful messages.

| Error Case | Behavior |
|---|---|
| Authentication failure | Clear message: check API key in model manager |
| Endpoint unreachable | Check LiteLLM proxy URL and network |
| Deployment not found | Verify model ID matches LiteLLM configuration |
| Unsupported reasoning effort | Fail closed with explicit error; do not silently fallback |
| Context too large | Report token count and suggest shorter input |
| Rate limiting | Report retry-after if available |
| Streaming interruption | Report partial response and error reason |

All errors are logged with redacted secrets. Raw error responses from the backend are sanitized before display.

---

## 12. Security

1. Never store raw API keys in settings JSON.
2. Redact secrets from logs, error messages, and telemetry.
3. Require HTTPS endpoints for all model configurations.
4. Treat reasoning summaries as potentially sensitive output.
5. Use a distinct provider identity to avoid confusion with built-in providers.
6. Isolate proposed API usage so it can be removed when APIs become public.

---

## 13. Testing Strategy

### 13.1 Unit Tests

- Model store read/write operations
- Request builder message conversion
- Stream parser event handling
- Token counting estimation
- Configuration validation rules

### 13.2 Integration Tests

- Mock LiteLLM server with canned Responses API responses
- End-to-end provider registration and model discovery
- Streaming response parsing with various event sequences
- Tool call buffering and emission
- Reasoning summary collection and display

### 13.3 Manual Tests

- Real LiteLLM proxy connection
- Model picker visibility and reasoning control display
- Actual chat requests with reasoning-capable models
- Model manager CRUD operations
- Connectivity test against live proxy

---

## 14. Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| `chatProvider` API never becomes public | Medium | High | Workaround is documented and isolated; can be removed if API opens |
| VS Code breaks proposed API in update | Medium | High | Pin supported VS Code version; monitor Insiders changelog |
| Responses API tool calling has edge cases | Medium | Medium | Phase 2 implementation with extensive testing; fallback to text mode |
| Reasoning summary policy changes | Low | Medium | Feature is toggleable; default off if uncertainty exists |
| LiteLLM Responses API has bugs | Low | Medium | Report upstream; fallback to Chat Completions is not supported by design |

---

## 15. Implementation Phases

### Phase One — Foundation

- Provider registration with VS Code (including workaround documentation)
- Static model store with secret storage integration
- Native Responses API text streaming without transformation
- Reasoning summary display
- Basic model manager for adding and editing models

### Phase Two — Advanced Features

- Native picker reasoning control through `configurationSchema`
- Tool calling support with partial delta buffering
- Import from built-in `chatLanguageModels.json`
- Connection testing in model manager

### Phase Three — Polish

- Context window usage tracking (internal logging)
- Enhanced token accounting
- Capability discovery and validation against LiteLLM model info

---

## 16. Appendix A: Evaluated Extensions

### A.1 LiteLLM Provider by Vivswan

- **Repository:** https://github.com/Vivswan/litellm-vscode-chat
- **Stars:** 23
- **Verdict:** Not suitable as a base. Chat Completions-only. No Responses API, no picker configuration schema, no reasoning controls.

### A.2 LiteLLM Connector for Copilot by Gethnet

- **Repository:** https://github.com/gethnet/litellm-connector-copilot
- **Installs:** 585
- **Verdict:** Not suitable as a base, but informative. Chat Completions-first architecture with transformation adapter to Responses API. Has valuable infrastructure patterns (SSE streaming, token counting, multi-backend, telemetry) but core protocol layer cannot be reused.

### A.3 Custom LLM Provider by milhaus123

- **Repository:** https://github.com/milhaus123/vscode-custom-llm-provider
- **Stars:** 2
- **Verdict:** Not suitable. Chat Completions-only. Optimized for Alibaba DashScope. No Responses API or reasoning controls.

### A.4 Assessment Summary

| Capability | Vivswan | Gethnet | Custom LLM | Required |
|---|---|---|---|---|
| Native Responses API without transformation | No | No | No | Yes |
| Picker-visible reasoning controls | No | No | No | Yes |
| Reasoning summary display | No | No | No | Yes |
| Streaming, tools, vision, secrets | Yes | Yes | Yes | Yes |
| Multi-backend support | No | Yes | Yes | Optional |
| Token tracking | No | Yes | No | Optional |

---

## 17. Appendix B: Proposed API Workaround

### B.6 Extension Identity

- **Display Name:** LiteLLM Reasoning Provider for Copilot Chat
- **Package Name:** `litellm-provider`
- **Publisher:** `agentic`
- **Repository:** `vscode-chat-litellm-provider`
- **Vendor ID:** `litellm-provider`

### B.1 The Problem

The `chatProvider` proposed API is gated by an allow-list in VS Code's `product.json`. Only Microsoft and GitHub extensions are permitted by default. Third-party extensions cannot use this API without a workaround.

### B.2 Option 1: Runtime Patching

The extension includes a patcher script that modifies VS Code's `product.json` to add the extension's identifier to `extensionEnabledApiProposals`. This approach is used by other extensions in this workspace. It requires elevated permissions and must be reapplied after each VS Code update.

### B.3 Option 2: CLI Flag

Users launch VS Code with `--enable-proposed-api <extension-id>`. This is clean for development and testing but impractical for daily use.

### B.4 Documentation Requirement

The extension's README must clearly document the workaround, explain why it is necessary, and provide step-by-step instructions. Users must understand that this is a limitation of VS Code's current API gating, not a limitation of the extension.

### B.5 Future-Proofing

All proposed API usage is isolated in a single compatibility layer. When the `chatProvider` API becomes publicly available, the workaround can be removed without architectural changes.
