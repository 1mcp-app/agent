---
title: Cloud Deployment with Caddy
description: Run 1MCP on a cloud host behind Caddy with HTTPS, Admin Console access, and local CLI runtime targets.
head:
  - ['meta', { name: 'keywords', content: '1MCP cloud deployment,Caddy,Admin Console,runtime target,HTTPS' }]
  - ['meta', { property: 'og:title', content: '1MCP Cloud Deployment with Caddy' }]
  - [
      'meta',
      {
        property: 'og:description',
        content: 'Deploy 1MCP behind Caddy for public HTTPS while keeping TLS termination out of 1mcp serve.',
      },
    ]
---

# Cloud Deployment with Caddy

Use this page when you want one remote `1mcp serve` runtime on a cloud VM and you need secure browser Admin Console plus local CLI access to that runtime.

Caddy is the first blessed reverse-proxy example for public HTTPS. In this design, public traffic reaches 1MCP through HTTPS, and `1mcp serve does not terminate TLS` in the first design. Caddy owns certificates and forwards plain HTTP to the runtime on loopback or a private network interface.

## Deployment Shape

```text
Browser or local CLI
  -> https://mcp.example.com
  -> Caddy TLS termination
  -> http://127.0.0.1:3050
  -> 1mcp serve
```

Bind `1mcp serve` to `127.0.0.1` when Caddy runs on the same host. If Caddy runs on a separate host, bind 1MCP to a private interface and restrict the security group or firewall so only the proxy can reach it.

## 1MCP Runtime Configuration

Keep MCP server definitions in `mcp.json`:

```json
{
  "$schema": "https://docs.1mcp.app/schemas/v1.0.0/mcp-config.json",
  "mcpServers": {}
}
```

Enable the Admin Console and CLI Admin Adapter in the sibling `config.toml` application config:

```toml
[admin]
enabled = true
```

Start the runtime on loopback with the public URL and Caddy trust boundary:

```bash
ONE_MCP_ADMIN_USERNAME=operator \
ONE_MCP_ADMIN_PASSWORD='use-a-long-random-password' \
1mcp serve \
  --config /etc/1mcp/mcp.json \
  --host 127.0.0.1 \
  --port 3050 \
  --external-url https://mcp.example.com \
  --trust-proxy loopback \
  --enable-auth
```

`externalUrl` must be the public HTTPS origin that users and local CLIs use. It is used for public URLs, Runtime Identity, OAuth callbacks, and secure-cookie decisions.

`trustProxy` tells 1MCP which proxy headers to trust for the original scheme and client address. Use `loopback` for same-host Caddy. Use a specific private CIDR, such as `10.0.0.0/8`, when Caddy reaches 1MCP over a private network. Do not use `true` unless all direct runtime access is blocked except through trusted proxies.

When `externalUrl` is HTTPS, Admin Console cookies are marked `Secure`. If the runtime sees the request as HTTPS through trusted proxy headers, browser Admin Sessions work behind Caddy without making `1mcp serve` terminate TLS.

## Caddyfile

```caddyfile
mcp.example.com {
  encode zstd gzip

  reverse_proxy 127.0.0.1:3050
}
```

Caddy obtains and renews certificates for the public hostname. Keep port `3050` closed to the public internet when 1MCP is bound to anything other than loopback.

## Bootstrap Admin Before Exposure

Create the first Admin Account before exposing the runtime through public DNS or opening firewall rules. On the runtime host, bootstrap the local Runtime Scope selected by the same `--config` or `--config-dir` you use for `serve`:

```bash
1mcp admin bootstrap \
  --config /etc/1mcp/mcp.json \
  --username operator \
  --password 'use-a-long-random-password'
```

For headless startup, use environment bootstrap on the first boot only:

```bash
ONE_MCP_ADMIN_USERNAME=operator \
ONE_MCP_ADMIN_PASSWORD='use-a-long-random-password' \
1mcp serve --config /etc/1mcp/mcp.json --host 127.0.0.1 --port 3050
```

