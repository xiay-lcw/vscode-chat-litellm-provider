# Next Steps — LiteLLM Reasoning Provider for Copilot Chat

> Status as of May 16, 2026. Items marked ✅ are done; remaining items are future work.

---

## 1. Runtime Validation ✅

All validated in VS Code Insiders 1.121.0 via electron-harness Docker container and native Windows.

- ✅ Provider registration and model discovery (16 models)
- ✅ End-to-end chat streaming via WSL stdio bridge
- ✅ Reasoning blocks render as native collapsible `LanguageModelThinkingPart`
- ✅ Tool calling (function_call delta buffering + emission)
- ✅ Model Manager webview (endpoint + key configuration)
- ✅ Workbench patcher for `chatProvider` proposed API

---

## 2. Completed Work

| Feature | Status |
|---|---|
| WSL stdio bridge (`wsl+unix://`, `wsl://`) | ✅ v0.1.23 |
| Native `LanguageModelThinkingPart` for reasoning | ✅ v0.1.23 |
| Endpoint validation for private/Docker IPs | ✅ v0.1.10 |
| API key auto-migration on endpoint change | ✅ v0.1.17 |
| `diagnoseNetwork` command | ✅ v0.1.14 |
| Bridge abort signal propagation | ✅ v0.1.15 |
| Bridge startup mutex + crash-loop protection | ✅ v0.1.15 |
| 107 unit tests | ✅ |

---

## 3. Future Work

### 3.1 Testing

- [ ] Add integration test for WslBridge (mock child_process.spawn)
- [ ] Add test for `modelManagerPanel.ts` (mock webview API)
- [ ] Add test for `patcher.ts` (mock filesystem)
- [ ] E2E harness test for full chat round-trip

### 3.2 Hardening

- [ ] Audit all `as any` casts in `provider.ts` — replace with typed guards
- [ ] Cache `fetchModels` results with TTL to avoid repeated discovery calls
- [ ] Profile token counting — `gpt-tokenizer` may be slow on large inputs
- [ ] Add rate-limit retry logic for 429 responses

### 3.3 Features

- [ ] Support `configurationSchema` in model info for picker-driven reasoning effort
- [ ] Add screenshots/gifs to README
- [ ] Document `thinkingLevel` configuration for end users
- [ ] Add troubleshooting section to README

### 3.4 Distribution

- [ ] Marketplace publishing (requires stable `chatProvider` API graduation)
- [ ] Cross-platform testing (macOS, Linux native — WSL bridge is Windows-only)

---

## 5. Future Enhancements

| Priority | Feature | Notes |
|---|---|---|
| P1 | Picker-driven reasoning controls | Depends on `configurationSchema` API availability |
| P1 | Tool calling full implementation | Map `options.tools` and `toolMode` correctly |
| P2 | Multi-endpoint support | Currently uses first model's endpoint for discovery |
| P2 | Token count refinement via `/tokenize` | Optional LiteLLM endpoint call |
| P2 | Model filtering by capability | Filter picker by vision/tools/reasoning |
| P3 | Telemetry | Usage metrics, error reporting (opt-in) |
| P3 | Localization | i18n for webview UI and error messages |

---

## 6. Debugging Tips

### Enable Verbose Logging

Add to your VS Code `settings.json`:

```json
{
  "litellm-provider.logLevel": "debug"
}
```

### Inspect Proposed API Registration

Open DevTools (Help → Toggle Developer Tools) and check:

```js
// In console
vscode.lm.registerLanguageModelChatProvider
// Should be a function
```

### Check product.json Patch

```bash
cat /usr/share/code-insiders/resources/app/product.json | grep -A 2 "extensionEnabledApiProposals"
# Should contain: "agentic.litellm-provider": ["chatProvider"]
```

### Test LiteLLM Proxy Directly

```bash
curl https://your-litellm-proxy/v1/models \
  -H "Authorization: Bearer your-api-key"

curl https://your-litellm-proxy/v1/responses \
  -H "Authorization: Bearer your-api-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","input":[{"role":"user","content":"hello"}],"stream":true}'
```

---

*Last updated: April 25, 2026*
