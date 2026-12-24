import {
  getOAuthAuthorizationFlow,
  OAuthAuthorizationFlow,
  OAuthAuthorizationFlowProvider,
} from '@src/auth/oauthAuthorizationFlow.js';
import { SDKOAuthServerProvider } from '@src/auth/sdkOAuthServerProvider.js';
import { RATE_LIMIT_CONFIG } from '@src/constants.js';
import { ClientManager } from '@src/core/client/clientManager.js';
import { LoadingState } from '@src/core/loading/loadingStateTracker.js';
import { McpLoadingManager } from '@src/core/loading/mcpLoadingManager.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { ServerManager } from '@src/core/server/serverManager.js';
import logger from '@src/logger/logger.js';
import { sensitiveOperationLimiter } from '@src/transport/http/middlewares/securityMiddleware.js';

import { Request, RequestHandler, Response, Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';

const consentBodySchema = z.object({
  auth_request_id: z.string().min(1).optional(),
  action: z.string().min(1).optional(),
  scopes: z.union([z.string(), z.array(z.string())]).optional(),
});

const callbackQuerySchema = z.object({
  code: z.string().optional(),
  error: z.string().optional(),
  iss: z.string().optional(),
  state: z.string().max(1024).optional(),
});

/**
 * Creates OAuth routes with the provided OAuth provider
 */
export function createOAuthRoutes(
  oauthProvider: SDKOAuthServerProvider,
  loadingManager?: McpLoadingManager,
  oauthFlow: OAuthAuthorizationFlow = createBackendOAuthAuthorizationFlow(oauthProvider, loadingManager),
  consentGuard: RequestHandler = (_req, res) => {
    res.status(403).json({ error: 'admin_session_required' });
  },
): Router {
  const router: Router = Router();

  // Rate limiter for OAuth endpoints
  const createOAuthLimiter = () => {
    const serverConfig = AgentConfigManager.getInstance();
    return rateLimit({
      windowMs: serverConfig.get('rateLimit').windowMs,
      max: serverConfig.get('rateLimit').max,
      standardHeaders: true,
      legacyHeaders: false,
      message: RATE_LIMIT_CONFIG.OAUTH.MESSAGE,
    });
  };

  router.use(createOAuthLimiter());

  // A legacy link can navigate to Admin, but only an explicit Admin action may start an attempt.
  router.get(['/', '/authorize/:serverName'], (_req, res) => {
    res.redirect('/admin/oauth');
  });

  /**
   * Handle OAuth callback and trigger reconnection
   */
  // Commit a document on the initiating site before navigating to the Strict-cookie Admin session.
  router.get('/return', (req: Request, res: Response) => {
    const errors = ['access_denied', 'provider_error', 'missing_code', 'callback_failed', 'runtime_unavailable'];
    const error =
      typeof req.query.error === 'string' && errors.includes(req.query.error) ? req.query.error : 'callback_failed';
    const path = req.query.success === '1' ? '/admin/oauth?success=1' : `/admin/oauth?error=${error}`;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    res
      .type('html')
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${path}"><title>Returning to Admin Console</title></head><body><a href="${path}">Continue to Admin Console</a></body></html>`,
      );
  });

  router.get('/callback/:serverName', async (req: Request, res: Response) => {
    const { serverName } = req.params;
    try {
      const callback = callbackQuerySchema.parse(req.query);
      const result = await oauthFlow.completeBackendOAuthCallback({
        serverName,
        ...callback,
      });
      if (result.status !== 'completed') {
        logger.error('oauthRoutes.oauth.callback.failed.for.e5feb0e3');
        const errorCode =
          result.status === 'provider_error' && result.errorDescription === 'access_denied'
            ? 'access_denied'
            : result.status;
        const path = `/admin/oauth?error=${errorCode}`;
        return res.redirect(
          result.adminReturnOrigin ? `${result.adminReturnOrigin}/oauth/return?error=${errorCode}` : path,
        );
      }

      // Redirect back to dashboard with success
      res.redirect(
        result.adminReturnOrigin ? `${result.adminReturnOrigin}/oauth/return?success=1` : '/admin/oauth?success=1',
      );
    } catch {
      logger.error('oauthRoutes.error.handling.oauth.callback.for.41be0569');
      res.redirect('/admin/oauth?error=callback_failed');
    }
  });

  router.post('/restart/:serverName', (_req, res) => {
    res.status(410).json({ error: 'OAuth restart has moved to the Admin Console at /admin/oauth' });
  });

  /**
   * Handle consent form submission for OAuth authorization
   */
  const consentHandler: RequestHandler = async (req: Request, res: Response) => {
    try {
      const body = consentBodySchema.parse(req.body);
      const result = await oauthFlow.submitConsent({
        authRequestId: body.auth_request_id,
        action: body.action,
        scopes: body.scopes,
      });

      if (result.status === 'approved_redirect' || result.status === 'denied_redirect') {
        res.redirect(result.redirectUrl);
        return;
      }

      res.status(400).json({
        error: result.status,
        error_description: result.errorDescription,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({
          error: 'invalid_request',
          error_description: 'Invalid consent form submission',
        });
        return;
      }

      logger.error('oauthRoutes.error.handling.consent.form.3b43829f', { error: error });
      const errorResponse: Record<string, string> = {
        error: 'server_error',
        error_description: 'Internal server error',
      };
      res.status(500).json(errorResponse);
    }
  };

  router.post('/consent', sensitiveOperationLimiter, consentGuard, consentHandler);

  return router;
}

export function createBackendOAuthDashboardProvider(
  oauthProvider: SDKOAuthServerProvider & OAuthAuthorizationFlowProvider,
  loadingManager?: McpLoadingManager,
  oauthFlow: OAuthAuthorizationFlow = createBackendOAuthAuthorizationFlow(oauthProvider, loadingManager),
): () => ReturnType<OAuthAuthorizationFlow['getBackendOAuthDashboard']> {
  return () => oauthFlow.getBackendOAuthDashboard();
}

export function createBackendOAuthAuthorizationFlow(
  oauthProvider: SDKOAuthServerProvider & OAuthAuthorizationFlowProvider,
  loadingManager?: McpLoadingManager,
): OAuthAuthorizationFlow {
  return getOAuthFlow(oauthProvider, loadingManager);
}

function getOAuthFlow(
  oauthProvider: SDKOAuthServerProvider & OAuthAuthorizationFlowProvider,
  loadingManager?: McpLoadingManager,
): OAuthAuthorizationFlow {
  const agentConfig = AgentConfigManager.getInstance();
  return getOAuthAuthorizationFlow(oauthProvider, {
    serverRuntime: {
      getClient: (serverName) => ServerManager.current.getClient(serverName),
      getClients: () => ServerManager.current.getClients(),
    },
    clientRuntime: {
      bindOAuthReturn: (serverName, state, origin) =>
        ClientManager.getOrCreateInstance().bindOAuthReturn(serverName, state, origin),
      getOAuthReturn: (serverName, state) => ClientManager.getOrCreateInstance().getOAuthReturn(serverName, state),
      initiateOAuth: (serverName, options) => ClientManager.getOrCreateInstance().initiateOAuth(serverName, options),
      completeOAuthAndReconnect: (serverName, authorizationCode) =>
        ClientManager.getOrCreateInstance().completeOAuthAndReconnect(serverName, authorizationCode),
    },
    loadingRuntime: loadingManager
      ? {
          markReady: (serverName) => {
            try {
              loadingManager.getStateTracker().updateServerState(serverName, LoadingState.Ready);
              logger.debug('oauthRoutes.updated.loadingstatetracker.is.now.ready.after.oauth.completion.83008138');
            } catch (stateError) {
              logger.warn('oauthRoutes.could.not.update.loadingstatetracker.for.2da895a0', { error: stateError });
            }
          },
        }
      : undefined,
    createTokenId: () => '',
    getAuthConfig: () => ({
      enabled: agentConfig.get('features').auth,
      oauthTokenTtlMs: agentConfig.get('auth').oauthTokenTtlMs,
    }),
    getAvailableTags: () => [],
    getResourceUrl: () => agentConfig.getUrl(),
  });
}

// Export the factory function as default
export default createOAuthRoutes;
