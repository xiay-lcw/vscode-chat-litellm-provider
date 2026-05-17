import type * as vscode from 'vscode';
import { parseWslEndpoint } from './utils';

/* eslint-disable @typescript-eslint/no-require-imports */
const { spawn } = require('node:child_process') as typeof import('node:child_process');
const path = require('node:path') as typeof import('node:path');
const readline = require('node:readline') as typeof import('node:readline');
const crypto = require('node:crypto') as typeof import('node:crypto');
/* eslint-enable @typescript-eslint/no-require-imports */

export interface WslBridgeResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface WslBridgeStreamResponse {
  status: number;
  headers: Record<string, string>;
  stream: AsyncIterable<string>;
}

interface PendingRequest {
  resolve: (value: WslBridgeResponse | WslBridgeStreamResponse) => void;
  reject: (err: Error) => void;
  stream: boolean;
  streamController?: { push: (chunk: string) => void; end: () => void; error: (err: Error) => void };
  headerResolved?: boolean;
}

type ChildProcess = ReturnType<typeof spawn>;

export class WslBridge {
  private _process: ChildProcess | undefined;
  private _pending = new Map<string, PendingRequest>();
  private _started = false;
  private _restartCount = 0;
  private _disposed = false;
  private _startPromise: Promise<void> | undefined;
  private _lastStartTime = 0;
  private _restartTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly _target: Record<string, unknown>;
  private readonly _workerWslPath: string;

  private static readonly MAX_RESTARTS = 3;

  constructor(
    endpoint: string,
    extensionPath: string,
    private readonly _log: vscode.LogOutputChannel,
  ) {
    this._target = parseWslEndpoint(endpoint);

    // Resolve Windows path to dist/wslBridgeWorker.js, convert to WSL path
    const workerWinPath = path.join(extensionPath, 'dist', 'wslBridgeWorker.js');
    this._workerWslPath = this._toWslPath(workerWinPath);
  }

  async request(method: string, reqPath: string, headers: Record<string, string>, body?: string): Promise<WslBridgeResponse> {
    await this._ensureStarted();
    const id = crypto.randomUUID();
    const msg = { id, method, path: reqPath, headers, body, stream: false };
    return new Promise<WslBridgeResponse>((resolve, reject) => {
      this._pending.set(id, { resolve: resolve as PendingRequest['resolve'], reject, stream: false });
      this._send(msg);
    });
  }

  async requestStream(method: string, reqPath: string, headers: Record<string, string>, body?: string, abortSignal?: AbortSignal): Promise<WslBridgeStreamResponse> {
    await this._ensureStarted();
    const id = crypto.randomUUID();
    const msg = { id, method, path: reqPath, headers, body, stream: true };
    return new Promise<WslBridgeStreamResponse>((resolve, reject) => {
      this._pending.set(id, { resolve: resolve as PendingRequest['resolve'], reject, stream: true });
      this._send(msg);
      if (abortSignal) {
        const onAbort = () => {
          const pending = this._pending.get(id);
          if (pending) {
            this._pending.delete(id);
            this._send({ id, abort: true });
            if (pending.stream && pending.headerResolved && pending.streamController) {
              pending.streamController.error(new Error('Request aborted'));
            } else {
              pending.reject(new Error('Request aborted'));
            }
          }
        };
        if (abortSignal.aborted) {
          onAbort();
        } else {
          abortSignal.addEventListener('abort', onAbort, { once: true });
        }
      }
    });
  }

