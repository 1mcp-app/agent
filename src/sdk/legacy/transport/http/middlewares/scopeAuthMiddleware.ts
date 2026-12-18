import { SDKOAuthServerProvider } from '@src/auth/sdkOAuthServerProvider.js';
import type { FilterSelection } from '@src/core/filtering/filterSelection.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { TagExpression } from '@src/domains/preset/parsers/tagQueryParser.js';
import { TagQuery } from '@src/domains/preset/types/presetTypes.js';
import logger from '@src/logger/logger.js';
import { requireBearerAuth } from '@src/sdk/legacy/server/auth/middleware/bearerAuth.js';
import {
  registerRequestAuthRevalidator,
  revalidateLegacyRequestAuthInfo,
} from '@src/sdk/legacy/server/auth/requestAuthRevalidation.js';
import type { AuthInfo as SDKAuthInfo } from '@src/sdk/legacy/server/auth/types.js';
import { bindAuthenticatedSessionRequest } from '@src/transport/http/streamableSessionAuthorization.js';
import { auditScopeOperation, hasRequiredScopes, scopesToTags } from '@src/utils/validation/scopeValidation.js';

import { NextFunction, Request, Response } from 'express';

// Type augmentation to add auth property to Request and extend Response locals
declare global {
  namespace Express {
    interface Request {
      auth?: SDKAuthInfo;
    }

    interface Response {
      locals: ResponseLocals;
    }
  }
}

/**
 * Type-safe response locals interface for scope auth middleware
 * Extends the default Express locals interface
 */
export interface ResponseLocals extends Record<string, unknown> {
  /** Tags extracted from the request (may be undefined) */
  tags?: string[];
  /** Tags that have been validated against scopes */
  validatedTags?: string[];
  /** Tag expression for advanced filtering */
  tagExpression?: TagExpression;
  /** Tag filter mode */
  tagFilterMode?: 'simple-or' | 'advanced' | 'preset' | 'none';
  /** Tag query object */
  tagQuery?: TagQuery;
  /** Preset name if used */
  presetName?: string;
  /** Canonical filter selection facts from tagsExtractor */
  filterSelection?: FilterSelection;
  /** Authentication context */
  auth?: AuthInfo;
}

/**
 * Authentication information structure
 */
export interface AuthInfo {
  token: string;
  clientId: string;
  grantedScopes: string[];
  grantedTags: string[];
}

export { revalidateLegacyRequestAuthInfo };

const requestTagGrants = new WeakMap<Response, readonly string[]>();

export function getRequestTagGrant(res: Response): readonly string[] | undefined {
  return requestTagGrants.get(res);
}

function normalizedGrant(clientId: string, scopes: string[]): string {
  return JSON.stringify([clientId, [...new Set(scopes)].sort(), [...new Set(scopesToTags(scopes))].sort()]);
}

/** Re-read the admitted grant using its original provider immediately before a continuation claim. */
export function revalidateAuthInfo(auth: AuthInfo | undefined): Promise<boolean> {
  return revalidateLegacyRequestAuthInfo(auth);
}

export interface ScopeAuthMiddlewareOptions {
  /**
   * Optional endpoint path (for example `/mcp`) for RFC 9728 path-specific
   * Protected Resource Metadata discovery and resource-audience validation.
   */
  resourcePath?: string;
}

function resolveResourceUrl(baseUrl: URL, resourcePath?: string): URL {
  if (!resourcePath || resourcePath === '/') {
    return new URL(baseUrl.href);
  }
  const normalizedBase = baseUrl.pathname.replace(/\/+$/, '');
  const normalizedPath = resourcePath.startsWith('/') ? resourcePath : `/${resourcePath}`;
  const resolved = new URL(baseUrl.href);
  resolved.pathname = `${normalizedBase}${normalizedPath}`;
  return resolved;
}

function buildResourceMetadataUrl(resourceUrl: URL): string {
  const rsPath = resourceUrl.pathname && resourceUrl.pathname !== '/' ? resourceUrl.pathname : '';
  return new URL(`/.well-known/oauth-protected-resource${rsPath}`, resourceUrl).href;
}

/**
 * Creates a scope validation middleware that uses the SDK's bearer auth middleware
 *
 * This middleware:
 * 1. Uses SDK's requireBearerAuth to verify tokens (when auth enabled)
 * 2. Validates that requested tags are covered by granted scopes
 * 3. Provides authentication context to downstream handlers
 *
 * When scope validation is disabled, all tags are allowed but authentication still applies.
 * When scope validation is enabled:
 * - If auth is also enabled, validates tokens and scopes
 * - If auth is disabled, allows all tags (useful for development/testing)
 */
