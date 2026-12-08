/**
 * Thaloz Box provider for ComputeSDK.
 *
 * Linux VMs on Thaloz Box (https://thz.sh), through Box's public `/v1` machine API. A create
 * waits until the machine runs and sends an idempotency key, so a retried create never starts a
 * second machine. The create's `timeout` is the machine's auto-stop, and Box deletes the machine
 * five minutes after that, so a sandbox nobody destroys leaves nothing behind.
 */

import { randomUUID } from 'node:crypto';
import { defineProvider, escapeShellArg, InstanceSizeError } from '@computesdk/provider';
import type { CommandResult, CreateInstanceOptions, FileEntry, InstanceInfo, RunCommandOptions } from '@computesdk/provider';
import { packFile, unpackFile } from './tar';

export interface ThzConfig {
  /** Box API key (`thz_...`). Falls back to THZ_API_KEY. */
  apiKey?: string;
  /** API base URL. Falls back to THZ_API_URL, then https://api.thz.sh. */
  apiUrl?: string;
}

/** A Box machine, with the account connection that reaches it. */
export interface ThzMachine {
  api: ThzApi;
  id: string;
  name: string | null;
}

/** The fields of Box's machine object this provider reads. */
interface Machine {
  id: string;
  name: string | null;
  state: 'starting' | 'running' | 'stopping' | 'stopped' | 'error';
  size: string;
  createdAt: string;
  readyAt: string | null;
  autoStopAt: string | null;
  autoStopSeconds: number | null;
  deleteAt: string | null;
  stopReason: string | null;
  labels: Record<string, string>;
}

/** An error envelope from Box: `{"error":{"code","message","retryable","retryAfterSeconds"}}`. */
export class ThzError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(`Thaloz Box ${code} (${status}): ${message}`);
    this.name = 'ThzError';
  }
}

const isNotFound = (error: unknown) => error instanceof ThzError && error.code === 'not_found';

const MINUTE = 60;
const DAY = 86_400;
/** Box's auto-stop runs from 1 minute to 30 days. */
const MAX_LIFETIME_SECONDS = 30 * DAY;
const DEFAULT_LIFETIME_SECONDS = 30 * MINUTE;
/** As `thz run` does, the delete deadline trails the auto-stop so a machine that boots slowly still stops first. */
const DELETE_GRACE_SECONDS = 5 * MINUTE;
/** As `thz new` does, wait this long for a server with room before giving up a create. */
const CAPACITY_WAIT_MS = 60_000;

/** Box sizes by ComputeSDK size class. Box has no 1 vCPU size or one past 16 vCPU. */
export const THZ_SIZES: Readonly<Record<string, string>> = Object.freeze({ md: 'small', lg: 'default', xl: 'large', '2xl': 'xlarge' });

export class ThzApi {
  constructor(
    readonly url: string,
    private readonly key: string,
  ) {}

  static from(config: ThzConfig): ThzApi {
    const env = typeof process !== 'undefined' ? process.env : {};
    const key = config.apiKey || env.THZ_API_KEY;
    if (!key) {
      throw new Error(
        "Missing Thaloz Box API key. Provide 'apiKey' in config or set THZ_API_KEY. " +
          'Create one on https://app.thz.sh/dashboard/api-keys with the machines preset.',
      );
    }
    return new ThzApi((config.apiUrl || env.THZ_API_URL || 'https://api.thz.sh').replace(/\/+$/, ''), key);
  }

