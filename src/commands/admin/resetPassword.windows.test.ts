import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import ConfigContext from '@src/config/configContext.js';
import { RuntimeIdentityService } from '@src/core/runtime/runtimeIdentityService.js';
import { AdminIdentityService } from '@src/domains/admin/adminIdentityService.js';

import { expect, it, vi } from 'vitest';

import { adminResetPasswordCommand } from './resetPassword.js';

/** Real Windows ACL coverage; no permission probes are mocked in this file. */
it.skipIf(process.platform !== 'win32').each([false, true])(
  'preserves Windows state owner and service-readable DACL through recovery (explicit ACL: %s)',
  async (explicitAcl) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), '1mcp-recovery-acl-'));
    const scope = path.join(root, "state ' ; $recovery");
    fs.mkdirSync(scope);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const runtimeScopeId = new RuntimeIdentityService({ storageDir: scope }).getRuntimeScopeId();
      const service = new AdminIdentityService({ runtimeScopeId, storageDir: scope });
      await service.bootstrapFirstAdmin({ username: 'operator', password: 'original Windows password' });
      const session = await service.login({ username: 'operator', password: 'original Windows password' });
      const adminDir = path.join(scope, 'admin');
      const state = path.join(
        adminDir,
        fs.readdirSync(adminDir).find((entry) => entry.startsWith('admin-state-'))!,
      );
      const parentDescriptor = descriptor(adminDir);
      // A protected per-file ACL with an additional service SID differs from parent inheritance.
      const originalDescriptor = descriptor(state, explicitAcl);
      await adminResetPasswordCommand(
        { 'config-dir': scope, username: 'operator' },
        {
          isInteractive: () => true,
          promptPasswords: async () => ({
            password: 'replacement Windows password',
            confirmation: 'replacement Windows password',
          }),
        },
      );
      expect(descriptor(state)).toBe(originalDescriptor);
      expect(descriptor(adminDir)).toBe(parentDescriptor);
      expect(service.validateSession(session.sessionToken)).toBeNull();
      await expect(
        service.login({ username: 'operator', password: 'original Windows password' }),
      ).rejects.toMatchObject({ code: 'invalid_credentials' });
      expect((await service.login({ username: 'operator', password: 'replacement Windows password' })).account.id).toBe(
        session.account.id,
      );
    } finally {
      stdout.mockRestore();
      ConfigContext.getInstance().reset();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  90_000,
);

function descriptor(file: string, initialize = false): string {
  const encodedPath = Buffer.from(file, 'utf8').toString('base64');
  const script = `
$ErrorActionPreference = 'Stop'
$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}'))
$sections = [Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access
$item = Get-Item -LiteralPath $p
if (${initialize ? '$true' : '$false'}) {
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl = [Security.AccessControl.FileSecurity]::new()
  $acl.SetOwner($sid)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-18'), 'Read', 'Allow'))
  $item.SetAccessControl($acl)
}
$item.GetAccessControl($sections).GetSecurityDescriptorSddlForm($sections)
`;
  const executable = path.win32.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  return execFileSync(
    executable,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim();
}
