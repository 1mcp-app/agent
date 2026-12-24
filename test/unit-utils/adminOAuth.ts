import type { OAuthAuthorizationFlow } from '@src/auth/oauthAuthorizationFlow.js';
import { AdminIdentityService } from '@src/domains/admin/adminIdentityService.js';
import { AdminOAuthService } from '@src/domains/admin/adminOAuthService.js';
import { AdminOperationService } from '@src/domains/admin/adminOperationService.js';
import { createAdminRoutes } from '@src/transport/http/routes/adminRoutes.js';

export async function createOAuthAdmin(
  oauthFlow: OAuthAuthorizationFlow,
  options: { runtimeScopeId: string; storageDir: string; externalUrl: string; now?: () => Date },
) {
  const { runtimeScopeId, storageDir, externalUrl, now } = options;
  const admin = new AdminIdentityService({ runtimeScopeId, storageDir, now, sessionTtlMs: 60_000 });
  const operator = { username: 'operator', password: 'correct horse battery staple' };
  await admin.bootstrapFirstAdmin(operator);
  const routes = createAdminRoutes({
    adminEnabled: true,
    adminService: admin,
    oauthService: new AdminOAuthService({
      operationService: new AdminOperationService({ runtimeScopeId, storageDir }),
      oauthFlow,
    }),
    getRuntimeIdentity: () => ({
      identityProtocolVersion: '1',
      runtimeScopeId,
      externalUrl,
      runtimeVersion: 'test',
    }),
  })!;
  return { routes, admin, session: await admin.login(operator) };
}
