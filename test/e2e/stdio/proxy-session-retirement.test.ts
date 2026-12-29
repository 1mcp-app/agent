import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

import { describe, expect, it, vi } from 'vitest';

import { createTestProcessEnvironment } from '../../../scripts/test-process-environment.mjs';

const cli = path.resolve('build/index.js');
const validResult = { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } };
const params = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'legacy', version: '1' } };

function reply(response: ServerResponse, id: number, result: object, session?: string): void {
  response.writeHead(200, { 'Content-Type': 'application/json', ...(session ? { 'Mcp-Session-Id': session } : {}) });
  response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
}

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), '1mcp-proxy-retirement-'));
  const pending = new Map<number, ServerResponse>();
  const retired: Array<string | string[] | undefined> = [];
  const server = createServer(async (request, response) => {
    if (request.url === '/.well-known/1mcp/runtime-identity') {
      response.writeHead(404).end();
      return;
    }
    if (request.url === '/oauth/') {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    if (request.method === 'DELETE') {
      retired.push(request.headers['mcp-session-id']);
      response.writeHead(204).end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const message = JSON.parse(body) as { id?: number };
    if (typeof message.id === 'number') pending.set(message.id, response);
    else response.writeHead(202).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const home = path.join(directory, 'home');
  await mkdir(home);
  const env = createTestProcessEnvironment(
    { ONE_MCP_CONFIG_DIR: directory, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') },
    Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('ONE_MCP_'))),
  );
  const child = spawn(
    process.execPath,
    [cli, 'proxy', '--url', url, '--config-dir', directory, '--log-level', 'error'],
    {
      cwd: directory,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const frames: Array<{ id?: number; result?: object; error?: object }> = [];
  let stderr = '';
  let exit: { code: number | null; signal: string | null } | undefined;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    frames.push(JSON.parse(line));
  });
  child.stderr.on('data', (data) => (stderr += String(data)));
  const closed = new Promise<void>((resolve) => {
    child.once('close', (code, signal) => {
      exit = { code, signal };
      resolve();
    });
  });
  function send(message: object): void {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  async function received(id: number): Promise<ServerResponse> {
    await vi.waitFor(
      () => expect(pending.has(id), `request ${id}; exit ${JSON.stringify(exit)}; ${stderr}`).toBe(true),
      {
        timeout: 10_000,
      },
    );
    return pending.get(id)!;
  }
  async function frame(id: number) {
    await vi.waitFor(
      () =>
        expect(
          frames.some((message) => message.id === id),
          stderr,
        ).toBe(true),
      { timeout: 10_000 },
    );
    return frames.find((message) => message.id === id);
  }
  async function finish() {
    if (!child.stdin.writableEnded) child.stdin.end();
    // Observe an actual clean exit, not an SDK close() that may escalate to a signal.
    await vi.waitFor(() => expect(exit, stderr).toEqual({ code: 0, signal: null }), { timeout: 10_000 });
  }
  async function cleanup() {
    if (!exit) child.kill();
    await closed;
    lines.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
  return { child, send, received, frame, frames, retired, finish, cleanup };
}

describe('built proxy session retirement on stdin EOF', () => {
  it('never deletes an ambiguous session when initialize responses are reordered', async () => {
    const proxy = await fixture();
    try {
      proxy.send({ method: 'initialize', id: 1, params });
      const first = await proxy.received(1);
      proxy.send({ method: 'initialize', id: 2, params });
      const second = await proxy.received(2);
      // Give the SDK the second response headers first, but hold its JSON until the first error arrives.
      second.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'B' });
      second.flushHeaders();
      await delay(100);
      first.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'A' });
      first.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'failed' } }));
      expect(await proxy.frame(1)).toMatchObject({ error: { code: -32603 } });
      second.end(JSON.stringify({ jsonrpc: '2.0', id: 2, result: validResult }));
      expect(await proxy.frame(2)).toMatchObject({ result: validResult });
      await proxy.finish();
      expect(proxy.retired).toEqual([]);
    } finally {
      await proxy.cleanup();
    }
  });

  it.each([false, true])('validates full initialize result before retirement (valid=%s)', async (valid) => {
    const proxy = await fixture();
    try {
      proxy.send({ method: 'initialize', id: 1, params });
      const result = valid ? validResult : { protocolVersion: validResult.protocolVersion };
      reply(await proxy.received(1), 1, result, 'owned');
      expect(await proxy.frame(1)).toMatchObject({ result });
      await proxy.finish();
      expect(proxy.retired).toEqual(valid ? ['owned'] : []);
    } finally {
      await proxy.cleanup();
    }
  });

  it.each([false, true])('bounds EOF while an accepted reply is pending (stalled=%s)', async (stalled) => {
    const proxy = await fixture();
    try {
      proxy.send({ method: 'initialize', id: 1, params });
      reply(await proxy.received(1), 1, validResult, 'owned');
      expect(await proxy.frame(1)).toMatchObject({ result: validResult });
      proxy.send({ method: 'tools/list', id: 2 });
      const response = await proxy.received(2);
      proxy.child.stdin.end();
      if (!stalled) {
        await delay(150);
        reply(response, 2, { tools: [] });
        expect(await proxy.frame(2)).toMatchObject({ result: { tools: [] } });
      }
      // A stalled reply never arrives before exit rather than relying on an elapsed-time assertion.
      await proxy.finish();
      expect(proxy.frames.some((message) => message.id === 2)).toBe(!stalled);
      expect(proxy.retired).toEqual(stalled ? [] : ['owned']);
    } finally {
      await proxy.cleanup();
    }
  });
});
