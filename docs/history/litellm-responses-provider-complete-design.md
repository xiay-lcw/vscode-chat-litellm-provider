# LiteLLM Responses Provider — Complete Design Document

**Version:** 3.0  
**Date:** April 25, 2026  
**Status:** Draft  

---

## 1. Executive Summary

This document describes a new Visual Studio Code extension that registers language models exposed through a LiteLLM proxy as native chat models in the Copilot Chat model picker, routes requests through the Responses API natively, and exposes reasoning controls directly in the picker interface.

The extension is necessary because all existing third-party extensions that connect to LiteLLM or OpenAI-compatible endpoints were evaluated and found unsuitable. They either speak Chat Completions exclusively, transform requests from Chat Completions to Responses API at the extension layer, or lack native picker configuration schema support for reasoning effort. None allow the extension to speak the native Responses API protocol end-to-end without transformation.

With a LiteLLM proxy already deployed to handle provider connectivity, authentication, model discovery, and routing, the extension can focus purely on the VS Code integration layer: provider registration, picker-visible reasoning controls, native Responses API request shaping, and reasoning summary display.

---

## 2. Background and Problem Statement

### 2.1 The Gap in Existing Extensions

Existing VS Code extensions that connect to LiteLLM or OpenAI-compatible endpoints fall into two categories, both insufficient:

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

LiteLLM exposes the Responses API natively through its own Responses API endpoint. This means the extension does not need to construct provider-specific URLs, manage API versions, or handle provider authentication flows. The extension treats LiteLLM as a transparent proxy that speaks the same Responses API protocol on both sides.

### 2.3 The Core Constraint

The extension must speak the native Responses API protocol directly. It must not build Chat Completions requests and transform them into Responses API format at the extension layer. This constraint eliminates all existing extensions that were evaluated, because every one of them is architected around Chat Completions as the primary request shape.

The extension is provider-agnostic at the backend level. It speaks to LiteLLM, and LiteLLM handles provider-specific connectivity. The extension's concern is the VS Code integration layer only.

---

## 3. Evaluation of Existing Solutions

Three categories of existing extensions were evaluated.

### 3.1 LiteLLM Provider by Vivswan

**Repository:** https://github.com/Vivswan/litellm-vscode-chat  
**Verdict:** Not suitable as a base. This is a mature TypeScript extension with solid diagnostics, multimodal support, tool calling, streaming, prompt caching for Claude models, and a status bar indicator. It is designed around a single LiteLLM proxy and speaks Chat Completions exclusively. It does not support the Responses API natively, native picker configuration schema, or reasoning-specific controls. Forking it would require rewriting the core request and response layer.

### 3.2 LiteLLM Connector for Copilot by Gethnet

**Repository:** https://github.com/gethnet/litellm-connector-copilot  
**Verdict:** Not suitable as a base, but informative. This is the most advanced existing option. It supports multi-backend aggregation, real-time token tracking, V2 Chat Provider APIs for thinking parts, and an experimental Responses API mode. However, its architecture is fundamentally Chat Completions-first. When Responses API mode is enabled, it builds a Chat Completions request first, then transforms it into Responses API format via an adapter layer. It also lacks native picker configuration schema for reasoning effort. Its value lies in infrastructure patterns such as SSE streaming handlers, token counting, and telemetry, which can inform the new implementation but cannot be reused directly for the core protocol layer.

Notably, this extension does support multi-backend aggregation, which is a useful pattern for connecting to multiple LiteLLM proxy instances simultaneously.

### 3.3 Custom LLM Provider by milhaus123

**Repository:** https://github.com/milhaus123/vscode-custom-llm-provider  
**Verdict:** Not suitable. This extension targets any OpenAI-compatible endpoint and supports multi-provider configuration. It is optimized for Alibaba DashScope and Qwen models. It speaks Chat Completions only and has no concept of Responses API semantics, reasoning controls, or native picker configuration.

### 3.4 Assessment Summary

| Capability | Vivswan | Gethnet | Custom LLM | Requirement |
|---|---|---|---|---|
| Native Responses API without transformation | No | No | No | Required |
| Picker-visible reasoning controls | No | No | No | Required |
| Reasoning summary display | No | No | No | Required |
| Provider-specific endpoint handling | No | No | No | Handled by LiteLLM |
| Streaming, tools, vision, secrets | Yes | Yes | Yes | Required |
| Multi-backend support | No | Yes | Yes | Optional |
| Token tracking | No | Yes | No | Optional |

