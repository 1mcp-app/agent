import { randomUUID } from 'node:crypto';

import { InboundOAuthStorageError } from '@src/auth/storage/inboundOAuthStorage.js';
import { NativeCredentialStoreError } from '@src/auth/storage/nativeCredentialStore.js';
import { OAuthStorageService } from '@src/auth/storage/oauthStorageService.js';
import { McpConfigManager } from '@src/config/mcpConfigManager.js';
import { AUTH_CONFIG } from '@src/constants.js';
import { RuntimeIdentityService } from '@src/core/runtime/runtimeIdentityService.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import logger from '@src/logger/logger.js';
import type { OAuthRegisteredClientsStore } from '@src/sdk/legacy/server/auth/clients.js';
import {
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
  ServerError,
} from '@src/sdk/legacy/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@src/sdk/legacy/server/auth/provider.js';
import type { AuthInfo } from '@src/sdk/legacy/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@src/sdk/legacy/shared/auth.js';
import { InsecureFilePermissionsError } from '@src/utils/filePermissions.js';
import { escapeHtml } from '@src/utils/validation/sanitization.js';
import {
  auditScopeOperation,
  scopesToTags,
  tagsToScopes,
  validateScopesAgainstAvailableTags,
} from '@src/utils/validation/scopeValidation.js';

import type { Response } from 'express';

const OAUTH_CONSENT_PAGE_CSP_SUFFIX =
  "style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none';";
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Reads from a credential repository, mapping a denied permission heal to an
 * actionable OAuth server_error instead of a bare 500.
 */
function readCredential<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof InboundOAuthStorageError || error instanceof NativeCredentialStoreError) {
      throw new ServerError(error.message);
    }
    if (error instanceof InsecureFilePermissionsError) {
      logger.error('sdkOAuthServerProvider.oauth.store.refused.insecure.credential.file.49dbe688', { error: error });
      throw new ServerError('Credential storage is not owner-only and could not be repaired');
    }
    throw error;
  }
}

/**
 * Async twin of readCredential for promise-returning repository calls —
 * a rejected promise must be remapped too, otherwise a denied heal still
 * surfaces as an unhandled internal error.
 */
async function readCredentialAsync<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof InboundOAuthStorageError || error instanceof NativeCredentialStoreError) {
      throw new ServerError(error.message);
    }
    if (error instanceof InsecureFilePermissionsError) {
      logger.error('sdkOAuthServerProvider.oauth.store.refused.insecure.credential.file.49dbe688', { error: error });
      throw new ServerError('Credential storage is not owner-only and could not be repaired');
    }
    throw error;
  }
}

/**
 * File-based OAuth clients store implementation using the new repository architecture
 */
class FileBasedClientsStore implements OAuthRegisteredClientsStore {
  private oauthStorage: OAuthStorageService;

  constructor(oauthStorage: OAuthStorageService) {
    this.oauthStorage = oauthStorage;
  }

  getClientKey(clientId: string): string {
    return `${AUTH_CONFIG.CLIENT.PREFIXES.CLIENT}${clientId}`;
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const clientKey = this.getClientKey(clientId);
    const clientData = readCredential(() => this.oauthStorage.clientDataRepository.get(clientKey));

    if (!clientData) {
      return undefined;
    }

    return clientData;
  }

  registerClient(client: OAuthClientInformationFull): OAuthClientInformationFull {
    const clientKey = this.getClientKey(client.client_id);
    // Store client for 30 days (same as original implementation)
    const ttlMs = AUTH_CONFIG.CLIENT.OAUTH.TTL_MS;

    try {
      readCredential(() => this.oauthStorage.clientDataRepository.save(clientKey, client, ttlMs));
      logger.info('sdkOAuthServerProvider.registered.oauth.client.1661d38f');
      return client;
    } catch (error) {
      logger.error('sdkOAuthServerProvider.failed.to.register.client.6886b57e', { error: error });
      throw error;
    }
  }
}

/**
 * Implementation of SDK's OAuthServerProvider interface using the new repository architecture.
 *
 * This provider implements OAuth 2.1 server functionality using the MCP SDK's interfaces
 * with the new layered storage architecture for better separation of concerns.
 */
