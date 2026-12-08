import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequest, infoStatus, thz, ThzError } from '../index';
import { packFile, unpackFile } from '../tar';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

const machine = {
  id: 'm_abc',
  name: null,
  state: 'running',
  size: 'default',
  createdAt: '2026-12-08T10:00:00Z',
  readyAt: '2026-12-08T10:00:02Z',
  autoStopAt: '2026-12-08T10:30:02Z',
  autoStopSeconds: 1800,
  deleteAt: '2026-12-08T10:35:00Z',
  stopReason: null,
  labels: {},
};

let calls: Call[];
let answers: Array<() => Response>;

const json = (status: number, value: unknown) => () => new Response(JSON.stringify(value), { status });
const boxError = (status: number, code: string, retryable = false, retryAfterSeconds: number | null = null) =>
  json(status, { error: { code, message: `${code} message`, retryable, retryAfterSeconds } });

beforeEach(() => {
  calls = [];
  answers = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ method: init.method ?? 'GET', url, headers: init.headers as Record<string, string>, body });
    const next = answers.shift();
    if (!next) throw new Error(`unexpected call ${init.method} ${url}`);
    return next();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const provider = thz({ apiKey: 'thz_test', apiUrl: 'https://box.test/' });

async function created() {
  answers.push(json(201, machine));
  const instance = await provider.instances.create();
  calls = [];
  return instance;
}

describe('config', () => {
  it('requires an API key', async () => {
    const saved = process.env.THZ_API_KEY;
    delete process.env.THZ_API_KEY;
    await expect(thz({}).instances.create()).rejects.toThrow(/THZ_API_KEY/);
    if (saved !== undefined) process.env.THZ_API_KEY = saved;
  });
});

describe('create', () => {
  it('sends a key and takes auto-stop and the delete deadline from timeout', async () => {
    answers.push(json(201, machine));
    const instance = await provider.instances.create({ timeout: 90_500, name: 'build-1', envs: { A: 'b' } });
    expect(instance.instanceId).toBe('m_abc');
    expect(calls[0].url).toBe('https://box.test/v1/machines');
    expect(calls[0].headers.authorization).toBe('Bearer thz_test');
    expect(calls[0].headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[0].body).toEqual({ name: 'build-1', env: { A: 'b' }, autoStopSeconds: 91, deleteAfterSeconds: 391 });
  });

  it('defaults to a 30 minute life and caps the delete deadline at 30 days', () => {
    expect(createRequest()).toEqual({ autoStopSeconds: 1800, deleteAfterSeconds: 2100 });
    expect(createRequest({ timeout: 30 * 86_400_000 })).toMatchObject({ deleteAfterSeconds: 30 * 86_400 });
  });

  it('retries a retryable refusal and a lost answer with the same key', async () => {
    answers.push(boxError(503, 'no_ready_machine', true, 0), () => { throw new TypeError('fetch failed'); }, json(201, machine));
    vi.useFakeTimers();
    const done = provider.instances.create({ idempotencyKey: 'k1' });
    await vi.runAllTimersAsync();
    await done;
    vi.useRealTimers();
    expect(calls.map((c) => c.headers['idempotency-key'])).toEqual(['k1', 'k1', 'k1']);
  });

  it('gives up waiting for room after a minute', async () => {
    for (let i = 0; i < 20; i += 1) answers.push(boxError(503, 'no_ready_machine', true, 5));
    vi.useFakeTimers();
    const done = provider.instances.create();
    const outcome = expect(done).rejects.toThrow(/no_ready_machine/);
    await vi.runAllTimersAsync();
    await outcome;
    vi.useRealTimers();
    expect(calls).toHaveLength(13);
    answers = [];
  });

  it('deletes a machine whose start failed and throws', async () => {
    answers.push(json(200, { ...machine, state: 'error', readyAt: null }), json(200, { id: 'm_abc', name: null, deleted: true }));
    await expect(provider.instances.create({ idempotencyKey: 'k2' })).rejects.toThrow(/did not start/);
    expect(calls[1]).toMatchObject({ method: 'DELETE', url: 'https://box.test/v1/machines/m_abc' });
  });

  it('does not retry a refusal', async () => {
    answers.push(boxError(429, 'running_limit_reached'));
    await expect(provider.instances.create()).rejects.toThrow(/running_limit_reached/);
    expect(calls).toHaveLength(1);
  });

  it('maps a size class to a Box size and refuses sizes Box lacks', async () => {
    answers.push(json(201, machine));
    await provider.instances.create({ sizeClass: 'xl' });
    expect(calls[0].body).toMatchObject({ size: 'large' });
    await expect(provider.instances.create({ sizeClass: 'xs' })).rejects.toThrow();
  });

  it('refuses options Box cannot keep', () => {
    expect(() => createRequest({ metadata: { a: 1 } })).toThrow(/labels/);
    expect(() => createRequest({ timeout: 0 })).toThrow(/positive/);
  });
});