None of the existing extensions close the core gap. The gap is fundamental, not incremental. A new extension is required.

---

## 4. Architectural Principles

1. **Native Protocol Only.** The extension speaks Responses API natively from end to end. No Chat Completions request is ever constructed. No transformation adapter exists between the extension and LiteLLM.

2. **LiteLLM as Transparent Proxy.** The extension treats LiteLLM as a protocol-pass-through layer. LiteLLM handles provider connectivity, auth, and routing. The extension handles VS Code integration.

3. **Picker-Driven Configuration.** Reasoning effort is selected by the user in the native model picker, passed to the provider at request time, and mapped directly into the Responses API request body.

4. **Provider-Managed Request Shaping.** The extension owns how VS Code chat messages are mapped to Responses API input items, how tool definitions are mapped to Responses API function tools, and how reasoning configuration is injected.

5. **Fail Closed on Invalid Configuration.** If the user selects a reasoning effort that the model does not support, the request fails with a clear error rather than silently falling back to an arbitrary default.

---

## 5. System Design

### 5.1 Components

The extension consists of five conceptual components.

**Extension Bootstrap.** This component registers the language model provider with VS Code, initializes secret storage, sets up commands for the model manager, and wires event emitters so that changes to model configuration trigger picker refreshes.

**Provider.** This is the core component implementing the Language Model Chat Provider interface. It returns model metadata from persistent storage, exposes per-model configuration schema for picker-visible settings, reads the selected configuration at request time, converts VS Code chat messages into Responses API input items, and streams backend events back into VS Code response parts.

**Model Store.** This component owns persisted model configuration. It reads and writes model definitions, stores API key references rather than raw keys, imports legacy definitions from the built-in chat language models JSON file when requested, and fires provider refresh events when definitions change.

**Responses Client.** This component owns HTTP interaction with LiteLLM. It builds request headers, sends streaming Responses API requests to the LiteLLM proxy, parses server-sent event streams, normalizes backend errors into user-meaningful messages, and extracts usage metadata when available.

**Model Manager Panel.** This component provides a webview-based user interface for managing models. It supports adding, editing, removing, duplicating, and validating models. It configures capability flags, supported reasoning efforts, default effort levels, and reasoning summary display preferences. It also tests connectivity to the LiteLLM proxy.

### 5.2 Data Flow

1. The user opens the model manager and adds one or more models exposed through the LiteLLM proxy, specifying endpoint details, token limits, capabilities, and reasoning configuration.
2. The provider reads these definitions from the model store and exposes them through the model discovery interface.
3. The user opens Copilot Chat and selects a model from the provider.
4. If the model supports reasoning, the picker displays a reasoning level control based on the model's configuration schema.
5. The user sends a chat message. VS Code passes the selected reasoning configuration to the provider as part of the request options.
6. The provider maps the VS Code chat message history into Responses API input items, injects the reasoning configuration into the request body, and sends it to the LiteLLM proxy.
7. LiteLLM forwards the request to the configured backend provider without transforming the protocol.
8. The backend provider streams response events back through LiteLLM to the extension.
9. The provider parses the stream, converting text deltas, reasoning deltas, tool call deltas, and completion events into VS Code response parts.
10. If reasoning summary display is enabled and the backend returns a summary, the provider prepends a formatted summary block before the first assistant text chunk.

---

## 6. Provider Integration Model

### 6.1 Model Registration

Each configured model is exposed through the provider's model discovery method. Every model definition includes a stable identifier, a display name, token limits, capability flags for vision and tool calling, and an optional configuration schema for picker-visible settings.

### 6.2 Native Reasoning Control

For reasoning-capable models, the provider exposes a configuration schema property representing reasoning effort. This property is an enumerated string with a default value, human-readable labels, and placement in the picker-visible configuration group.

During request handling, the provider reads the selected value from the request options and maps it to the backend request field. The exact mapping places the value inside a reasoning block in the Responses API request body.

### 6.3 Responses API Mode

Models registered by this extension always use Responses API. There is no user-facing toggle between Chat Completions and Responses API. This is a deliberate simplification for version one.

---

## 7. Configuration Model

Each model is defined by a configuration record containing the following fields.