export class SDKOAuthServerProvider implements OAuthServerProvider {
  /**
   * @deprecated Compatibility escape hatch for lower-level SDK/storage internals.
   * HTTP routes should use `OAuthAuthorizationFlow` operations instead of reaching into storage.
   */
  public oauthStorage: OAuthStorageService;
  private configManager: AgentConfigManager;
  private _clientsStore: OAuthRegisteredClientsStore;

  constructor(sessionStoragePath?: string, runtimeScopeId?: string) {
    const scopeId =
      runtimeScopeId ?? new RuntimeIdentityService({ storageDir: sessionStoragePath }).getRuntimeScopeId();
    this.configManager = AgentConfigManager.getInstance();
    this.oauthStorage = new OAuthStorageService(sessionStoragePath, scopeId, {
      credentialStore: this.configManager.get('auth').credentialStore ?? 'file',
      runtimeScope: this.configManager.get('runtimeScopeStoragePath') ?? sessionStoragePath,
    });
    this._clientsStore = new FileBasedClientsStore(this.oauthStorage);
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return this._clientsStore;
  }

  /**
   * Handles the authorization request with scope validation and user consent
   */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    await readCredentialAsync(() => this.oauthStorage.ready());
    logger.debug('sdkOAuthServerProvider.authorizing.client.375bc6df', { clientId: client.client_id });
    try {
      // Get requested scopes (default to all available tags if none specified)
      const requestedScopes = params.scopes || [];
      const configManager = McpConfigManager.getInstance();
      const availableTags = configManager.getAvailableTags();

      // If no scopes requested, default to all available tags
      const finalScopes = requestedScopes.length > 0 ? requestedScopes : tagsToScopes(availableTags);

      // Validate requested scopes against available tags
      const validation = validateScopesAgainstAvailableTags(finalScopes, availableTags);

      if (!validation.isValid) {
        auditScopeOperation('scope_validation_failed', {
          clientId: client.client_id,
          requestedScopes: finalScopes,
          success: false,
          error: validation.errors.join(', '),
        });

        logger.warn('sdkOAuthServerProvider.invalid.scopes.requested.by.client.cdde0cd5');

        res.status(400).json({
          error: 'invalid_scope',
          error_description: `Invalid scopes: ${validation.errors.join(', ')}`,
        });
        return;
      }

      // Check if this is a direct authorization (auto-approve) or requires user consent
      const requiresUserConsent = this.requiresUserConsent(client, finalScopes);

      if (requiresUserConsent) {
        // Show consent page
        await this.renderConsentPage(client, params, finalScopes, availableTags, res);
      } else {
        // Auto-approve with validated scopes
        await this.approveAuthorization(client, params, validation.validScopes, res);
      }
    } catch (error) {
      logger.error('sdkOAuthServerProvider.authorization.error.09b795f4', { error: error });
      res.status(500).json({ error: 'server_error', error_description: 'Internal server error' });
    }
  }

  /**
   * Determines if user consent is required for the authorization
   */
  private requiresUserConsent(client: OAuthClientInformationFull, _scopes: string[]): boolean {
    logger.debug('sdkOAuthServerProvider.requires.user.consent.13e2955f', { clientId: client.client_id });
    // For now, always require user consent for security
    // In the future, this could be configurable based on client trust level
    return true;
  }

  /**
   * Renders the consent page for scope selection
   */
  private async renderConsentPage(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    requestedScopes: string[],
    availableTags: string[],
    res: Response,
  ): Promise<void> {
    const csrfToken: unknown = res.locals?.oauthConsentCsrfToken;
    if (typeof csrfToken !== 'string' || !csrfToken) {
      res.status(403).json({ error: 'admin_session_required' });
      return;
    }
    // Create temporary authorization request to store the code challenge securely
    const authRequestId = this.oauthStorage.createAuthorizationRequest(
      client.client_id,
      params.redirectUri,
      params.codeChallenge,
      params.state,
      params.resource?.toString(),
      requestedScopes,
    );

    const scopeTags = scopesToTags(requestedScopes);
    const consentPageHtml = this.generateConsentPageHtml(client, authRequestId, scopeTags, availableTags, csrfToken);

    res.set('Content-Security-Policy', createConsentPageCsp(client, params.redirectUri));
    res.set('Content-Type', 'text/html');
    res.send(consentPageHtml);
  }

  /**
   * Approves the authorization and redirects back to client
   */
  public async approveAuthorization(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    grantedScopes: string[],
    res: Response,
  ): Promise<void> {
    logger.debug('sdkOAuthServerProvider.approving.authorization.ff36652b', { clientId: client.client_id });
    // Create authorization code with granted scopes
    const ttlMs = this.configManager.get('auth').oauthCodeTtlMs;
    const code = this.oauthStorage.authCodeRepository.create(
      client.client_id,
      params.redirectUri,
      params.resource?.toString() || '',
      grantedScopes,
      ttlMs,
      params.codeChallenge,
    );

    // Build redirect URL
    const redirectUrl = new URL(params.redirectUri);
    redirectUrl.searchParams.set('code', code);
    if (params.state) {
      redirectUrl.searchParams.set('state', params.state);
    }

    auditScopeOperation('authorization_granted', {
      clientId: client.client_id,
      requestedScopes: params.scopes || [],
      grantedScopes,
      success: true,
    });

    logger.info('sdkOAuthServerProvider.oauth.authorization.granted.for.client.d4fcb391', {
      clientId: client.client_id,
    });

    res.redirect(redirectUrl.toString());
  }

  /**
   * Generates the HTML for the consent page
   */
  private generateConsentPageHtml(
    client: OAuthClientInformationFull,
    authRequestId: string,
    requestedTags: string[],
    availableTags: string[],
    csrfToken = '',
  ): string {
    const clientName = escapeHtml(client.client_name || client.client_id);
    const escapedAuthRequestId = escapeHtml(authRequestId);
    const renewableAccessNotice = client.grant_types?.includes('refresh_token')
      ? '<p>This application can renew this access for up to 30 days.</p>'
      : '';

    return `
<!DOCTYPE html>
<html>
<head>
    <title>Authorize ${clientName}</title>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; margin: 0; padding: 20px; background: #f5f5f5; }
        .container { max-width: 500px; margin: 0 auto; background: white; padding: 30px; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
        h1 { color: #333; margin-bottom: 20px; }
        .app-info { background: #f8f9fa; padding: 15px; border-radius: 6px; margin-bottom: 20px; }
        .scopes-section { margin-bottom: 25px; }
        .scope-item { display: flex; align-items: center; margin-bottom: 10px; }
        .scope-item input { margin-right: 10px; }
        .scope-item label { flex: 1; }
        .tag-description { font-size: 0.9em; color: #666; margin-left: 25px; }
        .buttons { display: flex; gap: 10px; justify-content: flex-end; }
        .btn { padding: 10px 20px; border-radius: 4px; font-size: 14px; cursor: pointer; }
        .btn-primary { background: #007bff; color: white; border: none; }
        .btn-secondary { background: #6c757d; color: white; border: none; }
        .btn:hover { opacity: 0.9; }
        .security-notice { background: #fff3cd; border: 1px solid #ffeaa7; padding: 15px; border-radius: 4px; margin-bottom: 20px; }
    </style>
</head>
<body>
    <div class="container">
        <h1>Authorize Application</h1>

        <div class="app-info">
            <strong>${clientName}</strong> is requesting access to your MCP servers.
        </div>

        <div class="security-notice">
            <strong>Security Notice:</strong> Only grant access to server groups that this application needs.
            ${renewableAccessNotice}
        </div>

        <form method="POST" action="/admin/oauth/consent">
            <input type="hidden" name="auth_request_id" value="${escapedAuthRequestId}">
            <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">

            <div class="scopes-section">
                <h3>Server Access Permissions</h3>
                <p>Select which server groups this application can access:</p>

                ${availableTags
                  .map((tag) => {
                    const escapedTag = escapeHtml(tag);

                    return `
                    <div class="scope-item">
                        <input type="checkbox"
                               id="scope_${escapedTag}"
                               name="scopes"
                               value="tag:${escapedTag}"
                               ${requestedTags.includes(tag) ? 'checked' : ''}>
                        <label for="scope_${escapedTag}">
                            <strong>${escapedTag}</strong> servers
                        </label>
                    </div>
                    <div class="tag-description">
                        Access servers tagged with "${escapedTag}"
                    </div>
                `;
                  })
                  .join('')}
            </div>

            <div class="buttons">
                <button type="submit" name="action" value="deny" class="btn btn-secondary">Deny</button>
                <button type="submit" name="action" value="approve" class="btn btn-primary">Approve</button>
            </div>
        </form>
    </div>
</body>
</html>
    `;
  }

  /**
   * Retrieves the PKCE challenge for an authorization code
   */
  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    logger.debug('sdkOAuthServerProvider.challenge.for.authorization.code.9be5806a', { clientId: client.client_id });

    await readCredentialAsync(() => this.oauthStorage.ready());
    const codeData = readCredential(() => this.oauthStorage.authCodeRepository.get(authorizationCode));
    if (!codeData || codeData.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid authorization code');
    }

    return codeData.codeChallenge || '';
  }

  /**
   * Exchanges authorization code for access token
   */
  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    // Note: code verifier is checked in SDK's token.ts by default
    // it's unused here for that reason.
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    logger.debug('sdkOAuthServerProvider.exchanging.authorization.code.6ed093e7', { clientId: client.client_id });

    return readCredentialAsync(() =>
      this.oauthStorage.fileStorage.withExclusiveLock('auth-code-exchange', async () => {
        await readCredentialAsync(() => this.oauthStorage.ready());
        const codeData = readCredential(() => this.oauthStorage.authCodeRepository.get(authorizationCode));
        if (!codeData) {
          throw new InvalidGrantError('Invalid or expired authorization code');
        }

        // Validate client ID
        if (codeData.clientId !== client.client_id) {
          throw new InvalidGrantError('Invalid or expired authorization code');
        }

        // Validate redirect URI if provided
        if (redirectUri && codeData.redirectUri !== redirectUri) {
          throw new InvalidGrantError('Redirect URI mismatch');
        }

        // Validate resource if provided
        if (resource && codeData.resource && codeData.resource !== resource.toString()) {
          throw new InvalidTargetError('Resource mismatch');
        }

        // Delete the authorization code (one-time use)
        this.oauthStorage.authCodeRepository.delete(authorizationCode);

        // Create access token
        const tokenId = randomUUID();
        const accessToken = AUTH_CONFIG.SERVER.TOKEN.ID_PREFIX + tokenId;
        const ttlMs = this.configManager.get('auth').oauthTokenTtlMs;

        const refreshFamily = client.grant_types?.includes('refresh_token')
          ? await this.oauthStorage.refreshTokenFamilyRepository.create(
              client.client_id,
              codeData.scopes,
              codeData.resource || '',
              tokenId,
              (familyId) =>
                this.oauthStorage.sessionRepository.createRefreshFamilyAccessSession({
                  tokenId,
                  clientId: client.client_id,
                  resource: codeData.resource || '',
                  scopes: codeData.scopes,
                  ttlMs,
                  familyId,
                }),
            )
          : undefined;

        if (!refreshFamily) {
          this.oauthStorage.sessionRepository.createWithId(
            tokenId,
            client.client_id,
            codeData.resource || '',
            codeData.scopes,
            ttlMs,
          );
        }

        const tokens: OAuthTokens = {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: Math.floor(ttlMs / 1000),
          scope: codeData.scopes ? codeData.scopes.join(' ') : '',
          ...(refreshFamily ? { refresh_token: refreshFamily.refreshToken } : {}),
        };

        logger.info('sdkOAuthServerProvider.exchanged.authorization.code.for.access.token.f9c5dc9f', {
          clientId: client.client_id,
        });

        return tokens;
      }),
    );
  }

  /**
   * Atomically rotates a single-use refresh token and issues a new access token.
   */
  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    await readCredentialAsync(() => this.oauthStorage.ready());
    const repository = this.oauthStorage.refreshTokenFamilyRepository;
    const family = readCredential(() => repository.findByToken(refreshToken));
    if (!family || family.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid refresh token');
    }

    const requestedScopes = scopes ?? family.scopeCeiling;
    if (requestedScopes.some((scope) => !family.scopeCeiling.includes(scope))) {
      throw new InvalidScopeError('Requested scope exceeds the originally consented scope');
    }

    if (resource && resource.toString() !== family.resource) {
      throw new InvalidTargetError('Requested resource does not match the original resource');
    }

    const tokenId = randomUUID();
    const ttlMs = this.configManager.get('auth').oauthTokenTtlMs;
    const rotation = await readCredentialAsync(() =>
      repository.consume(refreshToken, client.client_id, tokenId, (familyId) =>
        this.oauthStorage.sessionRepository.createRefreshFamilyAccessSession({
          tokenId,
          clientId: client.client_id,
          resource: family.resource,
          scopes: requestedScopes,
          ttlMs,
          familyId,
        }),
      ),
    );
    if (rotation.status === 'replay') {
      this.revokeFamilyAccessTokens(rotation.family.accessTokenIds);
      throw new InvalidGrantError('Refresh token replay detected');
    }
    if (rotation.status !== 'rotated') {
      throw new InvalidGrantError('Invalid refresh token');
    }

    return {
      access_token: AUTH_CONFIG.SERVER.TOKEN.ID_PREFIX + tokenId,
      token_type: 'Bearer',
      expires_in: Math.floor(ttlMs / 1000),
      scope: requestedScopes.join(' '),
      refresh_token: rotation.refreshToken,
    };
  }

  /**
   * Verifies access token and returns auth info with granted scopes
   */
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    logger.debug('sdkOAuthServerProvider.verifying.access.token.ee1c29d4');

    if (!this.configManager.get('features').auth) {
      // Auth disabled, return minimal auth info with all available tags as scopes
      const configManager = McpConfigManager.getInstance();
      const availableTags = configManager.getAvailableTags();
      return {
        token,
        clientId: 'anonymous',
        scopes: tagsToScopes(availableTags),
      };
    }

    await readCredentialAsync(() => this.oauthStorage.ready());
    // Strip prefix if present
    const tokenId = token.startsWith(AUTH_CONFIG.SERVER.TOKEN.ID_PREFIX)
      ? token.slice(AUTH_CONFIG.SERVER.TOKEN.ID_PREFIX.length)
      : token;

    // Get session data
    const sessionId = AUTH_CONFIG.SERVER.SESSION.ID_PREFIX + tokenId;
    const sessionData = readCredential(() => this.oauthStorage.sessionRepository.get(sessionId));

    if (!sessionData) {
      throw new InvalidTokenError('Invalid or expired access token');
    }

    const refreshFamilyId = sessionData.refreshFamilyId;
    if (refreshFamilyId) {
      const family = readCredential(() => this.oauthStorage.refreshTokenFamilyRepository.findById(refreshFamilyId));
      if (!family || family.status !== 'active' || !family.accessTokenIds.includes(tokenId)) {
        throw new InvalidTokenError('Invalid or expired access token');
      }
    }

    return {
      token,
      clientId: sessionData.clientId,
      scopes: sessionData.scopes,
      expiresAt: sessionData.expires,
      resource: sessionData.resource ? new URL(sessionData.resource) : undefined,
    };
  }

  /**
   * Revokes a token
   */
  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    logger.debug('sdkOAuthServerProvider.revoking.oauth.token.f78e2487', { clientId: client.client_id });

    await readCredentialAsync(() => this.oauthStorage.ready());
    const token = request.token;

    const refreshFamily = readCredential(() => this.oauthStorage.refreshTokenFamilyRepository.findByToken(token));
    if (refreshFamily) {
      const revokedFamily = await this.oauthStorage.refreshTokenFamilyRepository.revokeForClient(
        refreshFamily,
        client.client_id,
      );
      if (revokedFamily) {
        this.revokeFamilyAccessTokens(revokedFamily.accessTokenIds);
      }
      return;
    }

    await readCredentialAsync(() => this.oauthStorage.ready());
    // Strip prefix if present
    const tokenId = token.startsWith(AUTH_CONFIG.SERVER.TOKEN.ID_PREFIX)
      ? token.slice(AUTH_CONFIG.SERVER.TOKEN.ID_PREFIX.length)
      : token;

    const sessionId = AUTH_CONFIG.SERVER.SESSION.ID_PREFIX + tokenId;
    const session = readCredential(() => this.oauthStorage.sessionRepository.get(sessionId));
    const success = session?.clientId === client.client_id && this.oauthStorage.sessionRepository.delete(sessionId);

    if (success) {
      logger.info('sdkOAuthServerProvider.revoked.access.token.for.client.2a08dfe9');
    }
  }

  private revokeFamilyAccessTokens(accessTokenIds: string[]): void {
    const failures: unknown[] = [];
    for (const accessTokenId of accessTokenIds) {
      try {
        this.oauthStorage.sessionRepository.delete(AUTH_CONFIG.SERVER.SESSION.ID_PREFIX + accessTokenId);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Failed to revoke access sessions for refresh token family');
    }
  }

  /**
   * Graceful shutdown
   */
  shutdown(): void {
    this.oauthStorage.shutdown();
  }
}

