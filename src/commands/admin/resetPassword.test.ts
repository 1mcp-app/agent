import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as recoveryFileSystem from '@src/domains/admin/adminRecoveryFileSystem.js';
import ConfigContext from '@src/config/configContext.js';
import { RuntimeIdentityService } from '@src/core/runtime/runtimeIdentityService.js';
import { getPidFilePath } from '@src/core/server/pidFileManager.js';
import { claimRuntimeScope } from '@src/core/server/runtimeScopeOwnership.js';
import { AdminIdentityService } from '@src/domains/admin/adminIdentityService.js';
import { tryAcquireRuntimeScopeAdminLock } from '@src/domains/admin/runtimeScopeAdminLock.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { adminResetPasswordCommand } from './resetPassword.js';

const oldPassword = 'old private password';
const newPassword = 'new private password';

describe('offline Admin password recovery', () => {
  let scope: string;
  let runtimeScopeId: string;
  let service: AdminIdentityService;
  let statePath: string;
  let stdout: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    scope = fs.mkdtempSync(path.join(os.tmpdir(), '1mcp-recovery-'));
    runtimeScopeId = new RuntimeIdentityService({ storageDir: scope }).getRuntimeScopeId();
    service = new AdminIdentityService({ runtimeScopeId, storageDir: scope });
    await service.bootstrapFirstAdmin({ username: 'operator', password: oldPassword });
    statePath = path.join(scope, 'admin', fs.readdirSync(path.join(scope, 'admin'))[0]);
    stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(recoveryFileSystem, 'verifyWindowsAdminRecoveryState').mockResolvedValue();
    vi.spyOn(recoveryFileSystem, 'secureWindowsAdminRecoveryReplacement').mockResolvedValue();
    vi.spyOn(recoveryFileSystem, 'verifyWindowsAdminRecoveryReplacement').mockResolvedValue();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    ConfigContext.getInstance().reset();
    fs.rmSync(scope, { recursive: true, force: true });
  });

  function reset(
    overrides = {},
    passwords: { password?: string; confirmation?: string } = { password: newPassword, confirmation: newPassword },
  ) {
    return adminResetPasswordCommand(
      { 'config-dir': scope, username: 'operator', json: true, ...overrides },
      {
        isInteractive: () => true,
        promptPasswords: async () => passwords,
      },
    );
  }

  it('preserves account identity, other accounts and OAuth files and revokes account sessions', async () => {
    const browser = await service.login({ username: 'operator', password: oldPassword });
    const cli = await service.login({ username: 'operator', password: oldPassword });
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const other = { ...state.accounts[0], id: 'other-account', username: 'other' };
    state.accounts.push(other);
    fs.writeFileSync(statePath, JSON.stringify(state));
    const otherSession = await service.login({ username: 'other', password: oldPassword });
    const oauthPath = path.join(scope, 'oauth-secret.json');
    fs.writeFileSync(oauthPath, 'unrelated credentials');
    const otherScope = path.join(scope, 'other-scope');
    const otherService = new AdminIdentityService({ runtimeScopeId: 'other-scope', storageDir: otherScope });
    await otherService.bootstrapFirstAdmin({ username: 'operator', password: oldPassword });
    const otherScopeSession = await otherService.login({ username: 'operator', password: oldPassword });
    const otherStatePath = path.join(otherScope, 'admin', fs.readdirSync(path.join(otherScope, 'admin'))[0]);
    const otherState = fs.readFileSync(otherStatePath, 'utf8');
    await reset();
    expect(fs.readFileSync(otherStatePath, 'utf8')).toBe(otherState);
    expect(otherService.validateSession(otherScopeSession.sessionToken)).not.toBeNull();
    const reopened = new AdminIdentityService({ runtimeScopeId, storageDir: scope });
    expect((await reopened.login({ username: 'operator', password: newPassword })).account).toMatchObject({
      id: browser.account.id,
      role: browser.account.role,
      createdAt: browser.account.createdAt,
      disabled: false,
    });
    await expect(reopened.login({ username: 'operator', password: oldPassword })).rejects.toMatchObject({
      code: 'invalid_credentials',
    });
    expect(reopened.validateSession(browser.sessionToken)).toBeNull();
    expect(reopened.validateSession(cli.sessionToken)).toBeNull();
    expect(reopened.validateSession(otherSession.sessionToken)?.account.id).toBe(other.id);
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).accounts[1]).toEqual(other);
    expect(fs.readFileSync(oauthPath, 'utf8')).toBe('unrelated credentials');
    expect(new RuntimeIdentityService({ storageDir: scope }).getExistingRuntimeScopeId()).toBe(runtimeScopeId);
    const output = stdout.mock.calls.map((call: unknown[]) => String(call[0])).join('');
    expect(JSON.parse(output)).toMatchObject({
      ok: true,
      cliProtocolVersion: '1',
      operation: 'admin.reset-password',
      target: { runtimeScopeId, runtimeScope: scope },
      result: { passwordChanged: true, sessionsRevoked: true },
    });
    expect(output).not.toContain(oldPassword);
    expect(output).not.toContain(newPassword);
  });

  it.each([
    ['mismatch', { password: newPassword, confirmation: 'different private password' }, 'credential_password_mismatch'],
    ['cancel', {}, 'credential_prompt_cancelled'],
    ['weak', { password: 'short', confirmation: 'short' }, 'weak_password'],
  ])('leaves state unchanged on %s', async (_name, passwords, code) => {
    const before = fs.readFileSync(statePath, 'utf8');
    await expect(reset({}, passwords)).rejects.toMatchObject({ code });
    expect(fs.readFileSync(statePath, 'utf8')).toBe(before);
    claimRuntimeScope(scope, { kind: 'foreground-http' }).release();
  });

  it.each([
    [{ url: 'https://example.invalid' }, 'credential_local_required'],
    [{ context: 'local' }, 'credential_local_required'],
    [{ password: newPassword }, 'credential_password_argument_unsupported'],
    [{ username: '' }, 'validation_missing_input'],
    [{ username: 'unknown' }, 'admin_account_not_found'],
    [{ config: '/different-scope/mcp.json' }, 'validation_admin_recovery_scope_ambiguous'],
    [{ _: ['admin', 'reset-password', newPassword] }, 'validation_admin_recovery_arguments'],
    [{ '--': [newPassword] }, 'validation_admin_recovery_arguments'],
  ])('rejects unsupported input without a credential write', async (options, code) => {
    const before = fs.readFileSync(statePath, 'utf8');
    await expect(reset(options)).rejects.toMatchObject({ code });
    expect(fs.readFileSync(statePath, 'utf8')).toBe(before);
  });

  it('requires a terminal before prompting', async () => {
    const promptPasswords = vi.fn();
    await expect(
      adminResetPasswordCommand(
        { 'config-dir': scope, username: 'operator' },
        { isInteractive: () => false, promptPasswords },
      ),
    ).rejects.toMatchObject({ code: 'credential_interactive_required' });
    expect(promptPasswords).not.toHaveBeenCalled();
  });

  it('does not create a missing identity or missing account', async () => {
    fs.rmSync(statePath);
    await expect(reset()).rejects.toMatchObject({ code: 'admin_account_not_found' });
    expect(fs.existsSync(statePath)).toBe(false);
    fs.rmSync(path.join(scope, 'runtime-identity.json'));
    await expect(reset()).rejects.toThrow('identity is missing or unreadable');
    expect(fs.existsSync(path.join(scope, 'runtime-identity.json'))).toBe(false);
  });

  it('rejects reuse only during recovery without changing credentials or sessions', async () => {
    const session = await service.login({ username: 'operator', password: oldPassword });
    const before = fs.readFileSync(statePath, 'utf8');
    await expect(reset({}, { password: oldPassword, confirmation: oldPassword })).rejects.toMatchObject({
      code: 'admin_password_reused',
    });
    expect(fs.readFileSync(statePath, 'utf8')).toBe(before);
    expect(service.validateSession(session.sessionToken)).not.toBeNull();
    await expect(service.changePassword(session.account.id, oldPassword)).resolves.toMatchObject({
      id: session.account.id,
    });
  });

  it.skipIf(process.platform === 'win32')(
    'refuses recovery as a different file owner before replacing service state',
    async () => {
      const before = fs.readFileSync(statePath, 'utf8');
      const entriesBefore = fs.readdirSync(scope).sort();
      const statSync = fs.lstatSync.bind(fs);
      vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike) => {
        const stat = statSync(file);
        if (String(file) === statePath) Object.defineProperty(stat, 'uid', { value: (process.geteuid?.() ?? 0) + 1 });
        return stat;
      }) as typeof fs.lstatSync);
      await expect(reset()).rejects.toMatchObject({ code: 'admin_state_owner_mismatch' });
      expect(fs.readFileSync(statePath, 'utf8')).toBe(before);
      expect(fs.readdirSync(scope).sort()).toEqual(entriesBefore);
      expect(fs.existsSync(path.join(scope, 'runtime.owner'))).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rechecks the state owner before committing and removes the replacement on refusal',
    async () => {
      const before = fs.readFileSync(statePath, 'utf8');
      let ownerChanged = false;
      const lstatSync = fs.lstatSync.bind(fs);
      vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike) => {
        const stat = lstatSync(file);
        if (ownerChanged && String(file) === statePath)
          Object.defineProperty(stat, 'uid', { value: (process.geteuid?.() ?? 0) + 1 });
        return stat;
      }) as typeof fs.lstatSync);
      vi.mocked(recoveryFileSystem.secureWindowsAdminRecoveryReplacement).mockImplementationOnce(async () => {
        ownerChanged = true;
      });
      await expect(reset()).rejects.toMatchObject({ code: 'admin_state_owner_mismatch' });
      expect(fs.readFileSync(statePath, 'utf8')).toBe(before);
      expect(fs.readdirSync(path.join(scope, 'admin'))).toEqual([path.basename(statePath)]);
    },
  );

  it.skipIf(process.platform === 'win32')('restores owner access when creation masks read permission', async () => {
    // Simulate umask 0400 on just the replacement without affecting other tests or locks.
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (String(file).endsWith('.recovery.tmp')) return open(file, flags, 0o200);
      return open(file, flags, mode);
    });
    await reset();
    expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);
    expect((await service.login({ username: 'operator', password: newPassword })).account.username).toBe('operator');
  });

  it('does not claim the Windows runtime when ACL inspection fails', async () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const before = fs.readFileSync(statePath, 'utf8');
    const entriesBefore = fs.readdirSync(scope).sort();
    vi.mocked(recoveryFileSystem.verifyWindowsAdminRecoveryState).mockRejectedValueOnce(
      new recoveryFileSystem.AdminRecoveryPermissionsError(),
    );
    try {
      await expect(reset()).rejects.toMatchObject({ code: 'admin_state_permissions_unverifiable' });
      expect(fs.readFileSync(statePath, 'utf8')).toBe(before);
      expect(fs.readdirSync(scope).sort()).toEqual(entriesBefore);
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  });

  it.each(['prepare', 'verify'])('preserves Windows state if replacement ACL %s fails', async (stage) => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const before = fs.readFileSync(statePath, 'utf8');
    const probe =
      stage === 'prepare'
        ? recoveryFileSystem.secureWindowsAdminRecoveryReplacement
        : recoveryFileSystem.verifyWindowsAdminRecoveryReplacement;
    vi.mocked(probe).mockRejectedValueOnce(new recoveryFileSystem.AdminRecoveryPermissionsError());
    try {
      await expect(reset()).rejects.toMatchObject({ code: 'admin_state_permissions_unverifiable' });
      expect(fs.readFileSync(statePath, 'utf8')).toBe(before);
      expect(fs.readdirSync(path.join(scope, 'admin'))).toEqual([path.basename(statePath)]);
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  });

  it('refuses disabled accounts and corrupt state without exposing contents', async () => {
    const account = (await service.login({ username: 'operator', password: oldPassword })).account;
    service.disableAccount(account.id);
    const disabled = fs.readFileSync(statePath, 'utf8');
    await expect(reset()).rejects.toMatchObject({ code: 'admin_account_disabled' });
    expect(fs.readFileSync(statePath, 'utf8')).toBe(disabled);
    fs.writeFileSync(statePath, 'invalid secret persisted data');
    await expect(reset()).rejects.toMatchObject({ code: 'admin_state_unreadable' });
    expect(fs.readFileSync(statePath, 'utf8')).toBe('invalid secret persisted data');
  });

  it('refuses ambiguous account IDs', async () => {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    state.accounts.push({ ...state.accounts[0], username: 'other' });
    const before = JSON.stringify(state);
    fs.writeFileSync(statePath, before);
    await expect(reset()).rejects.toMatchObject({ code: 'admin_state_unreadable' });
    expect(fs.readFileSync(statePath, 'utf8')).toBe(before);
  });

  it('refuses existing or ambiguous ownership, including Windows without flock', async () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const owner = claimRuntimeScope(scope, { kind: 'foreground-http', cooperative: true });
      const before = fs.readFileSync(statePath, 'utf8');
      try {
        await expect(reset()).rejects.toMatchObject({ code: 'admin_recovery_ownership_unavailable' });
      } finally {
        owner.release();
      }
      expect(fs.readFileSync(statePath, 'utf8')).toBe(before);
      fs.mkdirSync(path.join(scope, 'runtime.owner'));
      fs.writeFileSync(path.join(scope, 'runtime.owner', 'unknown'), 'ambiguous');
      await expect(reset()).rejects.toMatchObject({ code: 'admin_recovery_ownership_unavailable' });
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  });

  it('holds exclusive runtime ownership and writer lock throughout prompting', async () => {
    await adminResetPasswordCommand(
      { 'config-dir': scope, username: 'operator' },
      {
        isInteractive: () => true,
        promptPasswords: async () => {
          expect(() => claimRuntimeScope(scope, { kind: 'foreground-http' })).toThrow();
          expect(tryAcquireRuntimeScopeAdminLock({ runtimeScopeId, storageDir: scope }).available).toBe(false);
          await expect(reset()).rejects.toMatchObject({ code: 'admin_recovery_ownership_unavailable' });
          return { password: newPassword, confirmation: newPassword };
        },
      },
    );
    claimRuntimeScope(scope, { kind: 'foreground-http' }).release();
  });

  it('refuses an Admin writer lock without runtime ownership', async () => {
    const writer = tryAcquireRuntimeScopeAdminLock({ runtimeScopeId, storageDir: scope });
    if (!writer.available) throw new Error('test writer unavailable');
    try {
      await expect(reset()).rejects.toMatchObject({ code: 'admin_recovery_ownership_unavailable' });
    } finally {
      writer.release();
    }
  });

  it('resets without Linux flock on Windows and releases ownership', async () => {
    vi.mocked(recoveryFileSystem.secureWindowsAdminRecoveryReplacement).mockImplementationOnce(
      async (_source, replacement) => {
        expect(fs.statSync(replacement).size).toBe(0);
      },
    );
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      await reset();
      expect(fs.existsSync(path.join(scope, 'runtime.owner'))).toBe(false);
      expect((await service.login({ username: 'operator', password: newPassword })).account.username).toBe('operator');
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  });

  it('fails closed when the account state cannot be read', async () => {
    fs.rmSync(statePath);
    fs.mkdirSync(statePath);
    await expect(reset()).rejects.toMatchObject({ code: 'admin_state_unreadable' });
    expect(fs.statSync(statePath).isDirectory()).toBe(true);
  });

  it('refuses malformed legacy PID and supervisor state', async () => {
    fs.writeFileSync(getPidFilePath(scope), 'invalid legacy pid');
    await expect(reset()).rejects.toMatchObject({ code: 'admin_recovery_ownership_unavailable' });
    fs.rmSync(getPidFilePath(scope));
    fs.writeFileSync(path.join(scope, 'background-runtime.json'), 'invalid supervisor');
    await expect(reset()).rejects.toMatchObject({ code: 'admin_recovery_ownership_unavailable' });
  });
});