export function createScopeAuthMiddleware(
  oauthProvider?: SDKOAuthServerProvider,
  options?: ScopeAuthMiddlewareOptions,
) {
  const serverConfig = AgentConfigManager.getInstance();

  const scopeValidation = serverConfig.get('features').scopeValidation;

  // If auth is disabled, allow all tags
  if (!serverConfig.get('features').auth) {
    return (_req: Request, res: Response, next: NextFunction): void => {
      res.locals.validatedTags = getRequestedTagsForScope(res);
      next();
    };
  }

  const provider = oauthProvider || new SDKOAuthServerProvider();

  // Match the canonical resource advertised by mcpAuthRouter, never a request Host header.
  const rootResourceUrl = new URL(AgentConfigManager.getInstance().getUrl());
  const canonicalResourceUrl = resolveResourceUrl(rootResourceUrl, options?.resourcePath);
  const allowedResources = new Set([canonicalResourceUrl.href, rootResourceUrl.href]);
  const resourceMetadataUrl = buildResourceMetadataUrl(canonicalResourceUrl);

  // Create the SDK's bearer auth middleware
  const bearerAuthMiddleware = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl,
  });

  // Return a combined middleware that does both auth and scope validation
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      // First run the SDK's bearer auth middleware
      await new Promise<void>((resolve, reject) => {
        bearerAuthMiddleware(req, res, (err?: unknown) => {
          if (err) reject(err);
          else resolve();
        });
      });

      // If we get here, auth succeeded and req.auth is populated
      const authInfo = req.auth;
      if (!authInfo) {
        throw new Error('Authentication succeeded but req.auth is undefined');
      }

      // The retained v1 middleware verifies the opaque token but has no audience option.
      const admittedResource = authInfo.resource?.href;
      if (!admittedResource || !allowedResources.has(admittedResource)) {
        res.set('WWW-Authenticate', `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}"`);
        res.status(401).json({ error: 'invalid_token', error_description: 'Token was not issued for this resource' });
        return;
      }

      // Type-safe access to authInfo properties
      const grantedScopes = authInfo.scopes ? [...authInfo.scopes] : [];
      const grantedTags = scopesToTags(grantedScopes);

      const requestedTags = getRequestedTagsForScope(res);

      const localsTagExpression = res.locals.tagExpression as unknown;
      const tagExpression: TagExpression | undefined =
        localsTagExpression && typeof localsTagExpression === 'object' && 'type' in localsTagExpression
          ? (localsTagExpression as TagExpression)
          : undefined;

      const localsTagFilterMode = res.locals.tagFilterMode as unknown;
      const tagFilterMode: 'simple-or' | 'advanced' | 'preset' | 'none' =
        localsTagFilterMode === 'simple-or' ||
        localsTagFilterMode === 'advanced' ||
        localsTagFilterMode === 'preset' ||
        localsTagFilterMode === 'none'
          ? localsTagFilterMode
          : 'none';

      const expressionTags =
        tagFilterMode === 'advanced' && tagExpression ? extractTagsFromExpression(tagExpression) : [];
      const allRequestedTags = Array.from(new Set([...requestedTags, ...expressionTags]));

      // Validate that all requested tags are covered by granted scopes
      if (scopeValidation && allRequestedTags.length > 0 && !hasRequiredScopes(grantedScopes, allRequestedTags)) {
        auditScopeOperation('insufficient_scopes', {
          clientId: authInfo.clientId as string,
          requestedScopes: allRequestedTags.map((tag: string) => `tag:${tag}`),
          grantedScopes,
          success: false,
          error: 'Insufficient scopes for requested tags',
        });

        res.status(403).json({
          error: 'insufficient_scope',
          error_description: `Insufficient scopes. Required: ${allRequestedTags.join(', ')}, Granted: ${grantedTags.join(', ')}`,
        });
        return;
      }

      // Provide authentication context to downstream handlers via res.locals
      const authHeader = req.headers.authorization;
      const token = typeof authHeader === 'string' && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';

      const authContext: AuthInfo = {
        token,
        clientId: (authInfo.clientId as string) || '',
        grantedScopes,
        grantedTags,
      };
      const admittedGrant = normalizedGrant(authContext.clientId, grantedScopes);
      const admittedExpires = authInfo.expiresAt;
      const revalidate = async () => {
        const current = await provider.verifyAccessToken(token);
        if (current.resource?.href !== admittedResource) return false;
        // The native provider exposes the session repository's millisecond expiry.
        return (
          typeof current.expiresAt === 'number' &&
          Number.isFinite(current.expiresAt) &&
          current.expiresAt > Date.now() &&
          current.expiresAt === admittedExpires &&
          typeof current.clientId === 'string' &&
          Array.isArray(current.scopes) &&
          current.scopes.every((scope) => typeof scope === 'string') &&
          normalizedGrant(current.clientId, current.scopes) === admittedGrant
        );
      };
      registerRequestAuthRevalidator(authContext, revalidate);
      registerRequestAuthRevalidator(authInfo, revalidate);
      res.locals.auth = authContext;
      if (scopeValidation) requestTagGrants.set(res, grantedTags);
      bindAuthenticatedSessionRequest(req, {
        clientId: authContext.clientId,
        resource: admittedResource,
        scopes: grantedScopes,
      });

      // Provide validated tags to downstream handlers
      // If no specific tags requested, use all granted tags
      if (!scopeValidation) {
        res.locals.validatedTags = getRequestedTagsForScope(res);
      } else if (allRequestedTags.length > 0) {
        res.locals.validatedTags = allRequestedTags;
      } else {
        res.locals.validatedTags = grantedTags;
      }

      auditScopeOperation('scope_validation_success', {
        clientId: authInfo.clientId as string,
        requestedScopes: allRequestedTags.map((tag: string) => `tag:${tag}`),
        grantedScopes,
        success: true,
      });

      next();
    } catch (error) {
      logger.error('scopeAuthMiddleware.scope.auth.middleware.error.8db4aa86', { error: error });
      res.status(500).json({
        error: 'server_error',
        error_description: 'Internal server error',
      });
    }
  };
}

