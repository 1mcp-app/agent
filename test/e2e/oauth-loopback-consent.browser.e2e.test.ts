import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';

import { SDKOAuthServerProvider } from '@src/auth/sdkOAuthServerProvider.js';
import { McpConfigManager } from '@src/config/mcpConfigManager.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { ADMIN_SESSION_COOKIE_NAME, AdminIdentityService } from '@src/domains/admin/adminIdentityService.js';
import { createOAuthRoutes } from '@src/transport/http/routes/oauthRoutes.js';
import {
  createOperatorConsentGuard,
  createOperatorConsentRoutes,
} from '@src/transport/http/routes/operatorConsentRoutes.js';

import express from 'express';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const HTTPS_CALLBACK_HOST = 'oauth-callback.example.test';

let resolveCallback: ((url: URL) => void) | undefined;
let resolveHttpsCallback: ((url: URL) => void) | undefined;

const registeredClientSchema = z.object({ client_id: z.string().min(1) });
const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  scope: z.string(),
});

describe('OAuth loopback consent browser flow', () => {
  let authServer: Server;
  let callbackServer: Server;
  let httpsCallbackServer: HttpsServer;
  let authBaseUrl: string;
  let callbackUrl: string;
  let httpsCallbackUrl: string;
  let browser: Browser;
  let provider: SDKOAuthServerProvider;
  let storageDir: string;
  let originalAuthEnabled: boolean;
  let operatorSession: string;

  beforeAll(async () => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), '1mcp-oauth-browser-'));
    originalAuthEnabled = AgentConfigManager.getInstance().get('features').auth;
    AgentConfigManager.getInstance().get('features').auth = true;
    vi.spyOn(McpConfigManager, 'getInstance').mockReturnValue({
      getAvailableTags: () => ['test', 'other'],
    } as unknown as McpConfigManager);

    callbackServer = createServer((request, response) => {
      resolveCallback?.(new URL(request.url ?? '/', callbackUrl));
      resolveCallback = undefined;
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end('Authorization complete');
    });
    callbackUrl = `${await listenOnLoopback(callbackServer)}/callback`;

    const httpsCredentials = createSelfSignedCertificate(HTTPS_CALLBACK_HOST);
    httpsCallbackServer = createHttpsServer(httpsCredentials, (request, response) => {
      resolveHttpsCallback?.(new URL(request.url ?? '/', httpsCallbackUrl));
      resolveHttpsCallback = undefined;
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end('Authorization complete');
    });
    const httpsCallbackPort = await listenOnLoopbackPort(httpsCallbackServer);
    httpsCallbackUrl = `https://${HTTPS_CALLBACK_HOST}:${httpsCallbackPort}/oauth-callback`;

    const app = express();
    app.use(express.urlencoded({ extended: false }));
    authServer = createServer(app);
    authBaseUrl = await listenOnLoopback(authServer);
    provider = new SDKOAuthServerProvider(storageDir, 'browser-runtime-scope');
    const issuerUrl = new URL(`${authBaseUrl}/`);
    const authRouter = mcpAuthRouter({
      provider,
      issuerUrl,
      baseUrl: issuerUrl,
      scopesSupported: ['tag:test', 'tag:other'],
      authorizationOptions: { rateLimit: false },
      tokenOptions: { rateLimit: false },
      revocationOptions: { rateLimit: false },
      clientRegistrationOptions: { rateLimit: false },
    });
    const admin = new AdminIdentityService({ storageDir, runtimeScopeId: 'browser-runtime-scope' });
    await admin.bootstrapFirstAdmin({ username: 'operator', password: 'correct horse battery staple' });
    operatorSession = (await admin.login({ username: 'operator', password: 'correct horse battery staple' }))
      .sessionToken;
    const guard = createOperatorConsentGuard(admin, true);
    const oauthRouter = createOAuthRoutes(provider, undefined, undefined, guard);
    app.use(createOperatorConsentRoutes(authRouter, oauthRouter, guard));
    app.use(authRouter);
    app.use('/oauth', oauthRouter);
    browser = await chromium.launch({
      headless: true,
      args: [`--host-resolver-rules=MAP ${HTTPS_CALLBACK_HOST} 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`],
    });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    provider?.shutdown();
    await closeServer(authServer);
    await closeServer(callbackServer);
    await closeServer(httpsCallbackServer);
    fs.rmSync(storageDir, { recursive: true, force: true });
    AgentConfigManager.getInstance().get('features').auth = originalAuthEnabled;
    vi.restoreAllMocks();
  });

  it('completes DCR, cross-port loopback consent, PKCE exchange, and refresh rotation', async () => {
    const registrationResponse = await fetch(`${authBaseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Loopback Browser Client',
        redirect_uris: ['http://127.0.0.1:1/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(registrationResponse.status, await registrationResponse.clone().text()).toBe(201);
    const client = registeredClientSchema.parse(await registrationResponse.json());

    const codeVerifier = randomBytes(48).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const resource = `${authBaseUrl}/mcp`;
    const authorizationUrl = new URL(`${authBaseUrl}/authorize`);
    authorizationUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: callbackUrl,
      scope: 'tag:test tag:other',
      state: 'browser-state',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      resource,
    }).toString();

    const context = await browser.newContext();
    await context.addCookies([
      {
        name: ADMIN_SESSION_COOKIE_NAME,
        value: operatorSession,
        domain: '127.0.0.1',
        path: '/admin',
        httpOnly: true,
        sameSite: 'Strict',
      },
    ]);
    const page = await context.newPage();
    try {
      const consentResponse = await page.goto(authorizationUrl.toString());
      expect(consentResponse?.status()).toBe(200);
      expect(consentResponse?.headers()['content-security-policy']).toContain(
        `form-action 'self' ${new URL(callbackUrl).origin}`,
      );
      await page.getByText('renew this access for up to 30 days').waitFor({ state: 'visible' });

      const callbackReceived = waitForCallback();
      await page.getByRole('button', { name: 'Approve' }).click();
      const callback = await callbackReceived;
      expect(callback.searchParams.get('state')).toBe('browser-state');
      const authorizationCode = callback.searchParams.get('code');
      expect(authorizationCode).toMatch(/^code-/);

      const tokenResponse = await postForm(`${authBaseUrl}/token`, {
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code: authorizationCode!,
        redirect_uri: callbackUrl,
        code_verifier: codeVerifier,
        resource,
      });
      expect(tokenResponse.status, await tokenResponse.clone().text()).toBe(200);
      const tokens = tokenResponseSchema.parse(await tokenResponse.json());
      expect(tokens.access_token).toMatch(/^tk-/);
      expect(tokens.refresh_token).toMatch(/^rt-[A-Za-z0-9_-]{43}$/);

      const expandedScopeResponse = await postForm(`${authBaseUrl}/token`, {
        grant_type: 'refresh_token',
        client_id: client.client_id,
        refresh_token: tokens.refresh_token,
        scope: 'tag:test tag:outside',
        resource,
      });
      expect(expandedScopeResponse.status).toBe(400);
      await expect(expandedScopeResponse.json()).resolves.toMatchObject({ error: 'invalid_scope' });

      const wrongResourceResponse = await postForm(`${authBaseUrl}/token`, {
        grant_type: 'refresh_token',
        client_id: client.client_id,
        refresh_token: tokens.refresh_token,
        resource: `${authBaseUrl}/other`,
      });
      expect(wrongResourceResponse.status).toBe(400);
      await expect(wrongResourceResponse.json()).resolves.toMatchObject({ error: 'invalid_target' });

      const refreshResponse = await postForm(`${authBaseUrl}/token`, {
        grant_type: 'refresh_token',
        client_id: client.client_id,
        refresh_token: tokens.refresh_token,
        scope: 'tag:test',
        resource,
      });
      expect(refreshResponse.status, await refreshResponse.clone().text()).toBe(200);
      const rotated = tokenResponseSchema.parse(await refreshResponse.json());
      expect(rotated.access_token).toMatch(/^tk-/);
      expect(rotated.refresh_token).toMatch(/^rt-/);
      expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
      expect(rotated.scope).toBe('tag:test');

      const replayResponse = await postForm(`${authBaseUrl}/token`, {
        grant_type: 'refresh_token',
        client_id: client.client_id,
        refresh_token: tokens.refresh_token,
        resource,
      });
      expect(replayResponse.status).toBe(400);
      await expect(replayResponse.json()).resolves.toMatchObject({ error: 'invalid_grant' });
      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow('Invalid or expired access token');
      await expect(provider.verifyAccessToken(rotated.access_token)).rejects.toThrow('Invalid or expired access token');

      const secondVerifier = randomBytes(48).toString('base64url');
      const secondChallenge = createHash('sha256').update(secondVerifier).digest('base64url');
      const secondAuthorizationUrl = new URL(`${authBaseUrl}/authorize`);
      secondAuthorizationUrl.search = new URLSearchParams({
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: callbackUrl,
        scope: 'tag:test',
        state: 'revocation-state',
        code_challenge: secondChallenge,
        code_challenge_method: 'S256',
        resource,
      }).toString();

      await page.goto(secondAuthorizationUrl.toString());
      const secondCallbackReceived = waitForCallback();
      await page.getByRole('button', { name: 'Approve' }).click();
      const secondCallback = await secondCallbackReceived;
      const secondTokenResponse = await postForm(`${authBaseUrl}/token`, {
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code: secondCallback.searchParams.get('code')!,
        redirect_uri: callbackUrl,
        code_verifier: secondVerifier,
        resource,
      });
      expect(secondTokenResponse.status).toBe(200);
      const secondTokens = tokenResponseSchema.parse(await secondTokenResponse.json());

      const revocationResponse = await postForm(`${authBaseUrl}/revoke`, {
        token: secondTokens.refresh_token,
        client_id: client.client_id,
      });
      expect(revocationResponse.status, await revocationResponse.clone().text()).toBe(200);
      await expect(provider.verifyAccessToken(secondTokens.access_token)).rejects.toThrow(
        'Invalid or expired access token',
      );
      const revokedRefreshResponse = await postForm(`${authBaseUrl}/token`, {
        grant_type: 'refresh_token',
        client_id: client.client_id,
        refresh_token: secondTokens.refresh_token,
        resource,
      });
      expect(revokedRefreshResponse.status).toBe(400);
      await expect(revokedRefreshResponse.json()).resolves.toMatchObject({ error: 'invalid_grant' });
    } finally {
      await context.close();
    }
  }, 30_000);

  it('completes DCR, registered HTTPS callback consent (Antigravity-style), and PKCE exchange without CSP block', async () => {
    const registrationResponse = await fetch(`${authBaseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Google Antigravity',
        redirect_uris: [httpsCallbackUrl],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(registrationResponse.status, await registrationResponse.clone().text()).toBe(201);
    const client = registeredClientSchema.parse(await registrationResponse.json());

    const codeVerifier = randomBytes(48).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const resource = `${authBaseUrl}/mcp`;
    const authorizationUrl = new URL(`${authBaseUrl}/authorize`);
    authorizationUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: httpsCallbackUrl,
      scope: 'tag:test',
      state: 'https-callback-state',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      resource,
    }).toString();

    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    await context.addCookies([
      {
        name: ADMIN_SESSION_COOKIE_NAME,
        value: operatorSession,
        domain: '127.0.0.1',
        path: '/admin',
        httpOnly: true,
        sameSite: 'Strict',
      },
    ]);
    const page = await context.newPage();
    try {
      const consentResponse = await page.goto(authorizationUrl.toString());
      expect(consentResponse?.status()).toBe(200);
      expect(consentResponse?.headers()['content-security-policy']).toContain(
        `form-action 'self' ${httpsCallbackUrl};`,
      );

      const callbackReceived = waitForHttpsCallback();
      await page.getByRole('button', { name: 'Approve' }).click();
      const callback = await callbackReceived;
      expect(callback.pathname).toBe('/oauth-callback');
      expect(callback.searchParams.get('state')).toBe('https-callback-state');
      const authorizationCode = callback.searchParams.get('code');
      expect(authorizationCode).toMatch(/^code-/);

      const tokenResponse = await postForm(`${authBaseUrl}/token`, {
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code: authorizationCode!,
        redirect_uri: httpsCallbackUrl,
        code_verifier: codeVerifier,
        resource,
      });
      expect(tokenResponse.status, await tokenResponse.clone().text()).toBe(200);
      const tokens = tokenResponseSchema.parse(await tokenResponse.json());
      expect(tokens.access_token).toMatch(/^tk-/);
      expect(tokens.refresh_token).toMatch(/^rt-/);
    } finally {
      await context.close();
    }
  }, 30_000);
});

