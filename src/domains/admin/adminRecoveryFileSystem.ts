import { spawn } from 'node:child_process';
import path from 'node:path';

export class AdminRecoveryPermissionsError extends Error {
  readonly code = 'admin_state_permissions_unverifiable';

  constructor() {
    super(
      'Windows Admin state ownership and ACL preservation could not be verified. Run as the service user with permission to preserve the existing state ACL. Credentials were not changed.',
    );
  }
}

export async function verifyWindowsAdminRecoveryState(file: string): Promise<void> {
  if (process.platform !== 'win32') return;
  await windowsRecoveryAccess(file, undefined, 'inspect');
}

export async function secureWindowsAdminRecoveryReplacement(file: string, replacement: string): Promise<void> {
  if (process.platform !== 'win32') return;
  await windowsRecoveryAccess(file, replacement, 'prepare');
}

export async function verifyWindowsAdminRecoveryReplacement(file: string, replacement: string): Promise<void> {
  if (process.platform !== 'win32') return;
  await windowsRecoveryAccess(file, replacement, 'verify');
}

function windowsRecoveryAccess(
  file: string,
  replacement: string | undefined,
  action: 'inspect' | 'prepare' | 'verify',
): Promise<void> {
  const encodedSource = Buffer.from(file, 'utf8').toString('base64');
  const encodedReplacement = Buffer.from(replacement ?? '', 'utf8').toString('base64');
  // Paths are base64 data, operation flags are closed, and no credential enters the script.
  const script = `
$ErrorActionPreference = 'Stop'
try {
  $sourcePath = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedSource}'))
  $replacementPath = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedReplacement}'))
  $sections = [Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access
  function GetCheckedFile($p) {
    $entry = [IO.FileInfo]::new($p)
    if (!$entry.Exists -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'file' }
    for ($ancestor = $entry.Directory; $null -ne $ancestor; $ancestor = $ancestor.Parent) {
      if (($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'redirected' }
    }
    return $entry
  }
  function Descriptor($entry) {
    return $entry.GetAccessControl($sections).GetSecurityDescriptorSddlForm($sections)
  }
  $source = GetCheckedFile $sourcePath
  $expected = Descriptor $source
  if ([String]::IsNullOrWhiteSpace($expected)) { throw 'descriptor' }
  if ('${action}' -ne 'inspect') {
    $target = GetCheckedFile $replacementPath
    if ('${action}' -eq 'prepare') {
      if ($target.Length -ne 0) { throw 'populated' }
      # Siblings normally inherit the same ACL. Reapplying inherited access
      # rules can change their inheritance flags even when no change is needed.
      if ((Descriptor $target) -cne $expected) {
        $copy = [Security.AccessControl.FileSecurity]::new()
        $copy.SetSecurityDescriptorSddlForm($expected, $sections)
        $target.SetAccessControl($copy)
      }
    }
    if ((Descriptor $source) -cne $expected -or (Descriptor $target) -cne $expected) { throw 'changed' }
  }
  exit 0
} catch { exit 1 }
`;
  return new Promise((resolve, reject) => {
    const executable = path.win32.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const child = spawn(
      executable,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { stdio: 'ignore', windowsHide: true },
    );
    const deadline = setTimeout(() => {
      child.kill();
      reject(new AdminRecoveryPermissionsError());
    }, 10_000);
    child.once('error', () => {
      clearTimeout(deadline);
      reject(new AdminRecoveryPermissionsError());
    });
    child.once('exit', (code) => {
      clearTimeout(deadline);
      if (code === 0) resolve();
      else reject(new AdminRecoveryPermissionsError());
    });
  });
}
