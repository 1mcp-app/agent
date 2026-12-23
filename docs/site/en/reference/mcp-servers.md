---
title: MCP Servers Configuration Reference
description: Complete reference for configuring MCP servers in 1MCP. Learn about server settings, transport types, environment variables, and JSON configuration.
head:
  - [
      'meta',
      {
        name: 'keywords',
        content: 'MCP servers configuration,server settings,STDIO,HTTP transport,environment variables',
      },
    ]
  - ['meta', { property: 'og:title', content: '1MCP Servers Configuration Reference' }]
  - [
      'meta',
      {
        property: 'og:description',
        content: 'Complete reference for configuring MCP servers in 1MCP. Transport types and settings.',
      },
    ]
---

# MCP Servers Configuration Reference

This document provides comprehensive reference documentation for configuring MCP (Model Context Protocol) servers within the 1MCP Agent.

## Overview

The 1MCP Agent manages multiple backend MCP servers through a JSON configuration file. Shared defaults can be defined in `serverDefaults`, and each server is defined in `mcpServers` with specific properties that control its behavior, transport method, and environment.

---

## Configuration File Structure

### JSON File Structure

The agent uses a JSON file (e.g., `mcp.json`) to define backend servers and their settings.

```json
{
  "serverDefaults": {
    // Optional shared defaults for all servers
  },
  "mcpServers": {
    // Server definitions
  }
}
```

### Default Locations

- **macOS**: `~/.config/1mcp/mcp.json`
- **Linux**: `~/.config/1mcp/mcp.json`
- **Windows**: `%APPDATA%\1mcp\mcp.json`

### Config Directory Override

The agent supports overriding the entire config directory location, which affects where the configuration file, backups, and other related files are stored.

**Default Locations:**