  /** Sends one call and returns the response, or throws Box's error as a ThzError. */
  async send(method: string, path: string, init: { json?: unknown; body?: Uint8Array<ArrayBuffer>; headers?: Record<string, string> } = {}): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.key}`, ...init.headers };
    let body: BodyInit | undefined;
    if (init.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(init.json);
    } else if (init.body) {
      headers['content-type'] = 'application/x-tar';
      body = init.body;
    }
    const response = await fetch(`${this.url}${path}`, { method, headers, body });
    if (!response.ok) throw await toError(response);
    return response;
  }

  async json<T>(method: string, path: string, init?: Parameters<ThzApi['send']>[2]): Promise<T> {
    return parse<T>(await (await this.send(method, path, init)).text());
  }
}

async function toError(response: Response): Promise<ThzError> {
  const text = await response.text().catch(() => '');
  try {
    const { error } = JSON.parse(text) as { error: { code: string; message: string; retryable?: boolean; retryAfterSeconds?: number | null } };
    return new ThzError(response.status, error.code, error.message, error.retryable ?? false, error.retryAfterSeconds ?? null);
  } catch {
    return new ThzError(response.status, 'http_error', text.trim().slice(0, 300) || response.statusText);
  }
}

/** Parses a JSON answer. A long exec answers with keep-alive newlines and may end with an error envelope. */
function parse<T>(text: string): T {
  const value = JSON.parse(text) as T & { error?: { code: string; message: string; retryable?: boolean } };
  if (value && typeof value === 'object' && 'error' in value && value.error && typeof value.error.code === 'string') {
    throw new ThzError(200, value.error.code, value.error.message, value.error.retryable ?? false);
  }
  return value;
}

function seconds(ms: number, what: string): number {
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`Thaloz Box ${what} must be a positive number of milliseconds.`);
  return Math.ceil(ms / 1000);
}

function lifetime(lifetimeSeconds: number) {
  return {
    autoStopSeconds: lifetimeSeconds,
    deleteAfterSeconds: Math.min(lifetimeSeconds + DELETE_GRACE_SECONDS, MAX_LIFETIME_SECONDS),
  };
}

/** Maps ComputeSDK's create options onto `POST /v1/machines`. */
export function createRequest(options: CreateInstanceOptions = {}): Record<string, unknown> {
  if (options.metadata !== undefined) throw new Error('Thaloz Box does not keep arbitrary metadata; use labels (string keys and values).');
  if (options.templateId !== undefined) throw new Error('Thaloz Box has one base image; start from a saved machine with snapshotId instead.');
  return {
    ...(options.name !== undefined && { name: options.name }),
    ...(options.size !== undefined && { size: options.size }),
    ...(options.envs !== undefined && { env: options.envs }),
    ...(options.labels !== undefined && { labels: options.labels }),
    ...(options.snapshotId !== undefined && { fromSnapshot: options.snapshotId }),
    ...lifetime(options.timeout === undefined ? DEFAULT_LIFETIME_SECONDS : seconds(options.timeout, 'timeout')),
  };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs a call that is safe to repeat, again after a lost answer or a retryable error such as
 * `no_ready_machine`, until `CAPACITY_WAIT_MS` has passed. Box keeps a create's idempotency key,
 * so a repeated create returns the machine the first one made.
 */
async function repeatable<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const deadline = Date.now() + CAPACITY_WAIT_MS;
  for (let attempt = 1; ; attempt += 1) {
    if (signal?.aborted) throw signal.reason ?? new Error('Thaloz Box call aborted.');
    try {
      return await call();
    } catch (error) {
      const retryable = error instanceof ThzError ? error.retryable : error instanceof TypeError;
      const wait = error instanceof ThzError && error.retryAfterSeconds ? error.retryAfterSeconds * 1000 : Math.min(1000 * attempt, 5000);
      if (!retryable || Date.now() + wait > deadline) throw error;
      await delay(wait);
    }
  }
}

/**
 * Box keeps a create whose start failed as an `error` machine, and a retry with the same key
 * returns it. It never ran, so delete it rather than hand it out as a sandbox.
 */
async function started(api: ThzApi, machine: Machine): Promise<Machine> {
  if (machine.state === 'running') return machine;
  await api.send('DELETE', path(machine.id), { headers: { 'x-confirm-delete': machine.id } }).catch(() => {});
  throw new Error(`Thaloz Box machine ${machine.id} did not start (it was ${machine.state}) and was deleted.`);
}

const wrap = (api: ThzApi, machine: Machine) => ({ instance: { api, id: machine.id, name: machine.name }, instanceId: machine.id });

const path = (id: string) => `/v1/machines/${encodeURIComponent(id)}`;

// Only a running machine takes commands; Box's other states are on their way to or from a stop.
export function infoStatus(state: Machine['state']): InstanceInfo['status'] {
  if (state === 'running') return 'running';
  if (state === 'error') return 'error';
  return 'stopped';
}

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated: boolean;
  timedOut?: boolean;
}

async function runCommand(machine: ThzMachine, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const start = Date.now();
  const request = {
    command,
    ...(options?.cwd && { cwd: options.cwd }),
    ...(options?.env && Object.keys(options.env).length > 0 && { env: options.env }),
    ...(options?.timeout && { timeoutSeconds: seconds(options.timeout, 'command timeout') }),
    ...(options?.background && { background: true }),
  };
  if (options?.background) {
    // Box answers 202 with the job's ID; the job runs on after this call.
    await machine.api.send('POST', `${path(machine.id)}/exec`, { json: request });
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - start };
  }
  const result = await machine.api.json<ExecResult>('POST', `${path(machine.id)}/exec`, { json: request });
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, durationMs: Date.now() - start };
}

/** Runs a helper command for the filesystem methods and throws when it fails. */
async function checked(machine: ThzMachine, command: string): Promise<string> {
  const result = await runCommand(machine, command);
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `${command} exited ${result.exitCode}`);
  return result.stdout;
}

function split(file: string): { dir: string; name: string } {
  const at = file.replace(/\/+$/, '').lastIndexOf('/');
  if (at < 0) return { dir: '.', name: file };
  return { dir: file.slice(0, at) || '/', name: file.slice(at + 1) };
}

export const thz = defineProvider<ThzMachine, ThzConfig>({
  name: 'thz',
  sizes: (_config, profile, options) => {
    if (options?.size !== undefined) throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native Box size');
    const size = THZ_SIZES[profile.sizeClass];
    if (!size) {
      return { status: 'unsupported', reason: `Box sizes are small (2/4), default (4/8), large (8/16) and xlarge (16/32 GB); ${profile.sizeClass} matches none.` };
    }
    return { status: 'supported', nativeOptions: { size } };
  },
  methods: {
    instances: {
      // `idempotencyKey` lets a caller retry a create across processes; otherwise each create gets its own.
      create: async (config, options) => {
        const api = ThzApi.from(config);
        const request = createRequest(options);
        const headers = { 'idempotency-key': options?.idempotencyKey ?? randomUUID() };
        const machine = await repeatable(() => api.json<Machine>('POST', '/v1/machines', { json: request, headers }), options?.signal);
        return wrap(api, await started(api, machine));
      },

      getById: async (config, instanceId) => {
        const api = ThzApi.from(config);
        try {
          return wrap(api, await api.json<Machine>('GET', path(instanceId)));
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },

      // Every machine the account keeps, running and stopped, newest first.
      list: async (config) => {
        const api = ThzApi.from(config);
        const machines: Machine[] = [];
        let cursor: string | undefined;
        do {
          const query = new URLSearchParams({ limit: '100', ...(cursor && { cursor }) });
          const page = await api.json<{ machines: Machine[]; nextCursor?: string }>('GET', `/v1/machines?${query}`);
          machines.push(...page.machines);
          cursor = page.nextCursor;
        } while (cursor);
        return machines.map((machine) => wrap(api, machine));
      },

      destroy: async (config, instanceId) => {
        try {
          const api = ThzApi.from(config);
          await repeatable(() => api.send('DELETE', path(instanceId), { headers: { 'x-confirm-delete': instanceId } }));
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      },

      runCommand,

      getInfo: async (machine): Promise<InstanceInfo> => {
        const info = await machine.api.json<Machine>('GET', path(machine.id));
        return {
          id: info.id,
          provider: 'thz',
          status: infoStatus(info.state),
          createdAt: new Date(info.createdAt),
          timeout: info.autoStopSeconds == null ? 0 : info.autoStopSeconds * 1000,
          metadata: {
            name: info.name,
            state: info.state,
            size: info.size,
            readyAt: info.readyAt,
            autoStopAt: info.autoStopAt,
            deleteAt: info.deleteAt,
            stopReason: info.stopReason,
            labels: info.labels,
          },
        };
      },

      replacesUrlTokens: true,

      // A private HTTPS preview address. Its token is in the URL and Box shows it only when the
      // address is made or its token replaced, so a port already published needs `newToken: true`.
      getUrl: async (machine, options) => {
        if (options.public) throw new Error('Thaloz Box previews are private: each URL carries its own token.');
        let url: string;
        try {
          ({ url } = await machine.api.json<{ url: string }>('POST', `${path(machine.id)}/ports`, {
            json: { port: options.port, ...(options.newToken && { rotateToken: true }) },
          }));
        } catch (error) {
          if (error instanceof ThzError && error.code === 'invalid_request' && /already published/.test(error.message)) {
            throw new Error(`Port ${options.port} of ${machine.id} is already published and Box shows its token only once; pass newToken: true for a new URL (the old one stops working).`);
          }
          throw error;
        }
        return options.protocol === 'ws' || options.protocol === 'wss' ? url.replace(/^https/, 'wss') : url;
      },

      lifetime: { defaultMs: DEFAULT_LIFETIME_SECONDS * 1000, maxMs: MAX_LIFETIME_SECONDS * 1000 },
      // Counted from now, as Box's extend does.
      extendLifetime: async (machine, ms) => {
        await machine.api.send('POST', `${path(machine.id)}/extend`, { json: lifetime(seconds(ms, 'lifetime')) });
      },

      getInstance: (machine) => machine,

      // Relative paths start in /home/user.
      filesystem: {
        readFile: async (machine, file) => {
          const response = await machine.api.send('GET', `${path(machine.id)}/files?${new URLSearchParams({ path: file })}`);
          return new TextDecoder().decode(unpackFile(new Uint8Array(await response.arrayBuffer())));
        },
        writeFile: async (machine, file, content) => {
          const { dir, name } = split(file);
          await machine.api.send('PUT', `${path(machine.id)}/files?${new URLSearchParams({ path: dir })}`, {
            body: packFile(name, new TextEncoder().encode(content)),
          });
        },
        mkdir: async (machine, dir) => {
          await checked(machine, `mkdir -p -- "${escapeShellArg(dir)}"`);
        },
        readdir: async (machine, dir): Promise<FileEntry[]> => {
          const out = await checked(machine, `find "${escapeShellArg(dir)}" -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\0'`);
          return out
            .split('\0')
            .filter(Boolean)
            .map((line) => {
              const [type, size, modified, ...name] = line.split('\t');
              return { name: name.join('\t'), type: type === 'd' ? 'directory' : 'file', size: Number(size), modified: new Date(Number(modified) * 1000) };
            });
        },
        exists: async (machine, file) => {
          const result = await runCommand(machine, `test -e "${escapeShellArg(file)}"`);
          if (result.exitCode > 1) throw new Error(`Thaloz Box exists check failed: ${result.stderr.trim()}`);
          return result.exitCode === 0;
        },
        remove: async (machine, file) => {
          await checked(machine, `rm -rf -- "${escapeShellArg(file)}"`);
        },
      },
    },
  },
});

export default thz;