describe('instances', () => {
  it('returns null for a missing machine', async () => {
    answers.push(boxError(404, 'not_found'));
    expect(await provider.instances.getById('m_gone')).toBeNull();
  });

  it('lists every page', async () => {
    answers.push(json(200, { machines: [machine], nextCursor: 'c2' }), json(200, { machines: [{ ...machine, id: 'm_2' }] }));
    expect((await provider.instances.list()).map((m) => m.instanceId)).toEqual(['m_abc', 'm_2']);
    expect(calls[1].url).toBe('https://box.test/v1/machines?limit=100&cursor=c2');
  });

  it('deletes with confirmation and treats a deleted machine as done', async () => {
    answers.push(json(200, { id: 'm_abc', name: null, deleted: true }), boxError(404, 'not_found'));
    await provider.instances.destroy('m_abc');
    await provider.instances.destroy('m_abc');
    expect(calls[0]).toMatchObject({ method: 'DELETE', url: 'https://box.test/v1/machines/m_abc' });
    expect(calls[0].headers['x-confirm-delete']).toBe('m_abc');
  });

  it('maps states and reads info', async () => {
    expect(infoStatus('running')).toBe('running');
    expect(infoStatus('starting')).toBe('stopped');
    expect(infoStatus('error')).toBe('error');
    const instance = await created();
    answers.push(json(200, machine));
    expect(await instance.getInfo()).toMatchObject({ id: 'm_abc', provider: 'thz', status: 'running', timeout: 1_800_000 });
  });

  it('extends auto-stop and the delete deadline from now', async () => {
    const instance = await created();
    answers.push(json(200, machine));
    await instance.extendLifetime!(600_000);
    expect(calls[0]).toMatchObject({ url: 'https://box.test/v1/machines/m_abc/extend', body: { autoStopSeconds: 600, deleteAfterSeconds: 900 } });
  });
});

describe('commands', () => {
  it('runs with cwd, env and timeout and reads a result after keep-alive newlines', async () => {
    const instance = await created();
    answers.push(() => new Response('\n\n{"stdout":"hi\\n","stderr":"","exitCode":3,"truncated":false}', { status: 200 }));
    const result = await instance.runCommand('echo hi', { cwd: '/tmp', env: { A: 'b' }, timeout: 1500 });
    expect(result).toMatchObject({ stdout: 'hi\n', stderr: '', exitCode: 3 });
    expect(calls[0].body).toEqual({ command: 'echo hi', cwd: '/tmp', env: { A: 'b' }, timeoutSeconds: 2 });
  });

  it('throws an error that ends a started answer', async () => {
    const instance = await created();
    answers.push(() => new Response('\n{"error":{"code":"service_unavailable","message":"lost","retryable":true}}', { status: 200 }));
    await expect(instance.runCommand('true')).rejects.toBeInstanceOf(ThzError);
  });

  it('starts a background job', async () => {
    const instance = await created();
    answers.push(json(202, { jobId: 'j_1' }));
    expect((await instance.runCommand('sleep 9', { background: true })).exitCode).toBe(0);
    expect(calls[0].body).toEqual({ command: 'sleep 9', background: true });
  });
});

describe('ports', () => {
  it('publishes a port and asks for newToken on a published one', async () => {
    const instance = await created();
    answers.push(json(201, { port: 3000, name: null, url: 'https://p1.preview.test/?thz_token=t' }));
    expect(await instance.getUrl({ port: 3000, protocol: 'wss' })).toBe('wss://p1.preview.test/?thz_token=t');
    answers.push(json(400, { error: { code: 'invalid_request', message: 'this port is already published; rotate its token for a new link', retryable: false } }));
    await expect(instance.getUrl({ port: 3000 })).rejects.toThrow(/newToken/);
    answers.push(json(200, { port: 3000, name: null, url: 'https://p1.preview.test/?thz_token=u' }));
    await instance.getUrl({ port: 3000, newToken: true });
    expect(calls[2].body).toEqual({ port: 3000, rotateToken: true });
  });
});

describe('files', () => {
  it('round-trips a file through tar, long names included', () => {
    const content = new TextEncoder().encode('hello');
    for (const name of ['a.txt', 'n'.repeat(150)]) {
      const archive = packFile(name, content);
      expect(archive.length % 512).toBe(0);
      expect(new TextDecoder().decode(unpackFile(archive))).toBe('hello');
    }
  });

  it('writes into the parent directory and reads the file back', async () => {
    const instance = await created();
    answers.push(json(200, { entries: 1, bytes: 5 }));
    await instance.filesystem.writeFile('/tmp/dir/a.txt', 'hello');
    expect(calls[0]).toMatchObject({ method: 'PUT', url: 'https://box.test/v1/machines/m_abc/files?path=%2Ftmp%2Fdir' });
    expect(new TextDecoder().decode(unpackFile(calls[0].body as Uint8Array))).toBe('hello');
    answers.push(() => new Response(packFile('a.txt', new TextEncoder().encode('hello')), { status: 200 }));
    expect(await instance.filesystem.readFile('/tmp/dir/a.txt')).toBe('hello');
  });

  it('lists a directory from find output', async () => {
    const instance = await created();
    answers.push(json(200, { stdout: 'f\t5\t1700000000.5\ta.txt\0d\t4096\t1700000000\tsub dir\0', stderr: '', exitCode: 0, truncated: false }));
    expect(await instance.filesystem.readdir('/tmp')).toEqual([
      { name: 'a.txt', type: 'file', size: 5, modified: new Date(1_700_000_000_500) },
      { name: 'sub dir', type: 'directory', size: 4096, modified: new Date(1_700_000_000_000) },
    ]);
  });
});