- **macOS**: `~/.config/1mcp/`
- **Linux**: `~/.config/1mcp/`
- **Windows**: `%APPDATA%\1mcp\`

**Override Methods:**

1. **Command Line Flag:**

   ```bash
   1mcp --config-dir /custom/config/path
   ```

2. **Environment Variable:**
   ```bash
   ONE_MCP_CONFIG_DIR=/custom/config/path 1mcp
   ```

When you override the config directory, the agent will:

- Look for `mcp.json` in the specified directory
- Store backups in a `backups` subdirectory
- Store presets and other configuration files in the specified directory

**Example:**

```bash
# Use a project-specific config directory
1mcp --config-dir ./project-config
```

This creates a self-contained configuration setup for projects that need isolated configurations.

---

## MCP Servers Configuration

### `serverDefaults` Section

Optional shared defaults inherited by all servers. Allowed keys:

- `env`
- `timeout`
- `connectionTimeout`
- `requestTimeout`
- `oauth`
- `headers`
- `inheritParentEnv`
- `envFilter`
- `restartOnExit`
- `maxRestarts`
- `restartDelay`

Merge behavior:

- `env` object values merge with per-server env values (server keys override serverDefaults keys).
- `envFilter` arrays merge with per-server entries appended after `serverDefaults` entries; duplicate patterns are kept only once.
- `oauth` and `headers` are replaced by per-server values (not merged).
- Primitive values (`timeout`, `connectionTimeout`, `requestTimeout`, `inheritParentEnv`, `restartOnExit`, `maxRestarts`, and `restartDelay`) are inherited only when missing on the server.
- Transport-specific exclusions apply: global `headers` are ignored for `stdio` transports, and global `inheritParentEnv` and `envFilter` are ignored for `http`, `sse`, and `streamableHttp` transports.
- Restart settings from `serverDefaults` apply only to `stdio` servers. They are ignored for `http`, `sse`, and `streamableHttp` transports.
- When both `serverDefaults.env` and `mcpServers.<name>.env` use array format, the server-specific array wins instead of merging element-by-element.

### Migration Guide (Per-Server to Shared Defaults)

You can move repeated settings from each server into `serverDefaults` without changing server behavior:

1. Identify repeated keys across servers (`env`, `connectionTimeout`, `requestTimeout`, `oauth`, `headers`, `inheritParentEnv`, `restartOnExit`, `maxRestarts`, `restartDelay`).
2. Move shared values to `serverDefaults`.
3. Keep server-specific overrides inside each server definition.
4. Run `1mcp mcp status --verbose` to confirm each server’s effective merged configuration.

### serverDefaults Environment Variables Reference

`serverDefaults.env` supports two formats:

- Object format: `{ "KEY": "value" }`
- Array format: `["KEY=value"]`

When both `serverDefaults.env` and `mcpServers.<name>.env` are objects, values are merged and server values override serverDefaults values on key conflicts.

### `mcpServers` Section

This is a dictionary of all the backend MCP servers the agent will manage.

- **Key**: A unique, human-readable name for the server (e.g., `my-filesystem`).
- **Value**: A server configuration object.

### Server Properties

**Common Properties:**

- `type` (string, optional): `stdio`, `http`, `sse`, or `streamableHttp`. Defaults to `stdio` if `command` is present and `http` if `url` is present.
- `tags` (array of strings, optional): Tags for routing and access control. Required for preset filtering to work correctly.
- `connectionTimeout` (number, optional): Connection timeout in milliseconds. Used when establishing initial connection. Takes precedence over `timeout`.
- `requestTimeout` (number, optional): Request timeout in milliseconds. Used for individual MCP operations (callTool, readResource, etc.). Takes precedence over `timeout`.
- `protocolVersion` (string, optional): Outbound protocol mode. Use `legacy` to pin the 2025 client, `2026-07-28` to pin modern MCP without fallback, or `auto` to negotiate modern first and fall back only when the upstream is positively classified as legacy. Omission behaves as `auto`.
- `timeout` (number, optional): **Deprecated** fallback timeout in milliseconds. Used when specific timeouts are not set. New configurations should use `connectionTimeout` and `requestTimeout`.
- `disabled` (boolean or template string, optional): Set to `true` to prevent the server from starting. Omit it or set it to `false` to enable the server.
- `disabledTools` (array of strings, optional): Hide selected tools from this server without disabling the entire server.
- `toolDescriptionOverrides` (object, optional): Replace upstream tool descriptions by logical server-local tool name.

**HTTP Transport Properties:**

- `url` (string, required for `http`): The URL for the remote MCP server.

**Stdio Transport Properties:**

- `command` (string, required for `stdio`): The command to execute.
- `args` (array of strings, optional): Arguments for the command.
- `cwd` (string, optional): Working directory for the process.
- `env` (object or array, optional): Environment variables. Can be an object `{"KEY": "value"}` or array `["KEY=value", "PATH"]`.
- `inheritParentEnv` (boolean, optional): Inherit environment variables from parent process. Defaults to `false`.
- `envFilter` (array of strings, optional): Patterns for filtering inherited environment variables. Supports `*` wildcards and `!` for exclusion.
- `stderr` (string or integer, optional): Controls the child process stderr target. Omitted, `"pipe"`, or `"overlapped"` captures stderr in the 1MCP logger with bounded output (8 KiB per line, 20 unique lines per 10 seconds, and repeated-line summaries every 5 seconds). On Windows, `"overlapped"` uses overlapped I/O handles. Use `"inherit"` for direct terminal output, `"ignore"` to discard it, or a non-negative file descriptor to pass it through to the child process.
- `sleep` (object, optional): Backend Sleep policy for this static stdio server only. Requires the boolean `sleep.enabled` field; `sleep.idleTimeoutMs` is optional, defaults to `300000`, and accepts integers from `1` to `2147483647`. Omission leaves sleep off. Not inherited from `serverDefaults`; rejected on Template Servers and remote transports. Opt-in accepts loss of process-local state and wake latency. See [Backend Sleep](/guide/advanced/performance#backend-sleep).
- `restartOnExit` (boolean, optional): Supervise the complete backend MCP connection and restart it when the child process exits. Applies only to `stdio` transports and defaults to `false`.
- `maxRestarts` (number, optional): Maximum consecutive automatic restart attempts. Omitted means `5`, `0` means unlimited, and a positive value sets that limit. The counter resets after five stable minutes.
- `restartDelay` (number, optional): Initial automatic restart delay in milliseconds. Defaults to `1000` (1 second); consecutive failures wait 1x, 2x, 4x, 8x, then at most 16x this value.

### Configuration Examples

**Basic Configuration:**

```json
{
  "serverDefaults": {
    "connectionTimeout": 10000,
    "requestTimeout": 30000,
    "env": {
      "HTTP_PROXY": "${HTTP_PROXY}",
      "API_KEY": "${GLOBAL_API_KEY}"
    }
  },
  "mcpServers": {
    "filesystem": {
      "command": "mcp-server-filesystem",
      "args": ["--root", "/data"],
      "tags": ["files", "local-data"]
    },
    "remote-api": {
      "type": "http",
      "url": "https://api.example.com/mcp",
      "headers": {
        "Authorization": "Bearer local-token"
      },
      "tags": ["api", "prod"],
      "requestTimeout": 15000
    }
  }
}
```

**Enhanced Stdio Configuration:**

```json
{
  "mcpServers": {
    "enhanced-server": {
      "command": "node",
      "args": ["server.js"],
      "cwd": "/app",
      "inheritParentEnv": true,
      "envFilter": ["PATH", "HOME", "NODE_*", "!SECRET_*", "!BASH_FUNC_*"],
      "env": {
        "NODE_ENV": "production",
        "API_KEY": "${MCP_API_KEY}",
        "DEBUG": "false"
      },
      "stderr": "pipe",
      "restartOnExit": true,
      "maxRestarts": 5,
      "restartDelay": 2000,
      "tags": ["production", "api"],
      "connectionTimeout": 10000,
      "requestTimeout": 30000
    }
  }
}
```

**Array Environment Format:**

```json
{
  "mcpServers": {
    "array-env-server": {
      "command": "python",
      "args": ["server.py"],
      "env": ["PATH", "NODE_ENV=production", "API_KEY=${SECRET_KEY}"],
      "tags": ["python", "api"]
    }
  }
}
```

### Configuring Individual Tools

Use `disabledTools` when a server should stay enabled but selected tools should be hidden:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      "disabledTools": ["write_file"],
      "toolDescriptionOverrides": {
        "read_file": "Read a file from the approved workspace root"
      }
    }
  }
}
```