  stop(): void {
    this._disposed = true;
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = undefined;
    }
    this._killProcess();
  }

  private _killProcess(): void {
    if (this._process) {
      try { this._process.kill(); } catch { /* already dead */ }
      this._process = undefined;
    }
    this._started = false;
    // Reject all pending
    for (const [id, pending] of this._pending) {
      pending.reject(new Error('WSL bridge process terminated'));
      this._pending.delete(id);
    }
  }

  private async _ensureStarted(): Promise<void> {
    if (this._started && this._process) return;
    if (this._disposed) throw new Error('WSL bridge is disposed');
    if (!this._startPromise) {
      this._startPromise = this._start().finally(() => { this._startPromise = undefined; });
    }
    await this._startPromise;
  }

  private _start(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this._restartTimer) {
        clearTimeout(this._restartTimer);
        this._restartTimer = undefined;
      }
      const targetJson = JSON.stringify(this._target);
      this._log.info(`[WslBridge] Spawning: wsl -e node ${this._workerWslPath} '${targetJson}'`);

      const proc = spawn('wsl', ['-e', 'node', this._workerWslPath, targetJson], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      this._process = proc;

      const rl = readline.createInterface({ input: proc.stdout!, crlfDelay: Infinity });
      rl.on('line', (line: string) => this._onLine(line));

      let stderrBuf = '';
      proc.stderr!.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        stderrBuf += text;
        // Log each complete line
        const lines = stderrBuf.split('\n');
        stderrBuf = lines.pop() ?? '';
        for (const l of lines) {
          if (l.trim()) this._log.info(`[WslBridge/stderr] ${l}`);
        }
      });

      let resolved = false;

      proc.on('error', (err: Error) => {
        this._log.error(`[WslBridge] Process error: ${err.message}`);
        if (!resolved) {
          resolved = true;
          reject(new Error(`WSL bridge failed to start: ${err.message}`));
        }
        this._onProcessExit();
      });

      proc.on('exit', (code: number | null) => {
        this._log.warn(`[WslBridge] Process exited with code ${code}`);
        if (!resolved) {
          resolved = true;
          reject(new Error(`WSL bridge exited unexpectedly with code ${code}`));
        }
        this._onProcessExit();
      });

      // Consider ready after a short delay (stderr "ready" message or just a tick)
      // We rely on the first successful write/read to confirm functionality.
      setTimeout(() => {
        if (!resolved) {
          resolved = true;
          this._started = true;
          this._lastStartTime = Date.now();
          resolve();
        }
      }, 200);
    });
  }

  private _onProcessExit(): void {
    this._started = false;
    const proc = this._process;
    this._process = undefined;

    // Reject all pending requests
    for (const [id, pending] of this._pending) {
      if (pending.stream && pending.headerResolved && pending.streamController) {
        pending.streamController.error(new Error('WSL bridge process terminated'));
      } else {
        pending.reject(new Error('WSL bridge process terminated'));
      }
      this._pending.delete(id);
    }

    if (Date.now() - this._lastStartTime > 30_000) {
      this._restartCount = 0;
    }

    // Auto-restart if not disposed
    if (!this._disposed && this._restartCount < WslBridge.MAX_RESTARTS) {
      this._restartCount++;
      const delay = this._restartCount * 1000;
      this._log.info(`[WslBridge] Auto-restart ${this._restartCount}/${WslBridge.MAX_RESTARTS} in ${delay}ms`);
      if (this._restartTimer) clearTimeout(this._restartTimer);
      this._restartTimer = setTimeout(() => {
        this._restartTimer = undefined;
        if (!this._disposed) {
          this._start().catch((err) => {
            this._log.error(`[WslBridge] Auto-restart failed: ${err.message}`);
          });
        }
      }, delay);
    }
  }

  private _send(msg: Record<string, unknown>): void {
    if (!this._process?.stdin?.writable) {
      this._log.error(`[WslBridge] stdin not writable for request ${msg.id}`);
      const pending = this._pending.get(msg.id as string);
      if (pending) {
        pending.reject(new Error('WSL bridge stdin not writable'));
        this._pending.delete(msg.id as string);
      }
      return;
    }
    const json = JSON.stringify(msg);
    this._log.info(`[WslBridge] _send: id=${msg.id} method=${msg.method} path=${msg.path} stream=${msg.stream} len=${json.length}`);
    this._process.stdin.write(json + '\n');
  }

  private _onLine(line: string): void {
    if (!line.trim()) return;

    this._log.info(`[WslBridge] _onLine: ${line.slice(0, 200)}`);

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line);
    } catch {
      this._log.warn(`[WslBridge] Unparseable line from worker: ${line.slice(0, 200)}`);
      return;
    }

    const id = msg.id as string | undefined;
    if (!id) {
      if (msg.error) {
        this._log.error(`[WslBridge] Worker error (no id): ${msg.error}`);
      }
      return;
    }

    const pending = this._pending.get(id);
    if (!pending) {
      this._log.warn(`[WslBridge] Response for unknown request id: ${id}`);
      return;
    }

    // Error response
    if (msg.error) {
      this._pending.delete(id);
      pending.reject(new Error(`WSL bridge request failed: ${msg.error}`));
      return;
    }

    // Buffered response
    if (!pending.stream) {
      this._pending.delete(id);
      pending.resolve({
        status: msg.status as number,
        headers: (msg.headers as Record<string, string>) ?? {},
        body: (msg.body as string) ?? '',
      });
      return;
    }

    // Streaming response — first message has status/headers
    if (!pending.headerResolved) {
      pending.headerResolved = true;

      const queue: Array<{ value: string; done: false } | { value: undefined; done: true }> = [];
      let waiting: { resolve: (item: { value: string; done: false } | { value: undefined; done: true }) => void; reject: (err: Error) => void } | null = null;
      let finished = false;

      const pushFn = (chunk: string) => {
        if (finished) return;
        if (waiting) {
          const w = waiting;
          waiting = null;
          w.resolve({ value: chunk, done: false });
        } else {
          queue.push({ value: chunk, done: false });
        }
      };

      const endFn = () => {
        if (finished) return;
        finished = true;
        if (waiting) {
          const w = waiting;
          waiting = null;
          w.resolve({ value: undefined, done: true });
        } else {
          queue.push({ value: undefined, done: true });
        }
      };

      const errorFn = (err: Error) => {
        if (finished) return;
        finished = true;
        if (waiting) {
          const w = waiting;
          waiting = null;
          w.reject(err);
        }
      };

      const iterator: AsyncIterator<string> = {
        next(): Promise<IteratorResult<string>> {
          if (queue.length > 0) {
            return Promise.resolve(queue.shift()!);
          }
          if (finished) {
            return Promise.resolve({ value: undefined, done: true as const });
          }
          return new Promise<IteratorResult<string>>((resolve, reject) => {
            waiting = { resolve: resolve as (item: { value: string; done: false } | { value: undefined; done: true }) => void, reject };
          });
        },
      };

      const stream: AsyncIterable<string> = {
        [Symbol.asyncIterator]() { return iterator; },
      };

      pending.streamController = { push: pushFn, end: endFn, error: errorFn };
      pending.resolve({
        status: msg.status as number,
        headers: (msg.headers as Record<string, string>) ?? {},
        stream,
      });
      return;
    }

    // Streaming chunk
    if (msg.chunk !== undefined && pending.streamController) {
      pending.streamController.push(msg.chunk as string);
      return;
    }

    // Stream done
    if (msg.done && pending.streamController) {
      pending.streamController.end();
      this._pending.delete(id);
    }
  }

  private _toWslPath(winPath: string): string {
    // C:\foo\bar -> /mnt/c/foo/bar
    const normalized = winPath.replace(/\\/g, '/');
    const match = normalized.match(/^([A-Za-z]):(\/.*)/);
    if (match) {
      return `/mnt/${match[1].toLowerCase()}${match[2]}`;
    }
    return normalized;
  }
}