function waitForCallback(timeoutMs = 10_000): Promise<URL> {
  return new Promise<URL>((resolve, reject) => {
    const timer = setTimeout(() => {
      resolveCallback = undefined;
      reject(new Error('Timed out waiting for the loopback callback'));
    }, timeoutMs);
    resolveCallback = (url) => {
      clearTimeout(timer);
      resolve(url);
    };
  });
}

function waitForHttpsCallback(timeoutMs = 10_000): Promise<URL> {
  return new Promise<URL>((resolve, reject) => {
    const timer = setTimeout(() => {
      resolveHttpsCallback = undefined;
      reject(new Error('Timed out waiting for the HTTPS callback'));
    }, timeoutMs);
    resolveHttpsCallback = (url) => {
      clearTimeout(timer);
      resolve(url);
    };
  });
}

async function listenOnLoopbackPort(server: Server | HttpsServer): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    const handleError = (error: Error) => {
      server.off('error', handleError);
      reject(error);
    };
    server.once('error', handleError);
    try {
      server.listen(0, '127.0.0.1', () => {
        server.off('error', handleError);
        resolve();
      });
    } catch (error) {
      server.off('error', handleError);
      reject(error);
    }
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Test server did not bind to a loopback port');
  }
  return address.port;
}

async function listenOnLoopback(server: Server): Promise<string> {
  return `http://127.0.0.1:${await listenOnLoopbackPort(server)}`;
}

