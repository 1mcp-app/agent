import { StreamableHTTPClientTransport as ModernStreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import * as constants from '@src/constants.js';
import { getLegacyClient, getLegacyTransport } from '@src/sdk/legacy/client/runtime/legacyOutboundConnection.js';
import { createTransports } from '@src/transport/transportFactory.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClientManager } from './clientManager.js';

vi.mock('@src/auth/oauthEndpointFetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@src/auth/oauthEndpointFetch.js')>();
  return {
    ...actual,
    createOAuthEndpointFetch: vi.fn(
      () => (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
    ),
  };
});

describe('OAuth reconnect with real SDK clients', () => {
  let storageDirectory: string;

  beforeEach(async () => {
    storageDirectory = await mkdtemp(join(tmpdir(), '1mcp-oauth-test-'));
    vi.spyOn(constants, 'getGlobalConfigDir').mockReturnValue(storageDirectory);
  });

  afterEach(async () => {
    await ClientManager.shutdownCurrent();
    ClientManager.resetInstance();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await rm(storageDirectory, { recursive: true, force: true });
  });

  it.each(
    (['legacy', 'auto', '2026-07-28'] as const).flatMap((protocolVersion) =>
      ['configured', 'fallback'].flatMap((recreation) =>
        ['complete', 'initiate'].map((action) => ({ protocolVersion, recreation, action })),
      ),
    ),
  )(
    'handles OAuth $action for an anonymous upstream using $protocolVersion and $recreation recreation',
    async ({ protocolVersion, recreation, action }) => {
      let resource = 'https://example.com/mcp';
      const handshakes: { method: string; sessionId: string | null }[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
          const { pathname } = new URL(String(url));
          if (pathname.includes('oauth-protected-resource')) {
            return Response.json({
              resource,
              authorization_servers: ['https://example.com'],
            });
          }
          if (pathname.includes('oauth-authorization-server')) {
            return Response.json({
              issuer: 'https://example.com',
              authorization_endpoint: 'https://example.com/authorize',
              token_endpoint: 'https://example.com/token',
              response_types_supported: ['code'],
              code_challenge_methods_supported: ['S256'],
            });
          }
          if (init?.method === 'GET') return new Response(null, { status: 405 });
          if (!init?.body) return new Response(null, { status: 202 });
          const request = JSON.parse(String(init.body));
          if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
          if (request.method !== 'initialize' && request.method !== 'server/discover') {
            throw new Error(`Unexpected request: ${request.method}`);
          }
          handshakes.push({ method: request.method, sessionId: new Headers(init.headers).get('mcp-session-id') });
          const capabilities = { tools: { listChanged: handshakes.length > 1 } };
          const result =
            request.method === 'initialize'
              ? {
                  protocolVersion: request.params.protocolVersion,
                  capabilities,
                  serverInfo: { name: 'upstream', version: '1' },
                }
              : {
                  resultType: 'complete',
                  ttlMs: 0,
                  cacheScope: 'private',
                  supportedVersions: ['2026-07-28'],
                  capabilities,
                };
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }), {
            headers: {
              'content-type': 'application/json',
              ...(request.method === 'initialize' ? { 'mcp-session-id': `session-${handshakes.length}` } : {}),
            },
          });
        }),
      );

      const transport = createTransports({
        upstream: {
          type: 'http',
          url: 'https://example.com/mcp',
          protocolVersion,
          connectionTimeout: 1000,
          oauth: { clientId: 'registered' },
        },
      }).upstream;
      if (!transport.oauthProvider) throw new Error('Expected OAuth provider');
      transport.oauthProvider.withAuthorizationCallback = async function <T>(
        _response: URLSearchParams,
        operation: () => Promise<T>,
      ): Promise<T> {
        return operation();
      };
      if (recreation === 'fallback') delete transport.recreate;
      const manager = ClientManager.getOrCreateInstance();
      await manager.createSingleClient('upstream', transport);
      const initial = manager.getClient('upstream');
      expect(initial.status).toBe('connected');
      expect(initial.authorizationUrl).toBeUndefined();
      const originalClient = getLegacyClient(initial);
      expect(originalClient.getServerCapabilities()).toEqual({ tools: { listChanged: false } });
      manager.getClient('upstream').authorizationUrl = 'https://example.com/expired-authorization';
      manager.getClient('upstream').oauthStartTime = '2020-01-01T00:00:00.000Z';

      // Closed SDK transports retain this ID. A fresh Client must not inherit it,
      // or connect resolves without negotiating or loading any capabilities.
      Object.assign(transport, { _sessionId: 'previous-session' });
      vi.spyOn(
        transport as StreamableHTTPClientTransport | ModernStreamableHTTPClientTransport,
        'finishAuth',
      ).mockResolvedValue(undefined);

      if (action === 'complete') await manager.completeOAuthAndReconnect('upstream', 'authorization-code');
      else {
        if (recreation === 'fallback') {
          resource = 'https://example.com/other';
          await expect(manager.initiateOAuth('upstream')).rejects.toThrow();
          resource = 'https://example.com/mcp';
        }
        await manager.initiateOAuth('upstream');
        const pending = manager.getClient('upstream');
        expect(pending.status).toBe('awaiting_oauth');
        const redirect = new URL(pending.authorizationUrl!);
        expect(redirect.origin + redirect.pathname).toBe('https://example.com/authorize');
        expect(redirect.searchParams.get('state')).toBeTruthy();
        expect(redirect.searchParams.get('code_challenge')).toBeTruthy();
        await manager.initiateOAuth('upstream');
        expect(pending.authorizationUrl).toBe(redirect.href);
        await manager.initiateOAuth('upstream', { restart: true });
        expect(pending.status).toBe('awaiting_oauth');
        const restarted = new URL(pending.authorizationUrl!);
        expect(restarted.searchParams.get('state')).toBeTruthy();
        expect(restarted.searchParams.get('state')).not.toBe(redirect.searchParams.get('state'));
        return;
      }

      const reconnected = manager.getClient('upstream');
      expect(transport.sessionId).toBe('previous-session');
      expect(getLegacyClient(reconnected)).not.toBe(originalClient);
      expect(handshakes).toEqual([
        { method: protocolVersion === 'legacy' ? 'initialize' : 'server/discover', sessionId: null },
        { method: protocolVersion === 'legacy' ? 'initialize' : 'server/discover', sessionId: null },
      ]);
      expect(getLegacyTransport(reconnected).sessionId).not.toBe('previous-session');
      expect(getLegacyClient(reconnected).getServerCapabilities()).toEqual({ tools: { listChanged: true } });
      expect(reconnected.capabilities).toEqual({ tools: { listChanged: true } });
      expect(reconnected.authorizationUrl).toBeUndefined();
      expect(reconnected.oauthStartTime).toBeUndefined();
    },
  );
});
