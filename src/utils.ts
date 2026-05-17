/**
 * Shared utility functions for the LiteLLM Provider extension.
 */

/**
 * Redact an API key from a text string by replacing all occurrences with '***'.
 */
export function redactApiKey(text: string, apiKey: string): string {
  if (!apiKey) {
    return text;
  }
  return text.split(apiKey).join('***');
}

export function isWslEndpoint(endpoint: string): boolean {
  return endpoint.startsWith('wsl://') || endpoint.startsWith('wsl+unix://');
}

export function parseWslEndpoint(endpoint: string): { socketPath?: string; host?: string; port?: number } {
  if (endpoint.startsWith('wsl+unix://')) {
    return { socketPath: endpoint.slice('wsl+unix://'.length) };
  }
  // wsl://host:port
  const hostPort = endpoint.slice('wsl://'.length);
  const colonIdx = hostPort.lastIndexOf(':');
  if (colonIdx > 0) {
    const port = parseInt(hostPort.slice(colonIdx + 1), 10);
    if (Number.isFinite(port)) {
      return { host: hostPort.slice(0, colonIdx), port };
    }
  }
  return { host: hostPort || 'localhost', port: 80 };
}

/**
 * Validate that an endpoint uses HTTPS (or HTTP for local/private-network addresses).
 * Throws if the endpoint is insecure and not a recognized development address.
 */
export function validateHttpsEndpoint(endpoint: string): void {
  if (isWslEndpoint(endpoint)) {
    return;
  }
  if (endpoint.startsWith('https://')) {
    return;
  }
  if (endpoint.startsWith('http://')) {
    const url = new URL(endpoint);
    if (isLocalOrPrivateHost(url.hostname)) {
      return;
    }
  }
  throw new Error('Endpoint must use HTTPS (or HTTP for local / private-network addresses)');
}

function isLocalOrPrivateHost(hostname: string): boolean {
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1'
  ) {
    return true;
  }

  // Docker / Kubernetes well-known internal hostnames
  if (
    hostname === 'host.docker.internal' ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.local')
  ) {
    return true;
  }

  // RFC 1918 private IPv4 ranges
  const parts = hostname.split('.').map(Number);
  if (parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
    if (parts[0] === 10) return true;                                  // 10.0.0.0/8
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true; // 172.16.0.0/12
    if (parts[0] === 192 && parts[1] === 168) return true;            // 192.168.0.0/16
    if (parts[0] === 169 && parts[1] === 254) return true;            // 169.254.0.0/16 (link-local)
  }

  return false;
}

function isNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : '';
  return msg.includes('ECONNREFUSED') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('ENOTFOUND') ||
    msg.includes('fetch failed') ||
    msg.includes('Failed to fetch');
}

/**
 * Perform a fetch with an explicit timeout.
 * Uses an AbortController that aborts after the specified timeout.
 */
export async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs: number = 30_000,
): Promise<Response> {
  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), timeoutMs);

  // Combine the caller's signal with the timeout signal
  let combinedSignal: AbortSignal;
  if (options.signal) {
    const callerSignal = options.signal;
    if (callerSignal.aborted) {
      timeoutController.abort();
    } else {
      callerSignal.addEventListener('abort', () => timeoutController.abort(), { once: true });
    }
    combinedSignal = timeoutController.signal;
  } else {
    combinedSignal = timeoutController.signal;
  }

  try {
    return await fetch(url, {
      ...options,
      signal: combinedSignal,
    });
  } catch (err) {
    if (!isNetworkError(err)) {
      throw err;
    }

    // Fallback 1: VS Code's original unpatched fetch (before proxy wrapper).
    const originalFetch: typeof fetch | undefined =
      (globalThis as Record<string, unknown>).__vscodeOriginalFetch as typeof fetch | undefined;
    if (originalFetch) {
      try {
        return await originalFetch(url, { ...options, signal: combinedSignal });
      } catch {
        // Also failed — fall through to node:http
      }
    }

    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}
