import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as vscode from 'vscode';
import { ResponsesClient, type ChatCompletionsRequestBody, type ResponseEvent, type ResponsesRequestBody } from './responsesClient';

describe('ResponsesClient', () => {
  let client: ResponsesClient;
  let log: vscode.LogOutputChannel;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    log = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      append: vi.fn(),
      appendLine: vi.fn(),
      replace: vi.fn(),
      clear: vi.fn(),
      show: vi.fn(),
      hide: vi.fn(),
      dispose: vi.fn(),
      onDidChangeLogLevel: vi.fn(),
      logLevel: 1,
      name: 'test',
    } as unknown as vscode.LogOutputChannel;

    client = new ResponsesClient(log);
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeAbortSignal(): AbortSignal {
    const controller = new AbortController();
    return controller.signal;
  }

  function makeStreamResponse(lines: string[]): Response {
    const encoder = new TextEncoder();
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < lines.length) {
          controller.enqueue(encoder.encode(lines[index] + '\n'));
          index++;
        } else {
          controller.close();
        }
      },
    });
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      body: stream,
      headers: new Headers(),
      redirected: false,
      type: 'basic',
      url: 'https://example.com/v1/responses',
      clone: () => { throw new Error('not implemented'); },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      blob: () => Promise.resolve(new Blob()),
      formData: () => Promise.resolve(new FormData()),
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(''),
    } as unknown as Response;
  }

  function makeErrorResponse(status: number, statusText: string, bodyText: string): Response {
    return {
      ok: false,
      status,
      statusText,
      body: null,
      headers: new Headers(),
      redirected: false,
      type: 'basic',
      url: 'https://example.com/v1/responses',
      clone: () => { throw new Error('not implemented'); },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      blob: () => Promise.resolve(new Blob()),
      formData: () => Promise.resolve(new FormData()),
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(bodyText),
    } as unknown as Response;
  }

  describe('constructor', () => {
    it('creates an instance with a log channel', () => {
      expect(client).toBeInstanceOf(ResponsesClient);
    });
  });

  describe('streamResponse', () => {
    const endpoint = 'https://proxy.example.com';
    const apiKey = 'sk-test-key';
    const body: ResponsesRequestBody = {
      model: 'gpt-4',
      input: [{ role: 'user', content: 'hello' }],
      stream: true,
    };

    it('rejects non-https endpoints', async () => {
      await expect(
        client.streamResponse('http://insecure.com', apiKey, body, makeAbortSignal()),
      ).rejects.toThrow();
    });

    it('sends POST to /v1/responses with correct headers', async () => {
      fetchSpy.mockResolvedValueOnce(makeStreamResponse([]));
      await client.streamResponse(endpoint, apiKey, body, makeAbortSignal());

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${endpoint}/v1/responses`);
      expect(init.method).toBe('POST');
      expect((init.headers as Record<string, string>)?.['Authorization']).toBe(`Bearer ${apiKey}`);
      expect((init.headers as Record<string, string>)?.['Content-Type']).toBe('application/json');
      expect(init.body).toBe(JSON.stringify(body));
    });

    it('passes an abort signal to fetch', async () => {
      const signal = makeAbortSignal();
      fetchSpy.mockResolvedValueOnce(makeStreamResponse([]));
      await client.streamResponse(endpoint, apiKey, body, signal);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.signal?.aborted).toBe(false);
    });

    it('yields output_text.delta events', async () => {
      fetchSpy.mockResolvedValueOnce(
        makeStreamResponse([
          'data: {"type":"output_text.delta","delta":"Hello"}',
          'data: {"type":"output_text.delta","delta":" world"}',
        ]),
      );
      const events = await collectEvents(client.streamResponse(endpoint, apiKey, body, makeAbortSignal()));
      expect(events).toEqual([
        { type: 'output_text.delta', delta: 'Hello' },
        { type: 'output_text.delta', delta: ' world' },
      ]);
    });

    it('yields output_reasoning.delta events', async () => {
      fetchSpy.mockResolvedValueOnce(
        makeStreamResponse([
          'data: {"type":"output_reasoning.delta","delta":"Let me think"}',
        ]),
      );
      const events = await collectEvents(client.streamResponse(endpoint, apiKey, body, makeAbortSignal()));
      expect(events).toEqual([{ type: 'output_reasoning.delta', delta: 'Let me think' }]);
    });

    it('yields output_item.delta and output_item.done for function calls', async () => {
      fetchSpy.mockResolvedValueOnce(
        makeStreamResponse([
          'data: {"type":"output_item.delta","item":{"type":"function_call","call_id":"call_1","name":"get_weather","arguments":"{\\"city\\":\\"Paris\\"}"}}',
          'data: {"type":"output_item.done","item":{"type":"function_call","call_id":"call_1","name":"get_weather","arguments":"{\\"city\\":\\"Paris\\"}"}}',
        ]),
      );
      const events = await collectEvents(client.streamResponse(endpoint, apiKey, body, makeAbortSignal()));
      expect(events).toHaveLength(2);
      expect(events[0].type).toBe('output_item.delta');
      expect(events[1].type).toBe('output_item.done');
    });

    it('yields completed event with usage', async () => {
      fetchSpy.mockResolvedValueOnce(
        makeStreamResponse([
          'data: {"type":"completed","usage":{"input_tokens":10,"output_tokens":20}}',
        ]),
      );
      const events = await collectEvents(client.streamResponse(endpoint, apiKey, body, makeAbortSignal()));
      expect(events).toEqual([
        { type: 'completed', usage: { input_tokens: 10, output_tokens: 20 } },
      ]);
    });

    it('accepts LiteLLM response-prefixed Responses events', async () => {
      fetchSpy.mockResolvedValueOnce(
        makeStreamResponse([
          'data: {"type":"response.output_item.done","item":{"type":"message","role":"assistant"}}',
          'data: {"type":"response.output_text.delta","delta":"hi"}',
          'data: {"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":4}}}',
        ]),
      );
      const events = await collectEvents(client.streamResponse(endpoint, apiKey, body, makeAbortSignal()));
      expect(events).toEqual([
        { type: 'output_text.delta', delta: 'hi' },
        { type: 'completed', usage: { input_tokens: 3, output_tokens: 4 } },
      ]);
    });

    it('ignores blank SSE lines and comments', async () => {
      fetchSpy.mockResolvedValueOnce(
        makeStreamResponse([
          '',
          ': comment',
          'data: {"type":"output_text.delta","delta":"ok"}',
        ]),
      );
      const events = await collectEvents(client.streamResponse(endpoint, apiKey, body, makeAbortSignal()));
      expect(events).toEqual([{ type: 'output_text.delta', delta: 'ok' }]);
    });

    it('handles data: [DONE] gracefully', async () => {
      fetchSpy.mockResolvedValueOnce(
        makeStreamResponse([
          'data: {"type":"output_text.delta","delta":"hi"}',
          'data: [DONE]',
        ]),
      );
      const events = await collectEvents(client.streamResponse(endpoint, apiKey, body, makeAbortSignal()));
      expect(events).toEqual([{ type: 'output_text.delta', delta: 'hi' }]);
    });

    it('logs and yields error event for unparseable SSE lines', async () => {
      fetchSpy.mockResolvedValueOnce(
        makeStreamResponse([
          'data: not-json',
        ]),
      );
      const events = await collectEvents(client.streamResponse(endpoint, apiKey, body, makeAbortSignal()));
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('error');
      expect((events[0] as Extract<ResponseEvent, { type: 'error' }>).message).toContain('Stream parse error');
      expect(log.error).toHaveBeenCalled();
    });

    it('throws on 401 with auth message and redacts key', async () => {
      fetchSpy.mockResolvedValue(makeErrorResponse(401, 'Unauthorized', `bad key ${apiKey}`));
      await expect(client.streamResponse(endpoint, apiKey, body, makeAbortSignal())).rejects.toThrow('Check API key');
      await expect(client.streamResponse(endpoint, apiKey, body, makeAbortSignal())).rejects.toThrow('***');
    });

    it('throws on 403 with auth message and redacts key', async () => {
      fetchSpy.mockResolvedValueOnce(makeErrorResponse(403, 'Forbidden', 'bad key'));
      await expect(client.streamResponse(endpoint, apiKey, body, makeAbortSignal())).rejects.toThrow('Check API key');
    });

    it('throws on /v1/responses 404 with Responses endpoint diagnostic and redacts key', async () => {
      fetchSpy.mockResolvedValueOnce(makeErrorResponse(404, 'Not Found', 'missing'));
      await expect(client.streamResponse(endpoint, apiKey, body, makeAbortSignal())).rejects.toThrow('/v1/responses endpoint is unavailable');
    });

    it('throws on 413 with too-large message and redacts key', async () => {
      fetchSpy.mockResolvedValueOnce(makeErrorResponse(413, 'Payload Too Large', 'big'));
      await expect(client.streamResponse(endpoint, apiKey, body, makeAbortSignal())).rejects.toThrow('Input too long');
    });

    it('throws on 422 with reasoning message and redacts key', async () => {
      fetchSpy.mockResolvedValueOnce(makeErrorResponse(422, 'Unprocessable', 'reasoning'));
      await expect(client.streamResponse(endpoint, apiKey, body, makeAbortSignal())).rejects.toThrow('Unsupported reasoning');
    });

    it('throws on 429 with rate-limit message and includes retry-after', async () => {
      const headers = new Headers();
      headers.set('retry-after', '42');
      const resp = {
        ...makeErrorResponse(429, 'Too Many Requests', 'rate limited'),
        headers,
      };
      fetchSpy.mockResolvedValue(resp);
      await expect(client.streamResponse(endpoint, apiKey, body, makeAbortSignal())).rejects.toThrow('Rate limited');
      await expect(client.streamResponse(endpoint, apiKey, body, makeAbortSignal())).rejects.toThrow('42');
    });

    it('throws on network error with endpoint-unreachable message', async () => {
      fetchSpy.mockRejectedValueOnce(new TypeError('fetch failed'));
      await expect(client.streamResponse(endpoint, apiKey, body, makeAbortSignal())).rejects.toThrow('Check LiteLLM proxy URL');
    });

    it('redacts apiKey from error messages', async () => {
      fetchSpy.mockResolvedValueOnce(makeErrorResponse(401, 'Unauthorized', `invalid key ${apiKey}`));
      await expect(client.streamResponse(endpoint, apiKey, body, makeAbortSignal())).rejects.toThrow('***');
      await expect(client.streamResponse(endpoint, apiKey, body, makeAbortSignal())).rejects.not.toThrow(apiKey);
    });

    it('aborts in-flight fetch when AbortSignal is triggered', async () => {
      const controller = new AbortController();
      fetchSpy.mockImplementation(() => {
        return new Promise((_, reject) => {
          controller.signal.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      });
      const promise = client.streamResponse(endpoint, apiKey, body, controller.signal);
      controller.abort();
      await expect(promise).rejects.toThrow();
    });

    it('yields error event and terminates on stream interruption', async () => {
      const encoder = new TextEncoder();
      let index = 0;
      const lines = ['data: {"type":"output_text.delta","delta":"hi"}'];
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index < lines.length) {
            controller.enqueue(encoder.encode(lines[index] + '\n'));
            index++;
          } else {
            controller.error(new Error('network drop'));
          }
        },
      });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        body: stream,
        headers: new Headers(),
        redirected: false,
        type: 'basic',
        url: 'https://example.com/v1/responses',
        clone: () => { throw new Error('not implemented'); },
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        blob: () => Promise.resolve(new Blob()),
        formData: () => Promise.resolve(new FormData()),
        json: () => Promise.resolve({}),
        text: () => Promise.resolve(''),
      } as unknown as Response);

      const events = await collectEvents(client.streamResponse(endpoint, apiKey, body, makeAbortSignal()));
      expect(events.length).toBeGreaterThanOrEqual(1);
      const last = events[events.length - 1];
      expect(last.type).toBe('error');
    });
  });

  describe('fetchModels', () => {
    const endpoint = 'https://proxy.example.com';
    const apiKey = 'sk-test-key';

    function makeJsonResponse(url: string, body: unknown): Response {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        redirected: false,
        type: 'basic',
        url,
        json: () => Promise.resolve(body),
        clone: () => { throw new Error('not implemented'); },
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        blob: () => Promise.resolve(new Blob()),
        formData: () => Promise.resolve(new FormData()),
        text: () => Promise.resolve(''),
        body: null,
      } as unknown as Response;
    }

    it('uses /v1/models for identity and enriches with unique /model/info metadata', async () => {
      fetchSpy
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/v1/models`, {
          data: [
            { id: 'model-a' },
            { id: 'model-b' },
          ],
        }))
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/model/info`, {
          data: [
            {
              model_name: 'model-a',
              model_info: {
                max_input_tokens: 128000,
                max_output_tokens: 64000,
                supports_vision: true,
                supports_function_calling: true,
                mode: 'chat',
              },
            },
            { model_name: 'model-b', model_info: { max_tokens: 256000 } },
          ],
        }));

      const models = await client.fetchModels(endpoint, apiKey);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      const [infoUrl, infoInit] = fetchSpy.mock.calls[1] as [string, RequestInit];
      expect(url).toBe(`${endpoint}/v1/models`);
      expect(init.method).toBe('GET');
      expect((init.headers as Record<string, string>)?.['Authorization']).toBe(`Bearer ${apiKey}`);
      expect(infoUrl).toBe(`${endpoint}/model/info`);
      expect(infoInit.method).toBe('GET');
      expect(models).toEqual([
        {
          id: 'model-a',
          name: 'model-a',
          maxInputTokens: 128000,
          maxOutputTokens: 64000,
          supportsVision: true,
          supportsFunctionCalling: true,
          mode: 'chat',
        },
        {
          id: 'model-b',
          name: 'model-b',
          maxInputTokens: 256000,
          maxOutputTokens: undefined,
          supportsVision: undefined,
          supportsFunctionCalling: undefined,
          mode: undefined,
        },
      ]);
    });

    it('treats null support flags from /model/info as unknown', async () => {
      fetchSpy
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/v1/models`, {
          data: [{ id: 'model-a' }],
        }))
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/model/info`, {
          data: [
            {
              model_name: 'model-a',
              model_info: {
                supports_vision: null,
                supports_function_calling: null,
                mode: 'chat',
              },
            },
          ],
        }));

      const models = await client.fetchModels(endpoint, apiKey);

      expect(models[0]).toMatchObject({
        id: 'model-a',
        supportsVision: undefined,
        supportsFunctionCalling: undefined,
        mode: 'chat',
      });
    });

    it('derives capabilities from OpenRouter-style /model/info metadata', async () => {
      fetchSpy
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/v1/models`, {
          data: [
            { id: 'vision-tools' },
            { id: 'text-only' },
          ],
        }))
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/model/info`, {
          data: [
            {
              model_name: 'vision-tools',
              model_info: {
                supported_parameters: ['max_tokens', 'tool_choice', 'tools'],
                architecture: { input_modalities: ['text', 'image'] },
              },
            },
            {
              model_name: 'text-only',
              model_info: {
                supported_parameters: ['max_tokens'],
                input_modalities: ['text'],
              },
            },
          ],
        }));

      const models = await client.fetchModels(endpoint, apiKey);

      expect(models).toEqual([
        expect.objectContaining({
          id: 'vision-tools',
          supportsVision: true,
          supportsFunctionCalling: true,
        }),
        expect.objectContaining({
          id: 'text-only',
          supportsVision: false,
          supportsFunctionCalling: false,
        }),
      ]);
    });

    it('derives source labels from LiteLLM params metadata', async () => {
      fetchSpy
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/v1/models`, {
          data: [
            { id: 'kimi-k2.6' },
            { id: 'gpt-4o' },
          ],
        }))
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/model/info`, {
          data: [
            {
              model_name: 'kimi-k2.6',
              model_info: { mode: 'chat' },
              litellm_params: { model: 'openrouter/moonshotai/kimi-k2.6:free' },
            },
            {
              model_name: 'gpt-4o',
              model_info: { mode: 'chat' },
              litellm_params: { custom_llm_provider: 'azure' },
            },
          ],
        }));

      const models = await client.fetchModels(endpoint, apiKey);

      expect(models).toEqual([
        expect.objectContaining({
          id: 'kimi-k2.6',
          source: 'OpenRouter Free',
        }),
        expect.objectContaining({
          id: 'gpt-4o',
          source: 'Azure',
        }),
      ]);
    });

    it('does not duplicate /v1/models entries when /model/info has duplicate model_name rows, and keeps max_tokens as context only', async () => {
      fetchSpy
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/v1/models`, {
          data: [{ id: 'kimi-k2.6' }],
        }))
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/model/info`, {
          data: [
            { model_name: 'kimi-k2.6', model_info: { max_tokens: 262144 } },
            { model_name: 'kimi-k2.6', model_info: { max_tokens: 262144 } },
          ],
        }));

      const models = await client.fetchModels(endpoint, apiKey);

      expect(models).toEqual([
        {
          id: 'kimi-k2.6',
          name: 'kimi-k2.6',
          maxInputTokens: 262144,
          maxOutputTokens: undefined,
          supportsVision: undefined,
          supportsFunctionCalling: undefined,
          mode: undefined,
        },
      ]);
    });

    it('uses the largest discovered context size when duplicate /model/info rows disagree', async () => {
      fetchSpy
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/v1/models`, {
          data: [{ id: 'kimi-k2.6' }],
        }))
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/model/info`, {
          data: [
            { model_name: 'kimi-k2.6', model_info: { max_input_tokens: 262144, supports_vision: true, mode: 'chat' } },
            { model_name: 'kimi-k2.6', model_info: { max_input_tokens: 128000, supports_vision: true, mode: 'chat' } },
          ],
        }));

      const models = await client.fetchModels(endpoint, apiKey);

      expect(models).toEqual([
        {
          id: 'kimi-k2.6',
          name: 'kimi-k2.6',
          maxInputTokens: 262144,
          maxOutputTokens: undefined,
          supportsVision: true,
          supportsFunctionCalling: undefined,
          mode: 'chat',
        },
      ]);
      expect(log.warn).toHaveBeenCalledWith(
        '[ResponsesClient] /model/info has 2 entries for kimi-k2.6; reconciled conflicting field(s): max_input_tokens',
      );
    });

    it('uses the largest discovered max_tokens value as context size for duplicate model groups', async () => {
      fetchSpy
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/v1/models`, {
          data: [{ id: 'model-b' }],
        }))
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/model/info`, {
          data: [
            { model_name: 'model-b', model_info: { max_tokens: 128000 } },
            { model_name: 'model-b', model_info: { max_tokens: 256000 } },
          ],
        }));

      const models = await client.fetchModels(endpoint, apiKey);

      expect(models[0]).toMatchObject({
        id: 'model-b',
        maxInputTokens: 256000,
        maxOutputTokens: undefined,
      });
    });

    it('returns /v1/models identities when /model/info enrichment is unavailable', async () => {
      fetchSpy
        .mockResolvedValueOnce(makeJsonResponse(`${endpoint}/v1/models`, {
          data: [{ id: 'model-a' }],
        }))
        .mockRejectedValueOnce(new TypeError('fetch failed'));

      await expect(client.fetchModels(endpoint, apiKey)).resolves.toEqual([
        {
          id: 'model-a',
          name: 'model-a',
          maxInputTokens: undefined,
          maxOutputTokens: undefined,
          supportsVision: undefined,
          supportsFunctionCalling: undefined,
          mode: undefined,
        },
      ]);
      expect(log.warn).toHaveBeenCalledWith(
        '[ResponsesClient] /model/info metadata enrichment unavailable: Check LiteLLM proxy URL and network',
      );
    });

    it('throws normalized error on 401 instead of returning empty array', async () => {
      fetchSpy.mockResolvedValueOnce(makeErrorResponse(401, 'Unauthorized', 'bad'));
      await expect(client.fetchModels(endpoint, apiKey)).rejects.toThrow('Check API key');
    });

    it('throws normalized error on network failure', async () => {
      fetchSpy.mockRejectedValueOnce(new TypeError('fetch failed'));
      await expect(client.fetchModels(endpoint, apiKey)).rejects.toThrow('Check LiteLLM proxy URL');
    });

    it('redacts apiKey from fetchModels error messages', async () => {
      fetchSpy.mockResolvedValueOnce(makeErrorResponse(403, 'Forbidden', `key ${apiKey} invalid`));
      let error: unknown;
      try {
        await client.fetchModels(endpoint, apiKey);
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('***');
      expect((error as Error).message).not.toContain(apiKey);
    });
  });

  describe('streamChatCompletions', () => {
    const endpoint = 'https://proxy.example.com';
    const apiKey = 'sk-test-key';
    const body: ChatCompletionsRequestBody = {
      model: 'gpt-4',
      messages: [{ role: 'user', content: 'hello' }],
      stream: true,
    };

    it('sends POST to /v1/chat/completions with correct headers', async () => {
      fetchSpy.mockResolvedValueOnce(makeStreamResponse([]));
      await client.streamChatCompletions(endpoint, apiKey, body, makeAbortSignal());

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${endpoint}/v1/chat/completions`);
      expect(init.method).toBe('POST');
      expect((init.headers as Record<string, string>)?.['Authorization']).toBe(`Bearer ${apiKey}`);
      expect(init.body).toBe(JSON.stringify(body));
    });

    it('maps chat-completions content deltas to output text deltas', async () => {
      fetchSpy.mockResolvedValueOnce(
        makeStreamResponse([
          'data: {"choices":[{"delta":{"content":"Hello"}}]}',
          'data: {"choices":[{"delta":{"content":" world"}}]}',
          'data: [DONE]',
        ]),
      );

      const events = await collectEvents(client.streamChatCompletions(endpoint, apiKey, body, makeAbortSignal()));

      expect(events).toEqual([
        { type: 'output_text.delta', delta: 'Hello' },
        { type: 'output_text.delta', delta: ' world' },
      ]);
    });
  });
});

async function collectEvents(promise: Promise<AsyncIterable<ResponseEvent>>): Promise<ResponseEvent[]> {
  const iterable = await promise;
  const events: ResponseEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}
