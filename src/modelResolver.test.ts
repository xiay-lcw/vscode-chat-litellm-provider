import { afterEach, describe, expect, it, vi } from 'vitest';
import { REQUEST_TOKEN_SAFETY_MARGIN, resolveModelInfo } from './modelResolver';

describe('resolveModelInfo token limits', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    undefined,
    0,
    -1,
    Number.POSITIVE_INFINITY,
    REQUEST_TOKEN_SAFETY_MARGIN,
  ])('falls back to default context when discovered maxInputTokens is %s', (maxInputTokens) => {
    const resolved = resolveModelInfo('custom-model', { maxInputTokens });

    expect(resolved.maxInputTokens).toBe(128000);
    expect(resolved.maxOutputTokens).toBe(8192);
  });

  it('derives the output default with an 8192 ceiling for large contexts', () => {
    const resolved = resolveModelInfo('kimi-k2.6', { maxInputTokens: 262144 });

    expect(resolved.maxInputTokens).toBe(262144);
    expect(resolved.maxOutputTokens).toBe(8192);
  });

  it('derives floor(context / 4) for smaller credible contexts', () => {
    const resolved = resolveModelInfo('small-model', { maxInputTokens: 4000 });

    expect(resolved.maxInputTokens).toBe(4000);
    expect(resolved.maxOutputTokens).toBe(1000);
  });

  it('preserves credible discovered output caps below context', () => {
    const resolved = resolveModelInfo('credible-model', {
      maxInputTokens: 128000,
      maxOutputTokens: 64000,
    });

    expect(resolved.maxInputTokens).toBe(128000);
    expect(resolved.maxOutputTokens).toBe(64000);
  });

  it('rejects suspicious output caps that equal or exceed context and warns', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const equal = resolveModelInfo('kimi-k2.6', {
      maxInputTokens: 262144,
      maxOutputTokens: 262144,
    });
    const larger = resolveModelInfo('too-large-output', {
      maxInputTokens: 128000,
      maxOutputTokens: 256000,
    });

    expect(equal.maxOutputTokens).toBe(8192);
    expect(larger.maxOutputTokens).toBe(8192);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('context-window echo'));
  });
});