function createConsentPageCsp(client: OAuthClientInformationFull, requestedRedirectUri: string): string {
  const callbackTarget = getValidatedCallbackFormActionTarget(client.redirect_uris, requestedRedirectUri);
  const formAction = callbackTarget ? `form-action 'self' ${callbackTarget};` : "form-action 'self';";
  return `default-src 'none'; ${formAction} ${OAUTH_CONSENT_PAGE_CSP_SUFFIX}`;
}

function getValidatedCallbackFormActionTarget(
  registeredRedirectUris: string[],
  requestedRedirectUri: string,
): string | null {
  let requested: URL;
  try {
    requested = new URL(requestedRedirectUri);
  } catch {
    return null;
  }

  if (LOOPBACK_HOSTS.has(requested.hostname)) {
    const matchesRegisteredLoopback = registeredRedirectUris.some((registeredRedirectUri) => {
      try {
        const registered = new URL(registeredRedirectUri);
        return (
          LOOPBACK_HOSTS.has(registered.hostname) &&
          requested.protocol === registered.protocol &&
          requested.hostname === registered.hostname &&
          requested.pathname === registered.pathname &&
          requested.search === registered.search
        );
      } catch {
        return false;
      }
    });

    return matchesRegisteredLoopback ? requested.origin : null;
  }

  // Non-loopback clients such as Antigravity (https://antigravity.google/oauth-callback)
  // require their exact registered HTTPS callback path in form-action so browsers allow
  // following the post-consent 302 redirect without opening the entire origin or HTTP.
  // Exclude wildcard hosts and root/trailing-slash paths because CSP treats `*` hosts
  // as subdomain wildcards and treats paths ending in `/` as prefix matches.
  if (
    requested.protocol !== 'https:' ||
    !requested.hostname ||
    requested.hostname.includes('*') ||
    requested.pathname === '/' ||
    requested.pathname.endsWith('/') ||
    /%2f$/iu.test(requested.pathname)
  ) {
    return null;
  }

  const matchesExactRegisteredHttps = registeredRedirectUris.some((registeredRedirectUri) => {
    try {
      const registered = new URL(registeredRedirectUri);
      return (
        registered.protocol === 'https:' &&
        !LOOPBACK_HOSTS.has(registered.hostname) &&
        requested.href === registered.href
      );
    } catch {
      return false;
    }
  });

  if (!matchesExactRegisteredHttps) {
    return null;
  }

  const candidate = `${requested.origin}${requested.pathname}`;
  return /[\s;,'"]/u.test(candidate) ? null : candidate;
}
