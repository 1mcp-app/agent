import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import ConfigContext from '@src/config/configContext.js';
import { McpConfigManager } from '@src/config/mcpConfigManager.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { ServerManager } from '@src/core/server/serverManager.js';
import { ADMIN_SESSION_COOKIE_NAME, AdminIdentityService } from '@src/domains/admin/adminIdentityService.js';

import type { Application } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { ExpressServer } from './server.js';

const protectedResourceSchema = z.object({
  resource: z.string().url(),
  authorization_servers: z.array(z.string().url()).min(1),
  scopes_supported: z.array(z.string()),
  resource_name: z.string().min(1),
});

const authServerMetadataSchema = z.object({
  issuer: z.string().url(),
  authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
  registration_endpoint: z.string().url(),
  code_challenge_methods_supported: z.array(z.string()),
});

const registeredClientSchema = z.object({
  client_id: z.string().min(1),
});

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  refresh_token: z.string().min(1).optional(),
  scope: z.string(),
});

function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(48).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function extractInputValue(html: string, name: string): string {
  const match = new RegExp(`name="${name}"\\s+value="([^"]+)"`, 'u').exec(html);
  if (!match?.[1]) {
    throw new Error(`Missing hidden form input "${name}" in consent HTML`);
  }
  return match[1];
}

function extractResourceMetadataUrl(wwwAuthenticate: string | null): string {
  expect(wwwAuthenticate).toBeTruthy();
  const match = /resource_metadata="([^"]+)"/u.exec(wwwAuthenticate ?? '');
  if (!match?.[1]) {
    throw new Error(`Missing resource_metadata parameter in WWW-Authenticate: ${wwwAuthenticate}`);
  }
  return match[1];
}

async function postForm(url: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  });
}

/** Raw HTTP probe used only for unauthenticated 401 discovery and rejected-token error checks. */
async function probeMcpUnauthorized(mcpUrl: string, bearerToken?: string) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  return fetch(mcpUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'oauth-client-flow-probe', version: '1.0.0' },
      },
    }),
  });
}