- A stable identifier used internally by the provider.
- A human-readable display name shown in the picker.
- The LiteLLM proxy endpoint URL.
- An optional API version string.
- A reference to the API key stored in VS Code secret storage.
- Maximum input and output token limits.
- Capability flags indicating whether the model supports vision, tool calling, and audio input.
- An optional reasoning configuration block containing:
  - Whether reasoning is supported.
  - The set of supported reasoning effort values.
  - The default reasoning effort.
  - Whether reasoning summary display is enabled.

API keys must never be stored in plain settings JSON. Only secret storage references are persisted in settings.

---

## 8. Request and Response Mapping

### 8.1 Input Mapping

The provider receives VS Code chat request messages and converts them into Responses API input items according to the following rules.

- User text messages become user input text items.
- Assistant history messages become assistant content items.
- Image attachments become input image items when the model's capability flags indicate vision support.
- Tool definitions from VS Code are mapped to Responses API function tools.
- Tool results are mapped back into the conversation format expected by the backend, ensuring proper sequencing of function calls and their outputs.

The request body sent to LiteLLM includes the model identifier, the input array, optional reasoning configuration, optional tools and tool choice, maximum output tokens, and a streaming flag.

### 8.2 Output Mapping

The provider handles the following event classes from the streaming response.

- Output text deltas, which are forwarded as text response parts.
- Reasoning or thought deltas, which are collected into a buffer for potential summary display.
- Tool call deltas, which are buffered until complete and then emitted as tool call response parts.
- Completion events, which trigger usage metadata extraction.
- Error events, which are normalized into user-facing error messages.

Version one prioritizes reliable text streaming. Tool calling is phase two. Reasoning summary display is phase three.

---

## 9. Reasoning Summary Behavior

Reasoning summaries are treated as a separate feature from reasoning effort configuration.

When enabled for a model, the provider collects reasoning summary deltas in a buffer during streaming. Raw chain-of-thought is not exposed. If the backend returns a summary and the feature is enabled, the provider prepends a short markdown blockquote containing the summary text before the first assistant text chunk.

This behavior is configurable per model and disabled by default if there is any uncertainty about backend policy or behavior.

---

## 10. Model Manager Requirements

The model manager user interface must support the following operations.

- Adding a new model.
- Editing an existing model.
- Removing a model.
- Duplicating a model.
- Importing model definitions from the existing built-in chat language models JSON file.
- Validating the endpoint URL and API version.
- Storing API keys in VS Code secret storage.
- Configuring token limits.
- Configuring capability flags for vision, tool calling, and audio.
- Configuring supported reasoning efforts and the default effort.
- Toggling reasoning summary display.
- Testing connectivity to the LiteLLM proxy.

Validation rules include requiring HTTPS endpoints, non-empty identifiers and display names, positive token limits, default reasoning efforts that are members of the supported set, and preventing vision from being enabled for models known not to support image input.

---

## 11. Security Requirements

1. Never store raw API keys in settings JSON.
2. Redact secrets from logs, error messages, and telemetry.
3. Require HTTPS endpoints for all model configurations.
4. Treat reasoning summaries as potentially sensitive output.
5. Use a distinct provider identity to avoid confusion with the built-in Azure BYOK provider.

---

## 12. Error Handling

The provider normalizes backend failures into user-meaningful messages for the following cases.

- Authentication failure.
- Endpoint unreachable.
- Deployment not found.
- Unsupported reasoning effort.
- Context too large.
- Rate limiting.
- Streaming interruption.

The provider fails closed on invalid reasoning configuration. If the selected picker value is not in the model's supported efforts list, the request is rejected with a clear error rather than silently substituting a fallback.

---

## 13. Compatibility and Risk

### 13.1 Proposed API Risk

The native picker reasoning control depends on proposed VS Code APIs for chat provider configuration schema. This path is not part of the stable API surface. The extension must target VS Code Insiders and declare its dependency on the proposed APIs explicitly. A fallback plan is required if the proposed API is unavailable in a given build.

### 13.2 Fallback Behavior

If picker-visible configuration is unavailable, the extension continues to register models. Reasoning effort falls back to the per-model default stored in extension settings. The model manager remains the authoritative place to change reasoning effort when native picker controls are not present.

---

## 14. Implementation Phases

### Phase One

- Provider registration with VS Code, including product.json allow-list patching or CLI flag documentation.
- Static model store with secret storage integration.
- Native Responses API text streaming without transformation.
- Reasoning summary display.
- Basic model manager for adding and editing models.

### Phase Two

- Native picker reasoning control through configuration schema.
- Tool calling support.
- Import from built-in chat language models JSON.
- Connection testing in the model manager.