function getRequestedTagsForScope(res: Response): string[] {
  const filterSelection = res.locals?.filterSelection as unknown;
  if (filterSelection && typeof filterSelection === 'object' && 'requestedTags' in filterSelection) {
    const requestedTags = (filterSelection as Pick<FilterSelection, 'requestedTags'>).requestedTags;
    if (Array.isArray(requestedTags)) {
      return requestedTags.filter((tag): tag is string => typeof tag === 'string');
    }
  }

  const localsTags = res.locals.tags as unknown;
  return Array.isArray(localsTags)
    ? (localsTags as unknown[]).filter((tag): tag is string => typeof tag === 'string')
    : [];
}

/**
 * Extract all tag names from a tag expression (for scope validation)
 */
function extractTagsFromExpression(expression: TagExpression): string[] {
  const tags: string[] = [];

  function traverse(expr: TagExpression) {
    switch (expr.type) {
      case 'tag':
        if (expr.value && !tags.includes(expr.value)) {
          tags.push(expr.value);
        }
        break;
      case 'and':
      case 'or':
      case 'not':
      case 'group':
        if (expr.children) {
          expr.children.forEach(traverse);
        }
        break;
    }
  }

  traverse(expression);
  return tags;
}

/**
 * Utility function to get validated tags from response locals
 *
 * This should be used by downstream handlers instead of directly accessing res.locals.tags
 * to ensure they get scope-validated tags.
 */
export function getValidatedTags(res: Response): string[] {
  if (!res?.locals?.validatedTags) {
    return [];
  }

  // Ensure it's an array
  const validatedTags: unknown = res.locals.validatedTags as unknown;
  if (!Array.isArray(validatedTags)) {
    return [];
  }

  // Ensure all elements are strings
  return validatedTags.filter((tag): tag is string => typeof tag === 'string');
}

/**
 * Utility function to get tag expression from response locals
 */
export function getTagExpression(res: Response): TagExpression | undefined {
  const tagExpression = res.locals?.tagExpression as unknown;
  if (!tagExpression || typeof tagExpression !== 'object') {
    return undefined;
  }
  // Type guard to ensure it's a valid TagExpression
  return 'type' in tagExpression ? (tagExpression as TagExpression) : undefined;
}

/**
 * Utility function to get tag filter mode from response locals
 */
export function getTagFilterMode(res: Response): 'simple-or' | 'advanced' | 'preset' | 'none' {
  const tagFilterMode = res.locals?.tagFilterMode as unknown;
  if (
    tagFilterMode === 'simple-or' ||
    tagFilterMode === 'advanced' ||
    tagFilterMode === 'preset' ||
    tagFilterMode === 'none'
  ) {
    return tagFilterMode;
  }
  return 'none';
}

/**
 * Utility function to get tag query from response locals
 */
export function getTagQuery(res: Response): TagQuery | undefined {
  const tagQuery = res.locals?.tagQuery as unknown;
  if (!tagQuery || typeof tagQuery !== 'object') {
    return undefined;
  }
  // Type guard to ensure it's a valid TagQuery
  return tagQuery as TagQuery;
}

/**
 * Utility function to get preset name from response locals
 */
export function getPresetName(res: Response): string | undefined {
  const presetName = res.locals?.presetName as unknown;
  return typeof presetName === 'string' ? presetName : undefined;
}

/**
 * Utility function to get authentication information from response locals
 */
export function getAuthInfo(res: Response): AuthInfo | undefined {
  const auth = res.locals?.auth as unknown;
  if (!auth || typeof auth !== 'object') {
    return undefined;
  }

  // Type guard to ensure it's a valid AuthInfo object
  const authObj = auth as Record<string, unknown>;
  if (
    typeof authObj.token === 'string' &&
    typeof authObj.clientId === 'string' &&
    Array.isArray(authObj.grantedScopes) &&
    authObj.grantedScopes.every((scope: unknown) => typeof scope === 'string') &&
    Array.isArray(authObj.grantedTags) &&
    authObj.grantedTags.every((tag: unknown) => typeof tag === 'string')
  ) {
    return auth as AuthInfo;
  }

  return undefined;
}

// Default export for backward compatibility (creates a new provider instance)
export default createScopeAuthMiddleware();