Disabled tools are per-server only. Use logical server-local names such as `write_file`; runtime filtering also recognizes qualified names like `filesystem_1mcp_write_file`, but logical names are easier to maintain.

MCP tool names normally use `{server}_1mcp_{tool}`. If that name exceeds 64 characters or contains characters outside `A-Za-z0-9_./-`, 1MCP exposes a stable compact name instead. Use the name returned by `tools/list` for MCP calls. CLI `inspect server/tool` and `run server/tool` resolve compact names from the original server and tool names, subject to the existing reference syntax: exactly one `/`, with surrounding whitespace trimmed. Use MCP calls for tool names containing `/` or significant surrounding whitespace. Per-server disables and description overrides accept the upstream name, the usual qualified name, or the advertised compact name. Compact names retain the exact source identity in their route metadata and remain stable across reconnects and reloads.

`toolDescriptionOverrides` changes the description exposed through full `tools/list`, lazy tool discovery and schema inspection, REST capability views, and Admin. It does not mutate the upstream server or change the tool input schema, annotations, or execution route. Remove a key, or use **Reset** in Admin, to inherit the upstream description again. Empty names and blank descriptions are rejected.

Manage this field with [`mcp tools`](/commands/mcp/tools):

```bash
1mcp mcp tools disable filesystem write_file
1mcp mcp tools enable filesystem write_file
1mcp mcp tools list filesystem --disabled
```

The `mcp tools list` subcommand reads the saved configuration; `enable` and `disable` update `mcp.json`. Running `1mcp serve` instances apply those changes when config hot reload is enabled.

Admin uses the same `disabledTools` and `toolDescriptionOverrides` fields. The editor shows the observed upstream inventory, effective descriptions, per-tool token estimates, search/filter controls, and visible-row bulk actions. Entries retained in configuration after a tool disappears remain visible as unresolved so they can be repaired or removed. Preview reports enabled/disabled counts and the approximate token change; applying a zero-enabled result requires explicit confirmation. These metadata changes propagate to connected clients without restarting the outbound server.

For a Template Server, Admin shows the union observed across active instances and marks tools seen in only some instances. The selection and description rules are stored on the template definition and inherited by future instances; `disabledTools` is therefore a denylist, so newly introduced tool names remain enabled unless explicitly disabled.

If the same server name exists in both `mcpTemplates` and `mcpServers`, the template entry is authoritative. Tool enable/disable commands update `mcpTemplates.<name>.disabledTools` and leave any stale `mcpServers.<name>.disabledTools` value unchanged. Direct config edits and Admin remain interoperable because both persist the same fields.

---

## Advanced Environment Management

### Environment Variable Substitution

Use `${VARIABLE_NAME}` syntax in your configuration to substitute environment variables at runtime:

```json
{
  "mcpServers": {
    "dynamic-server": {
      "command": "${SERVER_COMMAND}",
      "args": ["--port", "${SERVER_PORT}"],
      "env": {
        "API_KEY": "${SECRET_API_KEY}",
        "DATABASE_URL": "${DB_CONNECTION_STRING}"
      },
      "tags": ["dynamic"]
    }
  }
}
```

Both `$VARIABLE_NAME` and `${VARIABLE_NAME}` references can read from the parent process environment or from an optional Runtime Scope `.env` file. The file must be beside the effective `mcp.json`:

- Default discovery uses the `.env` in the default configuration directory.
- `--config-dir <directory>` uses `<directory>/.env`.
- `--config <path>` uses the `.env` beside that selected file, regardless of the invoking working directory.

References are supported in stdio `command`, `args`, `cwd`, and `env` values, and in HTTP/SSE `url`, header values, and OAuth fields.

For example:

```dotenv
SECRET_API_KEY=local-development-value
SERVER_PORT=3100
```

Parent process values take precedence when the same name is present in both sources. Runtime Scope values are available only to backend Environment Secret References and explicit environment inheritance. They are not added to the 1MCP process environment, cannot configure `ONE_MCP_*` options, and are not automatically passed to unrelated backends. Literal values in `mcp.json` continue to override inherited values as before.

The Aggregated Runtime watches this file when configuration hot reload is enabled. Creation, edits, atomic replacement, and deletion trigger a debounced recomputation. Only static servers and rendered Template Server Instances whose effective configuration changed are restarted or recreated. A malformed or unreadable update is rejected and the last working environment remains active.

Treat `.env` as local secret material: add it to the applicable `.gitignore`, restrict filesystem permissions, and never commit it. For shared, staging, or production deployments, prefer an external secret manager and inject its values into the parent environment; the Runtime Scope file is a local operational convenience, not an encrypted secret store or rotation system.

### Environment Inheritance and Filtering

**Inherit Parent Environment:**
Set `inheritParentEnv: true` to inherit environment variables from the parent process:

```json
{
  "inheritParentEnv": true
}
```

**Environment Filtering:**
Use `envFilter` to control which variables are inherited using pattern matching:

```json
{
  "inheritParentEnv": true,
  "envFilter": ["PATH", "HOME", "NODE_*", "NPM_*", "!SECRET_*", "!BASH_FUNC_*"]
}
```

For explicit `env` entries, `envFilter` controls only implicit inheritance. A variable declared in `env` may reference a parent or Runtime Scope value without also listing that source key in `envFilter`; the declaration itself is the intentional allow. Variables that are neither declared nor matched by `envFilter` remain excluded.

**Filter Patterns:**

- `VARIABLE_NAME`: Include specific variable
- `PREFIX_*`: Include all variables starting with PREFIX\_
- `!VARIABLE_NAME`: Exclude specific variable
- `!PREFIX_*`: Exclude all variables starting with PREFIX\_

### Flexible Environment Formats

**Object Format (Traditional):**

```json
{
  "env": {
    "NODE_ENV": "production",
    "DEBUG": "false",
    "API_TIMEOUT": "30000"
  }
}
```

**Array Format (Docker-style):**

```json
{
  "env": ["NODE_ENV=production", "DEBUG=false", "PATH", "API_TIMEOUT=${TIMEOUT_VALUE}"]
}
```

---

## Process Management

### Automatic Restart

Enable automatic process restart when the server exits unexpectedly:

```json
{
  "restartOnExit": true,
  "maxRestarts": 5,
  "restartDelay": 2000
}
```

**Restart Configuration Options:**

- `restartOnExit`: Enable supervision for a `stdio` backend. Non-stdio transports ignore this setting.
- `maxRestarts`: Limit consecutive automatic restart attempts. Omit it for the default limit of `5`, set it to `0` for unlimited attempts, or use a positive value for an explicit limit.
- `restartDelay`: Set the initial delay in milliseconds (default: `1000`). Consecutive failures use bounded exponential backoff: 1x, 2x, 4x, 8x, and then 16x for every later attempt.

After the replacement MCP connection remains healthy for five minutes, its consecutive-attempt counter and backoff return to their initial values. Reaching a positive `maxRestarts` limit places that backend in `crash-loop` until an operator restarts it, configuration reload replaces it, or the runtime shuts down.

