---
title: Admin Commands
description: Manage CLI Admin sessions for Runtime Target Contexts.
---

# Admin Commands

`admin` manages local Admin accounts and CLI Admin sessions. `bootstrap` and `reset-password` select a local Runtime Scope through configuration options. `login`, `status` and `logout` require `--context`. Admin credential commands do not support `--url`.

```bash
1mcp admin <subcommand> [options]
```

## bootstrap

```bash
1mcp admin bootstrap --username <name> --password <password> [--json]
```

Create the first Admin Account for the selected local Runtime Scope. Both `--username` and `--password` are required. `--json` defaults to `false`.

## reset-password

```bash
1mcp admin reset-password --config-dir <runtime-config-directory> --username <existing-name> [--json]
```

Recover an existing, enabled Admin Account with local filesystem access. Select the same Runtime Scope as `serve` using `--config-dir`, `--config`, or the normal configuration environment/defaults. Recovery rejects simultaneous `config` and `config-dir` selectors, including inherited environment values. Clear `ONE_MCP_CONFIG` and `ONE_MCP_CONFIG_DIR` from the current shell before passing one explicit selector. Stop the runtime, its supervisor and automatic restart service first. On POSIX, run recovery as the existing Admin state file owner (normally the runtime service user) so replacement does not remove service access. This check runs before creating lifecycle files and again before publishing state. On Windows, recovery verifies the existing owner and DACL, applies and verifies them on the empty replacement before writing state, and rechecks the match before publishing. If ACL inspection or preservation is unavailable or denied, recovery refuses without changing credentials. Existing file permissions are preserved, not broadened. Recovery holds exclusive runtime and Admin writer ownership; active or ambiguous ownership fails closed.

Enter the new password twice at the hidden terminal prompts (at least 12 characters). An interactive terminal is required, including with `--json`. Password arguments, piped input, `--url`, and all `--context` values are rejected. Cancellation, mismatched or invalid passwords leave credentials unchanged. Reusing the current password is rejected without changing credentials or sessions. This restriction applies only to recovery. Missing, unknown, disabled or unreadable accounts are never created, replaced or re-enabled.

A successful reset preserves the account identity and role, other accounts, other Runtime Scopes and OAuth credentials. All prior browser and CLI Admin Sessions for this account are revoked. Restart the runtime, then log in with the new password; the old password and old sessions no longer work. See the [operator recovery procedure](/guide/advanced/cloud-deployment#recover-local-admin-access), including Windows PowerShell.

This command is available in builds whose `1mcp admin reset-password --help` lists it. Versions 0.40.4 and 0.41.0 did not include it; upgrade to a release containing this command before recovery. Bootstrap and changing bootstrap environment variables cannot reset an existing account.

## login

```bash
1mcp admin login --context <name> [--username <name>] [--password <password>] [--json]
```

Create a CLI Admin session for a named context. `--json` defaults to `false`.

On an interactive terminal, omitted credentials can be prompted. With `--json` or a non-interactive stdin, both `--username` and `--password` are required.

## status

```bash
1mcp admin status --context <name> [--json]
```

Show the saved Admin session status. `--json` defaults to `false`.

## logout

```bash
1mcp admin logout --context <name> [--forget] [--json]
1mcp admin logout --context local --all-local [--json]
```

Revoke a CLI Admin session. `--forget` clears only the local session reference without confirming remote revocation. `--all-local` clears every local Admin session reference and requires `--context local`. All three flags default to `false`.

## Example

```bash
1mcp target add prod https://mcp.example.com/mcp --use
1mcp admin login --context prod --username operator
1mcp admin status --context prod
```

See [Runtime Target Context Commands](/commands/target).