Both bootstrap paths create the first account only when no Admin Account exists. Remove the password from service environment after the first successful start.

## Recover Local Admin Access {#recover-local-admin-access}

Use this procedure when you have local write access to the runtime's actual configuration directory and have lost an existing Admin Account password. Check `1mcp admin reset-password --help` first; 0.40.4 and 0.41.0 have no recovery command. Upgrade to a release that includes it. `admin bootstrap` creates only the first account, and changing `ONE_MCP_ADMIN_USERNAME` / `ONE_MCP_ADMIN_PASSWORD` leaves existing credentials unchanged.

**POSIX prerequisite.** Identify the service's effective user in the original service configuration. Confirm that this user owns the Admin state file in the selected directory and run recovery as that same user. If ownership differs, or the service depends on group or ACL access to another user's file, stop and have the service administrator reconcile ownership first. The CLI can verify the file owner only. A different operator can create private Linux lifecycle locks even if they cancel at the prompt. Replacement state uses mode `0600` and does not carry over group or ACL access.

1. Find the configuration directory used by the service's launch command or environment. Use the parent directory of its `--config` file, or its `--config-dir` / `ONE_MCP_CONFIG_DIR` value. A Windows service account can have a different default directory from your interactive account. Do not guess from your own home directory. After identifying the directory, clear `ONE_MCP_CONFIG` and `ONE_MCP_CONFIG_DIR` from the current shell and pass one explicit selector. Recovery rejects both selectors together, including inherited values, rather than choosing a potentially unintended scope.
2. Disable scheduled recovery and automatic restarts, then stop the service and any supervisor or foreground runtime for that directory. For a CLI-managed background runtime, use `1mcp serve --config-dir <directory> --stop`. For an OS service, use its service manager.
3. In an interactive local terminal, run `1mcp admin reset-password --config-dir <directory> --username <existing-name>`. Enter and confirm a new password of at least 12 characters that differs from the current password. Reuse is rejected without changing credentials or sessions. The prompts do not echo the password; do not pass it in arguments or pipe it. The command requires no old password or Admin Session.
4. Restart the runtime through its original service manager and restore the intended automatic restart policy. Log in to `/admin` with the new password, or use `1mcp admin login --context <name> --username <existing-name>` for a target pointing to that runtime. The old password and all previous browser and CLI Admin Sessions for that account must fail.

### Windows PowerShell

Replace the example service name, directory, account and target name with values from the service's actual configuration. Run PowerShell as the intended service user with the filesystem and service permissions needed by your installation. Recovery preserves the existing state file owner and DACL on a verified replacement before publishing. If the owner or ACL cannot be read, preserved or verified, recovery fails without replacing state. It does not grant broader permissions or require changing the existing directory ACL. If a scheduled task starts the runtime, disable that task before stopping it and re-enable it only after recovery.

```powershell
# Inspect the configured launch command; also check the service's environment/wrapper configuration.
Get-CimInstance Win32_Service -Filter "Name='OneMCP'" | Select-Object Name, PathName, StartName
$RuntimeConfigDir = 'C:\ProgramData\1mcp'
Remove-Item Env:ONE_MCP_CONFIG, Env:ONE_MCP_CONFIG_DIR -ErrorAction SilentlyContinue
Stop-Service -Name 'OneMCP'
# For CLI-managed background installs instead: 1mcp serve --config-dir $RuntimeConfigDir --stop
1mcp admin reset-password --config-dir $RuntimeConfigDir --username operator
if ($LASTEXITCODE -ne 0) { throw 'Recovery failed; resolve the reported error before restarting' }
Start-Service -Name 'OneMCP'
1mcp admin login --context local --config-dir $RuntimeConfigDir --username operator
1mcp admin status --context local --config-dir $RuntimeConfigDir
```