`serverDefaults` can provide these three settings for static servers and templates, but an explicit value on a server or template wins. Template supervision runs independently for each rendered instance. Recovery keeps that logical instance's identity, rendered configuration, and client memberships; removing or replacing the instance cancels pending recovery.

Automatic recovery creates a fresh process, transport, and MCP client connection. While recovery is in progress, the backend is unavailable and its capabilities and instructions are withdrawn; they are published again only after the replacement completes MCP initialization. In-flight requests fail normally and are not replayed.

For an immediate operator-initiated restart of a running backend, use [`mcp restart`](/commands/mcp/restart).

### Working Directory

Set a custom working directory for the process:

```json
{
  "cwd": "/path/to/server/directory"
}
```

---

## Complete Configuration Example

```json
{
  "mcpServers": {
    "production-server": {
      "command": "node",
      "args": ["dist/server.js"],
      "cwd": "/app",

      "inheritParentEnv": true,
      "envFilter": ["PATH", "HOME", "USER", "NODE_*", "NPM_*", "!SECRET_*", "!KEY_*", "!BASH_FUNC_*"],
      "env": {
        "NODE_ENV": "production",
        "API_KEY": "${PROD_API_KEY}",
        "DB_URL": "${DATABASE_CONNECTION}",
        "LOG_LEVEL": "info"
      },
      "restartOnExit": true,
      "maxRestarts": 3,
      "restartDelay": 1500,
      "tags": ["production", "api"],
      "connectionTimeout": 10000,
      "requestTimeout": 30000
    }
  }
}
```

---

## Timeout Configuration

### Timeout Hierarchy

1MCP Agent supports granular timeout configuration with the following precedence hierarchy:

- **Connection Operations**: `connectionTimeout` > `timeout` (fallback)
- **Request Operations**: `requestTimeout` > `timeout` (fallback)

### Timeout Types

**`connectionTimeout`**

- **Purpose**: Timeout for establishing initial connection to MCP server
- **Used when**: Calling `client.connect()` during server startup or retry
- **Units**: Milliseconds
- **Recommended**: 5000-15000ms (5-15 seconds) depending on network conditions

**`requestTimeout`**

- **Purpose**: Timeout for individual MCP operations (tools, resources, etc.)
- **Used when**: `callTool()`, `readResource()`, `listRoots()`, etc.
- **Units**: Milliseconds
- **Recommended**: 15000-60000ms (15-60 seconds) depending on operation complexity

**`timeout` (Deprecated)**

- **Purpose**: Fallback timeout when specific timeouts are not set
- **Status**: Deprecated for new configurations
- **Behavior**: Used as fallback for both connection and request operations

### Timeout Examples

**Granular Timeout Configuration:**

```json
{
  "mcpServers": {
    "fast-api": {
      "type": "http",
      "url": "https://fast-api.example.com/mcp",
      "connectionTimeout": 3000,
      "requestTimeout": 10000,
      "tags": ["api", "fast"]
    },
    "heavy-processor": {
      "type": "http",
      "url": "https://heavy.example.com/mcp",
      "connectionTimeout": 10000,
      "requestTimeout": 120000,
      "tags": ["processing", "slow"]
    },
    "backward-compatible": {
      "type": "http",
      "url": "https://legacy.example.com/mcp",
      "timeout": 30000,
      "tags": ["legacy"]
    }
  }
}
```

**Transport-Specific Considerations:**

- **HTTP/SSE Transports**: Require longer connection timeouts due to network latency
- **STDIO Transports**: Typically need shorter connection timeouts (local process)
- **Retry Logic**: Failed connections trigger transport recreation for HTTP/SSE

### SSE receive limits

HTTP and SSE connections accept at most 8 MiB (8,388,608 bytes) per SSE data payload and per raw line, measured before parsing. The line limit includes the field name and optional space; the payload limit includes newlines inserted between multiple `data` fields. A payload split across individually bounded lines may reach exactly 8 MiB. These limits also apply when the stdio proxy or CLI receives SSE from the HTTP runtime.

Exceeding either limit cancels the stream and closes that connection. The failed Tool call is not automatically replayed, and that connection does not automatically resume or reconnect. Check the upstream outcome before deciding whether to call the tool again; narrow or paginate oversized results. Other response formats retain their existing limits.

### Migration from Single Timeout

**Before (Deprecated):**

```json
{
  "timeout": 30000
}
```