/** Connects an MCP SDK Client over StreamableHTTPClientTransport with a swappable Bearer token for refresh continuity. */
async function connectSdkClient(mcpUrl: string, initialToken: string) {
  let activeToken = initialToken;
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${activeToken}`);
      return fetch(input, { ...init, headers });
    },
  });
  const client = new Client({ name: 'oauth-client-flow-test', version: '1.0.0' });
  await client.connect(transport);
  return {
    client,
    transport,
    setToken(nextToken: string) {
      activeToken = nextToken;
    },
    async close() {
      await client.close();
    },
  };
}

describe('Inbound OAuth happy flows for agy, codex, and claude clients', () => {
  let tempDir: string;
  let configPath: string;
  let httpServer: Server;
  let expressServer: ExpressServer;
  let baseUrl: string;
  let mcpUrl: string;
  let operatorCookie: string;
  let originalConfig: ReturnType<AgentConfigManager['getConfig']>;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), '1mcp-oauth-client-flows-'));
    configPath = path.join(tempDir, 'mcp.json');
    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {}, mcpTemplates: {} }));
    ConfigContext.getInstance().setConfigPath(configPath);

    const mcpConfig = McpConfigManager.getInstance(configPath);
    vi.spyOn(mcpConfig, 'getAvailableTags').mockReturnValue(['homelab', 'readonly']);

    let appHandler: Application | undefined;
    httpServer = createServer((req, res) => {
      if (!appHandler) {
        res.statusCode = 503;
        res.end('Server initializing');
        return;
      }
      appHandler(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    const address = httpServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind ephemeral loopback port');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    mcpUrl = `${baseUrl}/mcp`;

    const configManager = AgentConfigManager.getInstance();
    originalConfig = configManager.getConfig();
    const sessionsDir = path.join(tempDir, 'sessions');
    configManager.updateConfig({
      host: '127.0.0.1',
      port: address.port,
      externalUrl: baseUrl,
      runtimeScopeStoragePath: tempDir,
      features: {
        ...originalConfig.features,
        auth: true,
        scopeValidation: true,
        enhancedSecurity: false,
      },
      auth: {
        ...originalConfig.auth,
        credentialStore: 'file',
        sessionStoragePath: sessionsDir,
      },
      rateLimit: {
        windowMs: 60_000,
        max: 1_000,
      },
      admin: {
        ...originalConfig.admin,
        enabled: true,
      },
    });

    await ServerManager.resetInstance();
    const serverManager = ServerManager.getOrCreateInstance(
      { name: '1mcp-oauth-client-flow-test', version: '1.0.0' },
      { capabilities: { tools: {}, resources: {}, prompts: {}, completions: {}, logging: {} } },
      new Map(),
      {},
    );
    expressServer = new ExpressServer(serverManager);
    appHandler = (expressServer as unknown as { app: Application }).app;

    const runtimeScopeId = (
      expressServer as unknown as { runtimeIdentityService: { getRuntimeScopeId: () => string } }
    ).runtimeIdentityService.getRuntimeScopeId();
    const admin = new AdminIdentityService({ storageDir: tempDir, runtimeScopeId });
    await admin.bootstrapFirstAdmin({ username: 'operator', password: 'correct horse battery staple' });
    const login = await admin.login({ username: 'operator', password: 'correct horse battery staple' });
    operatorCookie = `${ADMIN_SESSION_COOKIE_NAME}=${login.sessionToken}`;
  }, 30_000);

  afterAll(async () => {
    expressServer?.shutdown();
    await ServerManager.resetInstance();
    AgentConfigManager.getInstance().updateConfig(originalConfig);
    ConfigContext.getInstance().reset();
    httpServer?.closeAllConnections();
    if (httpServer) {
      await new Promise<void>((resolve, reject) => httpServer.close((error) => (error ? reject(error) : resolve())));
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function runOAuthConsentAndTokenExchange(options: {
    clientName: string;
    registeredRedirectUri: string;
    requestedRedirectUri: string;
    expectedFormActionTarget: string;
    resource: string;
    state: string;
    scope?: string;
  }) {
    const registrationResponse = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: options.clientName,
        redirect_uris: [options.registeredRedirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(registrationResponse.status, await registrationResponse.clone().text()).toBe(201);
    const { client_id: clientId } = registeredClientSchema.parse(await registrationResponse.json());

    const { codeVerifier, codeChallenge } = createPkcePair();
    const authorizeUrl = new URL(`${baseUrl}/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: options.requestedRedirectUri,
      state: options.state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      resource: options.resource,
      ...(options.scope ? { scope: options.scope } : {}),
    }).toString();

    const authorizeRedirect = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(authorizeRedirect.status).toBe(303);
    const adminAuthorizeLocation = authorizeRedirect.headers.get('location');
    expect(adminAuthorizeLocation).toMatch(/^\/admin\/oauth\/authorize\?/u);

    const consentPageResponse = await fetch(`${baseUrl}${adminAuthorizeLocation}`, {
      headers: { Cookie: operatorCookie },
      redirect: 'manual',
    });
    expect(consentPageResponse.status).toBe(200);
    expect(consentPageResponse.headers.get('content-security-policy')).toContain(
      `form-action 'self' ${options.expectedFormActionTarget};`,
    );
    const consentHtml = await consentPageResponse.text();
    const authRequestId = extractInputValue(consentHtml, 'auth_request_id');
    const csrfToken = extractInputValue(consentHtml, 'csrf_token');

    const consentSubmitResponse = await postForm(
      `${baseUrl}/admin/oauth/consent`,
      {
        auth_request_id: authRequestId,
        csrf_token: csrfToken,
        action: 'approve',
        scopes: 'tag:homelab',
      },
      { Cookie: operatorCookie },
    );
    expect(consentSubmitResponse.status).toBe(302);
    const callbackLocation = consentSubmitResponse.headers.get('location');
    expect(callbackLocation).toBeTruthy();
    const callbackUrl = new URL(callbackLocation!);
    expect(`${callbackUrl.origin}${callbackUrl.pathname}`).toBe(options.requestedRedirectUri);
    expect(callbackUrl.searchParams.get('state')).toBe(options.state);
    const authorizationCode = callbackUrl.searchParams.get('code');
    expect(authorizationCode).toMatch(/^code-/u);

    const tokenResponse = await postForm(`${baseUrl}/token`, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code: authorizationCode!,
      redirect_uri: options.requestedRedirectUri,
      code_verifier: codeVerifier,
      resource: options.resource,
    });
    expect(tokenResponse.status, await tokenResponse.clone().text()).toBe(200);
    const tokens = tokenResponseSchema.parse(await tokenResponse.json());
    return { clientId, tokens };
  }

  it('completes the agy (Antigravity CLI) happy flow with strict /mcp PRM matching, HTTPS callback CSP, SDK session, and refresh continuation', async () => {
    // 1. Unauthenticated probe must advertise /.well-known/oauth-protected-resource/mcp
    const unauth = await probeMcpUnauthorized(mcpUrl);
    expect(unauth.status).toBe(401);
    const metadataUrl = extractResourceMetadataUrl(unauth.headers.get('www-authenticate'));
    expect(metadataUrl).toBe(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);

    // 2. agy strictly requires Protected Resource Metadata `resource` to match the configured MCP server URL
    const prmResponse = await fetch(metadataUrl);
    expect(prmResponse.status).toBe(200);
    const prm = protectedResourceSchema.parse(await prmResponse.json());
    expect(prm.resource).toBe(mcpUrl);
    expect(prm.authorization_servers[0]).toBe(`${baseUrl}/`);

    // 3. Discover Authorization Server metadata with PKCE S256 + DCR
    const asUrl = new URL('/.well-known/oauth-authorization-server', prm.authorization_servers[0]);
    const asResponse = await fetch(asUrl);
    expect(asResponse.status).toBe(200);
    const asMeta = authServerMetadataSchema.parse(await asResponse.json());
    expect(asMeta.code_challenge_methods_supported).toContain('S256');
    expect(asMeta.registration_endpoint).toBe(`${baseUrl}/register`);

    // 4. DCR + consent + PKCE exchange with Antigravity's fixed HTTPS callback URI
    const agyCallback = 'https://antigravity.google/oauth-callback';
    const { clientId, tokens } = await runOAuthConsentAndTokenExchange({
      clientName: 'Google Antigravity',
      registeredRedirectUri: agyCallback,
      requestedRedirectUri: agyCallback,
      expectedFormActionTarget: agyCallback,
      resource: mcpUrl,
      state: 'agy-happy-state',
      scope: 'tag:homelab',
    });

    // 5. Connect with the MCP SDK client (initialize + notifications/initialized) and list tools on the live session
    const session = await connectSdkClient(mcpUrl, tokens.access_token);
    try {
      const initialSessionId = session.transport.sessionId;
      expect(initialSessionId).toBeTruthy();
      expect(session.client.getServerVersion()?.name).toBe('1mcp-oauth-client-flow-test');
      const initialTools = await session.client.listTools();
      expect(Array.isArray(initialTools.tools)).toBe(true);

      // 6. Rotate refresh token and continue using the existing authenticated session
      expect(tokens.refresh_token).toBeTruthy();
      const refreshResponse = await postForm(`${baseUrl}/token`, {
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: tokens.refresh_token!,
        resource: mcpUrl,
      });
      expect(refreshResponse.status, await refreshResponse.clone().text()).toBe(200);
      const refreshed = tokenResponseSchema.parse(await refreshResponse.json());

      session.setToken(refreshed.access_token);
      const continuedTools = await session.client.listTools();
      expect(Array.isArray(continuedTools.tools)).toBe(true);
      expect(session.transport.sessionId).toBe(initialSessionId);
    } finally {
      await session.close();
    }
  });

  it('completes the codex happy flow with cross-port loopback DCR and both /mcp and legacy root resources', async () => {
    const unauth = await probeMcpUnauthorized(mcpUrl);
    expect(unauth.status).toBe(401);
    const metadataUrl = extractResourceMetadataUrl(unauth.headers.get('www-authenticate'));
    expect(metadataUrl).toBe(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);

    // Legacy root PRM fallback remains available for older clients and non-/mcp endpoints
    const rootPrmResponse = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    expect(rootPrmResponse.status).toBe(200);
    const rootPrm = protectedResourceSchema.parse(await rootPrmResponse.json());
    expect(rootPrm.resource).toBe(`${baseUrl}/`);

    // Codex registers a loopback URI and authorizes on an ephemeral loopback port (RFC 8252 §7.3)
    const { tokens: mcpTokens } = await runOAuthConsentAndTokenExchange({
      clientName: 'Codex CLI',
      registeredRedirectUri: 'http://127.0.0.1:1/callback',
      requestedRedirectUri: 'http://127.0.0.1:43123/callback',
      expectedFormActionTarget: 'http://127.0.0.1:43123',
      resource: mcpUrl,
      state: 'codex-mcp-state',
      scope: 'tag:homelab',
    });
    const mcpSession = await connectSdkClient(mcpUrl, mcpTokens.access_token);
    try {
      expect(mcpSession.transport.sessionId).toBeTruthy();
      const tools = await mcpSession.client.listTools();
      expect(Array.isArray(tools.tools)).toBe(true);
    } finally {
      await mcpSession.close();
    }

    // Existing Codex grants bound to root resource also remain valid on /mcp
    const { tokens: rootTokens } = await runOAuthConsentAndTokenExchange({
      clientName: 'Codex CLI (root resource)',
      registeredRedirectUri: 'http://127.0.0.1:1/callback',
      requestedRedirectUri: 'http://127.0.0.1:43124/callback',
      expectedFormActionTarget: 'http://127.0.0.1:43124',
      resource: `${baseUrl}/`,
      state: 'codex-root-state',
      scope: 'tag:homelab',
    });
    const rootSession = await connectSdkClient(mcpUrl, rootTokens.access_token);
    try {
      expect(rootSession.transport.sessionId).toBeTruthy();
      const tools = await rootSession.client.listTools();
      expect(Array.isArray(tools.tools)).toBe(true);
    } finally {
      await rootSession.close();
    }
  });

  it('completes the claude (Claude Code) happy flow with localhost loopback DCR and /mcp resource', async () => {
    const unauth = await probeMcpUnauthorized(mcpUrl);
    expect(unauth.status).toBe(401);
    const metadataUrl = extractResourceMetadataUrl(unauth.headers.get('www-authenticate'));
    const prm = protectedResourceSchema.parse(await (await fetch(metadataUrl)).json());
    expect(prm.resource).toBe(mcpUrl);

    const { tokens } = await runOAuthConsentAndTokenExchange({
      clientName: 'Claude Code',
      registeredRedirectUri: 'http://localhost:54321/callback',
      requestedRedirectUri: 'http://localhost:54321/callback',
      expectedFormActionTarget: 'http://localhost:54321',
      resource: mcpUrl,
      state: 'claude-happy-state',
      scope: 'tag:homelab',
    });

    const session = await connectSdkClient(mcpUrl, tokens.access_token);
    try {
      expect(session.transport.sessionId).toBeTruthy();
      const tools = await session.client.listTools();
      expect(Array.isArray(tools.tools)).toBe(true);
    } finally {
      await session.close();
    }
  });

  it('rejects unknown PRM paths with 404 and rejects tokens issued for a different resource path', async () => {
    expect((await fetch(`${baseUrl}/.well-known/oauth-protected-resource/unknown`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/.well-known/oauth-authorization-server/mcp`)).status).toBe(404);

    const { tokens: wrongPathTokens } = await runOAuthConsentAndTokenExchange({
      clientName: 'Wrong Resource Client',
      registeredRedirectUri: 'http://127.0.0.1:1/callback',
      requestedRedirectUri: 'http://127.0.0.1:43125/callback',
      expectedFormActionTarget: 'http://127.0.0.1:43125',
      resource: `${baseUrl}/other`,
      state: 'wrong-resource-state',
      scope: 'tag:homelab',
    });

    const rejected = await probeMcpUnauthorized(mcpUrl, wrongPathTokens.access_token);
    expect(rejected.status).toBe(401);
    expect(extractResourceMetadataUrl(rejected.headers.get('www-authenticate'))).toBe(
      `${baseUrl}/.well-known/oauth-protected-resource/mcp`,
    );
  });
});
