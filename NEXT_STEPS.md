# Next Steps — LiteLLM Reasoning Provider for Copilot Chat

> Post-implementation checklist for runtime validation, hardening, and release.

---

## 1. Runtime Validation (Do First)

These steps verify the extension actually works inside VS Code Insiders.

### 1.1 Launch VS Code Insiders with Proposed API

```bash
code-insiders --enable-proposed-api agentic.litellm-provider /path/to/test/workspace
```

Or run the patcher command after install:
- Open Command Palette → **"LiteLLM Provider: Enable Proposed API Patch"**
- Restart VS Code when prompted

### 1.2 Verify Provider Registration

1. Open **Output** panel → select **"LiteLLM Provider"** channel
2. Look for: `registerLanguageModelChatProvider('litellm', ...)` success log
3. Open Copilot Chat → model picker → confirm LiteLLM models appear

### 1.3 Test End-to-End Chat

1. Add a model via **"Manage LiteLLM Models"**
2. Enter a valid LiteLLM proxy endpoint and API key
3. Click **"Test Connection"** — should show model count
4. Open Copilot Chat, select your model, send a message
5. Verify:
   - Text streams back
   - Reasoning appears (if model supports it and `thinkingLevel` is set)
   - No Chat Completions adapter errors in logs

### 1.4 Verify Reasoning Controls

1. Configure a model with `reasoning.supported = true` and `efforts = ['low', 'medium', 'high']`
2. In Copilot Chat, set `thinkingLevel` in `modelOptions` (exact mechanism depends on VS Code UI)
3. Check LiteLLM proxy logs — request body should contain `reasoning: { effort: 'medium' }`
4. Verify reasoning deltas appear in the chat response

---

## 2. Known Issues to Validate

| Issue | How to Check | Expected Behavior |
|---|---|---|
| `chatProvider` needs bundle patch? | Register provider without bundle patch | If `registerLanguageModelChatProvider` throws, bundle patch is needed |
| `modelOptions['thinkingLevel']` key name | Inspect actual VS Code request | Confirm the key name matches what VS Code sends |
| `configurationSchema` availability | Check `@types/vscode` in Insiders | If present, add to `LiteLLMModelInfo` for picker-driven reasoning |
| `languageModelChatProviders` contribution point | Check VS Code dev tools | Confirm the contribution is recognized |

---

## 3. Hardening (Before Release)

### 3.1 Security

- [ ] Add URL parsing for endpoint validation (not just `startsWith('https://')`)
- [ ] Add structural validation for `output_item.delta`/`done` `item` shape
- [ ] Audit all `as any` casts in `provider.ts` — replace with typed guards
- [ ] Verify no raw API keys in any log output (grep `src/` for `apiKey`, `token`, `secret`)

### 3.2 Error Handling

- [ ] Add specific error codes for all HTTP status mappings in Provider
- [ ] Handle `fetchModels` malformed JSON more gracefully
- [ ] Add timeout for `fetchModels` and `streamResponse`
- [ ] Surface SSE parse errors to user with actionable messages

### 3.3 Performance

- [ ] Cache `fetchModels` results with TTL to avoid repeated discovery calls
- [ ] Add debounce to model store `onDidChange` firing
- [ ] Profile token counting — `gpt-tokenizer` may be slow on large inputs

### 3.4 Testing

- [ ] Add integration test for full `activate()` → chat request flow
- [ ] Add test for `modelManagerPanel.ts` (mock webview API)
- [ ] Add test for `patcher.ts` (mock filesystem)
- [ ] Test legacy import with real `chatLanguageModels.json` file

---

## 4. Release Checklist

### 4.1 Packaging

```bash
cd vscode-extensions/litellm-provider
npm run package
# Produces dist/extension.js (minified)
```

### 4.2 VSIX Build

```bash
npm install -g @vscode/vsce
vsce package
# Produces litellm-provider-0.1.0.vsix
```

### 4.3 Pre-Release Validation

- [ ] Install `.vsix` in clean VS Code Insiders profile
- [ ] Verify activation without dev dependencies
- [ ] Test on Windows, macOS, and Linux
- [ ] Test with different LiteLLM proxy configurations

### 4.4 Documentation

- [ ] Add screenshots/gifs to README
- [ ] Document `thinkingLevel` configuration for users
- [ ] Add troubleshooting section (common errors and fixes)
- [ ] Document the `product.json` patching workaround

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