**After (Recommended):**

```json
{
  "connectionTimeout": 5000,
  "requestTimeout": 30000
}
```

---

## Catalog notification interruptions

If a modern backend loses its catalog notification stream, ordinary Streamable HTTP sessions can still discover and call tools on healthy backends. An explicit subscription that loses a requested catalog stream ends. Resource-only subscriptions stay open.

Clients of the affected backend share up to four automatic recovery attempts. If those attempts fail, a new explicit catalog subscription can try again while ordinary sessions stay connected. Concurrent requests share that attempt.

After recovery, 1MCP refreshes the catalog and sends change notifications only for lists the backend accepted. Ordinary sessions receive no separate warning if retries run out or the backend declines notifications for a list. When freshness matters, request that list again before using cached results.

## Hot-Reloading

The agent supports hot-reloading of the configuration file. If you modify the JSON file while the agent is running, it will automatically apply the new configuration without a restart.

---

## MCP Server Templates

MCP Server Templates enable dynamic, context-aware server configuration. Instead of hardcoding server settings, you can define template configurations that automatically adapt based on runtime context like the current project, user, environment, or client connection.

### Template Configuration

Templates are defined in the `mcpTemplates` section of your configuration:

::: v-pre

```json
{
  "mcpTemplates": {
    "project-filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "{{project.path}}"],
      "tags": ["filesystem", "project"]
    },
    "conditional-server": {
      "command": "node",
      "args": ["{{project.path}}/server.js"],
      "env": {
        "NODE_ENV": "{{project.environment}}",
        "DEBUG": "{{#if (eq project.environment 'development')}}true{{else}}false{{/if}}"
      },
      "disabled": "{{#if (eq project.environment 'production')}}true{{else}}false{{/if}}"
    }
  }
}
```

:::

### Available Template Variables

Templates have access to four namespaces of context variables:

**Project Variables** (`project.*`):

- `project.path` - Absolute path to current project
- `project.name` - Project directory name
- `project.environment` - Environment name
- `project.git.branch` - Git branch name
- `project.custom.*` - Custom values from `.1mcprc` file

**User Variables** (`user.*`):

- `user.username` - System username
- `user.name` - User's full name
- `user.email` - User email address
- `user.home` - Home directory path

**Transport Variables** (`transport.*`):

- `transport.type` - Transport protocol (`http`, `sse`, `stdio`)
- `transport.client.name` - Client application name (`cursor`, `claude-code`)
- `transport.client.version` - Client version

### Template Syntax

1MCP uses [Handlebars](https://handlebarsjs.com/) for template rendering:

::: v-pre

```text
{{project.path}}                           <!-- Variable access -->
{{#if (eq project.environment 'production')}}  <!-- Conditionals -->
  production-value
{{else}}
  development-value
{{/if}}
{{#if (and condition1 condition2)}}        <!-- Logical operators -->
{{/if}}
```

:::

### Context Enrichment (.1mcprc)

Project-level context can be enriched with a `.1mcprc` file:

```json
{
  "preset": "my-team-preset",
  "tags": ["team-a", "backend"],
  "context": {
    "projectId": "myapp-backend",
    "environment": "development",
    "team": "platform",
    "custom": {
      "teamId": "team-a",
      "region": "us-west",
      "apiEndpoint": "https://dev-api.example.com"
    }
  }
}
```

Custom values are available as <span v-pre>`{{project.custom.*}}`</span> in templates.

### Template Settings

Control template processing behavior:

```json
{
  "templateSettings": {
    "validateOnReload": true,
    "failureMode": "graceful",
    "cacheContext": true
  }
}
```

| Setting            | Type                   | Description                                |
| ------------------ | ---------------------- | ------------------------------------------ |
| `validateOnReload` | boolean                | Validate templates when config is reloaded |
| `failureMode`      | `'strict'\|'graceful'` | How to handle template errors              |
| `cacheContext`     | boolean                | Cache rendered templates by context hash   |

For complete documentation on templates, see the [MCP Server Templates Guide](/guide/mcp-server-templates) and [Template Syntax Reference](/reference/mcp-templates/syntax).

---

## See Also

- **[Configuration Deep Dive](/guide/essentials/configuration)** - CLI flags and environment variables
- **[Serve Command Reference](/commands/serve)** - Command-line usage examples
- **[Security Guide](/reference/security)** - Security best practices for MCP servers
