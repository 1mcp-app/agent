import type { OAuthAuthorizationFlow } from '@src/auth/oauthAuthorizationFlow.js';
import type { AdminIdentityService } from '@src/domains/admin/adminIdentityService.js';
import { AdminOAuthService } from '@src/domains/admin/adminOAuthService.js';
import { AdminOperationService } from '@src/domains/admin/adminOperationService.js';
import { createAdminRoutes } from '@src/transport/http/routes/adminRoutes.js';

export async function createOAuthAdmin(
  oauthFlow: OAuthAuthorizationFlow,
  admin: AdminIdentityService,
  options: { runtimeScopeId: string; storageDir: string; externalUrl: string },
) {
  const { runtimeScopeId, storageDir, externalUrl } = options;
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
  return { routes, session: await admin.login(operator) };
}