async function closeServer(server: Server | HttpsServer | undefined): Promise<void> {
  if (!server?.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function createSelfSignedCertificate(hostname: string): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const spki = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }));

  const derLength = (length: number): Buffer => {
    if (length < 0x80) return Buffer.from([length]);
    const bytes: number[] = [];
    let remaining = length;
    while (remaining > 0) {
      bytes.unshift(remaining & 0xff);
      remaining >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const tlv = (tag: number, value: Buffer): Buffer =>
    Buffer.concat([Buffer.from([tag]), derLength(value.length), value]);
  const seq = (...items: Buffer[]): Buffer => tlv(0x30, Buffer.concat(items));
  const set = (...items: Buffer[]): Buffer => tlv(0x31, Buffer.concat(items));
  const oid = (dotted: string): Buffer => {
    const parts = dotted.split('.').map(Number);
    const out = [parts[0] * 40 + parts[1]];
    for (const part of parts.slice(2)) {
      const encoded: number[] = [];
      let value = part;
      encoded.unshift(value & 0x7f);
      value >>= 7;
      while (value > 0) {
        encoded.unshift((value & 0x7f) | 0x80);
        value >>= 7;
      }
      out.push(...encoded);
    }
    return tlv(0x06, Buffer.from(out));
  };
  const int = (bytes: Buffer): Buffer =>
    tlv(0x02, bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes);
  const utcTime = (date: Date): Buffer => {
    const pad = (n: number) => String(n).padStart(2, '0');
    const formatted =
      `${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
      `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
    return tlv(0x17, Buffer.from(formatted, 'ascii'));
  };

  const now = Date.now();
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  serial[0] |= 0x01;
  const sigAlg = seq(oid('1.2.840.10045.4.3.2'));
  const name = seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(hostname, 'utf8')))));
  const validity = seq(utcTime(new Date(now - 3_600_000)), utcTime(new Date(now + 86_400_000)));
  const sanValue = seq(tlv(0x82, Buffer.from(hostname, 'ascii')));
  const extensions = tlv(0xa3, seq(seq(oid('2.5.29.17'), tlv(0x04, sanValue))));
  const tbs = seq(tlv(0xa0, int(Buffer.from([0x02]))), int(serial), sigAlg, name, validity, name, spki, extensions);
  const signature = sign('sha256', tbs, privateKey);
  const certDer = seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0x00]), signature])));
  const pemBody = certDer.toString('base64').replace(/.{1,64}/g, '$&\n');
  return { key, cert: `-----BEGIN CERTIFICATE-----\n${pemBody}-----END CERTIFICATE-----\n` };
}

function postForm(url: string, values: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(values),
  });
}