Recovery refuses remote URLs and named contexts, including `local`; only the subsequent login uses a context. Active or unreadable lifecycle metadata, an unavailable writer lock, unreadable account state, an unknown username, or a disabled account causes recovery to fail without changing credentials. Check the selected directory and permissions; use the supported runtime recovery procedure for stale lifecycle metadata. Do not delete identity files. Recovery never creates or re-enables an account and does not modify OAuth credentials.

### Interrupted Recovery and Writer Locks

If recovery is interrupted, keep automatic restarts disabled and confirm the recovery process has exited. With the same recovery-capable binary, run `1mcp serve --config-dir <directory> --status`. This can reclaim a provably dead recovery claim. Retry recovery or start the service only after status reports that the scope is stopped. Perform this step before replacing or downgrading the recovery binary, because older versions cannot interpret the recovery claimant kind. A live or unverifiable owner remains protected.

A malformed Admin writer lock needs a separate offline repair. First stop every runtime, supervisor and recovery CLI using this directory, disable their automatic launches, and verify the selected scope is stopped with the same-build status command. Check the service manager and process inventory as well. If you cannot prove that all writers are stopped, do not move any lock.

With all writers verified stopped, identify the single `runtime-scope-admin-*.lock` file under the selected configuration directory’s `admin` subdirectory. If multiple matching files exist or the target is uncertain, stop and obtain operator support. Move that one malformed lock to a private backup outside the active directory, preserving its contents. Do not remove the runtime identity, Admin state or OAuth files. While the runtime is still stopped, rerun `1mcp admin reset-password --config-dir <directory> --username <existing-name>` as the intended service user and require recovery to succeed. Then restart the runtime and run `1mcp admin login --context <name> --username <existing-name>` in an interactive terminal. Enter the new password at the prompt. Before restoring automatic launches, confirm login succeeded without the warning “Admin login succeeded, but mutation commands are currently unavailable”. Moving a lock while a writer is active is unsafe.

## Admin Session vs OAuth

Admin Session authorization is separate from OAuth/client-token authorization.

Admin Sessions protect `/admin`, `/admin/api`, `/admin/cli/v1`, `1mcp admin login`, and runtime-backed admin mutations such as `1mcp mcp enable --context prod`. An Admin Session proves that an operator can administer the runtime.

OAuth and client-token authorization protect MCP protocol clients and OAuth protocol endpoints. The OAuth protocol endpoints remain unchanged behind Caddy. A valid OAuth client token does not grant Admin Console access, and an Admin Session does not replace client OAuth consent for MCP clients.

## Local CLI Target Setup

On your workstation, add the remote runtime as a named Runtime Target Context. Use the public HTTPS URL that Caddy serves:

```bash
1mcp target add prod https://mcp.example.com/mcp --use
1mcp target verify prod
```

`target add` and `target verify` read the Runtime Identity endpoint and bind the local context to the runtime's `runtimeScopeId`. If the runtime later reports a different identity, 1MCP fails closed before sending OAuth tokens or Admin Session references.

For public CA certificates, no extra TLS trust flag is needed. For a private CA, attach the CA bundle to the target:

```bash
1mcp target add prod https://mcp.example.com/mcp --ca-file /path/to/org-ca.pem --use
1mcp target verify prod
```

Avoid `--insecure-skip-verify` for production. If you must import or test insecure TLS metadata, keep it temporary and confirm it explicitly before first use.

After identity verification, establish a CLI Admin Session for the named context:

```bash
1mcp admin login --context prod --username operator
1mcp admin status --context prod
```

Runtime-backed admin commands can now use the remote context:

```bash
1mcp mcp disable filesystem --context prod --json
1mcp mcp enable filesystem --context prod --json
```

## Exposure Checklist

- Public DNS points only at Caddy.
- Public HTTP is redirected to HTTPS by Caddy.
- `1mcp serve` listens on `127.0.0.1` or a private interface, not a public interface.
- `externalUrl` is the public HTTPS origin.
- `trustProxy` matches the actual proxy boundary.
- The first Admin Account exists before opening public access.
- Local CLI targets use HTTPS and pass Runtime Identity verification.
