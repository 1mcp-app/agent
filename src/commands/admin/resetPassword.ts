import fs from 'node:fs';

import { resolveServeConfigPaths } from '@src/commands/serve/runtimeScope.js';
import { RuntimeIdentityService } from '@src/core/runtime/runtimeIdentityService.js';
import { readBackgroundSupervisorState } from '@src/core/server/backgroundRuntimeSupervisorState.js';
import { getPidFilePath, isProcessAlive, readPidFile } from '@src/core/server/pidFileManager.js';
import { claimRuntimeScope, getRuntimeScopeOwnershipPath } from '@src/core/server/runtimeScopeOwnership.js';
import { AdminIdentityError, AdminIdentityService } from '@src/domains/admin/adminIdentityService.js';
import { AdminRecoveryPermissionsError } from '@src/domains/admin/adminRecoveryFileSystem.js';
import { tryAcquireRuntimeScopeAdminLock } from '@src/domains/admin/runtimeScopeAdminLock.js';
import type { GlobalOptions } from '@src/globalOptions.js';

import prompts from 'prompts';

import { AdminCommandError, writeAdminSuccess } from './admin.js';

export interface AdminResetPasswordOptions extends GlobalOptions {
  username?: string;
  context?: string;
  url?: string;
  password?: string;
  json?: boolean;
  _?: readonly (string | number)[];
  '--'?: readonly (string | number)[];
}

export interface AdminResetPasswordDependencies {
  isInteractive?: () => boolean;
  promptPasswords?: () => Promise<{ password?: string; confirmation?: string }>;
}

export async function adminResetPasswordCommand(
  options: AdminResetPasswordOptions,
  dependencies: AdminResetPasswordDependencies = {},
): Promise<void> {
  if ((options._?.length ?? 0) > 2 || (options['--']?.length ?? 0) > 0) {
    throw new AdminCommandError(
      'validation_admin_recovery_arguments',
      'Unexpected password recovery arguments. Use 1mcp admin reset-password --help.',
    );
  }
  if (options.url !== undefined || options.context !== undefined) {
    throw new AdminCommandError(
      'credential_local_required',
      'Password recovery requires a local --config-dir or --config; --url and --context are unsupported',
    );
  }
  if (options.password !== undefined) {
    throw new AdminCommandError(
      'credential_password_argument_unsupported',
      'Enter the new password only at the hidden terminal prompts; --password is unsupported',
    );
  }
  if (options.config && options['config-dir']) {
    throw new AdminCommandError(
      'validation_admin_recovery_scope_ambiguous',
      'Password recovery requires exactly one scope selector. Clear inherited ONE_MCP_CONFIG or ONE_MCP_CONFIG_DIR, then use only --config or --config-dir.',
    );
  }
  const username = options.username?.trim();
  if (!username) {
    throw new AdminCommandError('validation_missing_input', 'Missing existing Admin username; use --username <name>');
  }
  if (!(dependencies.isInteractive ?? (() => Boolean(process.stdin.isTTY && process.stderr.isTTY)))()) {
    throw new AdminCommandError(
      'credential_interactive_required',
      'Password recovery requires an interactive terminal; piped input is unsupported',
    );
  }
  const { runtimeScope } = resolveServeConfigPaths(options);
  const runtimeScopeId = new RuntimeIdentityService({ storageDir: runtimeScope }).getExistingRuntimeScopeId();
  const service = new AdminIdentityService({ runtimeScopeId, storageDir: runtimeScope });
  await service.verifyRecoveryStateAccess();
  // Refuse existing metadata before acquiring a normal, crash-reclaimable claim.
  // Atomic directory publication also protects Windows/macOS without flock.
  let ownership: ReturnType<typeof claimRuntimeScope>;
  try {
    try {
      fs.lstatSync(getRuntimeScopeOwnershipPath(runtimeScope));
      throw stoppedRuntimeError();
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
    }
    ownership = claimRuntimeScope(runtimeScope, { kind: 'offline-admin-recovery' });
  } catch {
    throw stoppedRuntimeError();
  }
  try {
    assertRuntimeStopped(runtimeScope);
    const writer = tryAcquireRuntimeScopeAdminLock({ runtimeScopeId, storageDir: runtimeScope });
    if (!writer.available) throw stoppedRuntimeError();
    try {
      const { password, confirmation } = await (dependencies.promptPasswords ?? promptPasswords)();
      if (password === undefined || confirmation === undefined) {
        throw new AdminCommandError(
          'credential_prompt_cancelled',
          'Password recovery cancelled; credentials were not changed',
        );
      }
      if (password !== confirmation) {
        throw new AdminCommandError(
          'credential_password_mismatch',
          'Passwords do not match; credentials were not changed',
        );
      }
      try {
        await service.resetPasswordForRecovery(username, password);
      } catch (error) {
        if (error instanceof AdminIdentityError || error instanceof AdminRecoveryPermissionsError) throw error;
        // Never include state parsing errors: they can contain persisted secrets.
        throw new AdminCommandError(
          'admin_state_unreadable',
          'Admin state could not be read or updated; check the selected configuration directory, permissions and backup',
        );
      }
    } finally {
      writer.release();
    }
  } finally {
    ownership.release();
  }
  writeAdminSuccess(options, {
    operation: 'admin.reset-password',
    target: { runtimeScopeId, runtimeScope },
    result: { passwordChanged: true, sessionsRevoked: true },
    human: 'Admin password reset. Prior Admin Sessions were revoked. Restart the runtime and log in again.\n',
  });
}

function assertRuntimeStopped(runtimeScope: string): void {
  try {
    const pid = readPidFile(runtimeScope);
    // A malformed-but-present legacy PID file is ambiguous, not absence.
    if (!pid && fs.existsSync(getPidFilePath(runtimeScope))) throw stoppedRuntimeError();
    if (pid && isProcessAlive(pid.pid)) throw stoppedRuntimeError();
    const supervisor = readBackgroundSupervisorState(runtimeScope);
    if (!supervisor) return;
    if (isProcessAlive(supervisor.supervisorPid)) throw stoppedRuntimeError();
    if (supervisor.runtimePid && isProcessAlive(supervisor.runtimePid)) throw stoppedRuntimeError();
  } catch {
    throw stoppedRuntimeError();
  }
}

function stoppedRuntimeError(): AdminCommandError {
  return new AdminCommandError(
    'admin_recovery_ownership_unavailable',
    'Cannot establish exclusive offline ownership. Stop the runtime, supervisor and automatic restart service for this configuration directory; resolve unreadable or stale lifecycle metadata through the supported runtime recovery procedure, then retry',
  );
}

async function promptPasswords(): Promise<{ password?: string; confirmation?: string }> {
  try {
    return await prompts(
      [
        {
          type: 'invisible',
          name: 'password',
          message: 'New Admin password (at least 12 characters)',
          stdin: process.stdin,
          stdout: process.stderr,
        },
        {
          type: 'invisible',
          name: 'confirmation',
          message: 'Confirm new Admin password',
          stdin: process.stdin,
          stdout: process.stderr,
        },
      ],
      {
        onCancel: () => {
          throw new Error('cancelled');
        },
      },
    );
  } catch {
    throw new AdminCommandError(
      'credential_prompt_cancelled',
      'Password recovery cancelled; credentials were not changed',
    );
  }
}