### Phase Three

- Context window usage tracking.
- Enhanced token accounting.
- Capability discovery and validation against LiteLLM model info.

---

## 15. Context Window Usage Tracking

VS Code contains an internal context window widget in the chat input that displays token usage. Supporting this feature requires the following.

### 15.1 Backend Requirements

The Responses API returns usage metadata in the completion event. The provider must capture input tokens and output tokens from this event during streaming.

### 15.2 Extension Requirements

The `languageModelDataPart` proposed API is not exposed to third-party extensions. It exists only as an internal Copilot class. Therefore, the extension cannot emit usage data through the standard VS Code API surface.

The extension should instead:
- Log usage data internally for diagnostics and telemetry.
- Emit usage information as a text part at the end of the response stream when a debug or diagnostics mode is enabled.
- Monitor VS Code updates for any future exposure of usage reporting APIs to third-party providers.

### 15.3 UI Visibility

The context window widget is designed for internal Copilot providers. Third-party extensions cannot feed data into it through public APIs. The extension should not rely on this widget being visible.

### 15.4 Fallback

Usage tracking is logged internally regardless of UI visibility. If future VS Code versions expose usage APIs, the extension can be updated to support them without architectural changes.

---

## 16. Open Questions — Resolved

The following questions have been resolved through investigation and decision.

### 16.1 Proposed API Gating — RESOLVED

**Question:** Whether the target VS Code Insiders build exposes the required proposed API to third-party extensions without additional gating.

**Finding:** The `chatProvider` proposed API is gated by an allow-list in `product.json`. Only Microsoft and GitHub extensions are permitted by default.

**Decision:** The extension will work around this gating by either patching `product.json` at runtime or requiring users to launch VS Code with the `--enable-proposed-api` CLI flag. This is the same approach used by other third-party chat provider extensions in this workspace. Documentation must clearly explain the workaround.

### 16.2 Tool Calling Mapping — RESOLVED

**Question:** How much of Responses API tool calling maps cleanly onto VS Code agent flows in practice.

**Finding:** The mapping is clean for basic tool calling. Function names, arguments JSON, and call IDs map directly to VS Code's `LanguageModelToolCallPart`. The main complexity is buffering partial `function_call` deltas from the Responses API stream before emitting complete tool call parts to VS Code.

**Decision:** Tool calling is feasible and remains in Phase 2.

### 16.3 Reasoning Summary Display — RESOLVED

**Question:** Whether reasoning summary display should be enabled at all in version one.

**Decision:** Yes. Reasoning summary display is required and moved to Phase 1.

### 16.4 Authentication — RESOLVED

**Question:** Whether provider-specific authentication such as Entra ID should be included in version 1 or deferred.

**Decision:** The extension relies entirely on LiteLLM for authentication. Only LiteLLM proxy API keys are stored in VS Code secret storage. Direct provider authentication is out of scope.

---

## 17. Proposed API Workaround Strategy

Because the `chatProvider` proposed API is allow-listed to Microsoft and GitHub extensions only, the extension requires one of the following workarounds to function.

### 17.1 Runtime Patching

The extension can include a patcher script that modifies VS Code's `product.json` to add the extension's identifier to the `extensionEnabledApiProposals` list. This approach is used by other extensions in this workspace. It requires elevated permissions and must be applied after each VS Code update.

### 17.2 CLI Flag

Users can launch VS Code with the `--enable-proposed-api <extension-id>` flag. This is the cleanest approach for development and testing but is impractical for daily use.

### 17.3 Documentation Requirement

The extension's README must clearly document the workaround, explain why it is necessary, and provide step-by-step instructions. Users must understand that this is a limitation of VS Code's current API gating, not a limitation of the extension.

### 17.4 Future-Proofing

The extension should be designed so that when the `chatProvider` API becomes publicly available, the workaround can be removed without architectural changes. All proposed API usage should be isolated in a single compatibility layer.

---

## 18. Bottom Line

This extension is designed as a real language model provider, not as a thin wrapper around static BYOK JSON or a fork of an existing Chat Completions extension.

The critical implementation decision is to use the provider configuration schema path so reasoning-capable models can expose native picker controls, then map the selected configuration into Responses API request parameters that flow transparently through LiteLLM to whatever backend provider is configured.

That is the part the built-in JSON path cannot do cleanly, and it is the main reason this extension is worth building.
