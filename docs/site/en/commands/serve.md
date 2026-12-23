---
title: Serve Command
description: Start the main 1MCP runtime with 1mcp serve and use it for CLI mode, direct HTTP MCP clients, and template-aware runtime behavior.
head:
  - ['meta', { name: 'keywords', content: '1MCP serve,runtime,CLI mode,direct MCP,async loading,lazy loading' }]
  - ['meta', { property: 'og:title', content: '1MCP Serve Command Reference' }]
  - [
      'meta',
      {
        property: 'og:description',
        content: 'Run the main 1MCP runtime with 1mcp serve and connect to it through CLI mode or direct HTTP MCP clients.',
      },
    ]
---

# Serve Command

`1mcp serve` starts the main 1MCP runtime.

It is the process that aggregates your configured MCP servers, exposes the HTTP MCP surface, initializes presets and instruction aggregation, and resolves template servers when client or session context becomes available.

## Synopsis

```bash
1mcp serve [options]
1mcp [options]
```

`serve` is the default command.

## When to Use `serve`

Use `serve` whenever you want to:

- run the aggregated 1MCP runtime
- power CLI mode for agents
- expose a direct HTTP MCP endpoint to MCP-native clients
- provide a runtime for `1mcp proxy` to bridge stdio-compatible clients with project context

CLI mode depends on a running `serve` instance.

## Current Mental Model

`serve` is not just a transport switch. It is the main runtime process.

- Static servers are created from startup configuration.
- Template servers are created later per client or session.
- Async loading can start HTTP availability before all servers finish loading.
- Lazy loading can keep server exposure narrower until needed.
- Instruction aggregation and preset notifications are initialized inside this runtime.

For runtime-wide configuration details, see the **[Configuration Guide](/guide/essentials/configuration)**.

## Common Options

### Configuration

- **`--config, -c <path>`**: Specify a configuration file.
- **`--config-dir, -d <path>`**: Specify the config directory.

### HTTP runtime

- **`--port, -P <port>`**: Change the HTTP port. Default: `3050`.
- **`--host, -H <host>`**: Change the bind host. Default: `localhost`.
- **`--external-url <url>`**: Set the external base URL, usually for auth-related flows.
- **`--http-body-limit <size>`**: Max request body size accepted by the HTTP endpoint. Default: `100kb`.

### Filtering and presets

- **`--filter, -f <expression>`**: Filter exposed servers with simple comma-separated tags or advanced boolean expressions.

### Security

- **`--enable-auth`**: Enable OAuth-backed auth on the runtime.
- **`--allow-unauthenticated-network`**: Explicitly acknowledge unauthenticated HTTP exposure when binding to a non-loopback host. Required only when authentication is disabled; use `--enable-auth` or bind to loopback to avoid the acknowledgement. This setting is also available as `ONE_MCP_ALLOW_UNAUTHENTICATED_NETWORK=true`.
- **`--enable-enhanced-security`**: Enable additional security middleware.
- **`--trust-proxy <config>`**: Configure trusted reverse-proxy behavior.
- **`--template-context-trust <verified|disabled|legacy>`**: Control whether request context may render template servers. Default: `verified`.
- **`--confirm-untrusted-template-context`**: Required with `legacy` when binding HTTP to a non-loopback host.

`verified` preserves zero-configuration template rendering for first-party local `run`, `inspect`, `wait`, and `proxy` clients. Unsigned remote or third-party clients still connect and use static servers, but their context cannot affect template `command`, `args`, `cwd`, or `env`. `legacy` restores the historical unsigned behavior and should be a temporary compatibility mode.

HTTP starts without authentication are limited to loopback hosts by default. For an intentional unauthenticated network deployment, including one protected by a reverse proxy, pass `--allow-unauthenticated-network` (or set `ONE_MCP_ALLOW_UNAUTHENTICATED_NETWORK=true`). The official Compose file binds its published port to host loopback.

### Runtime behavior

- **`--enable-async-loading`**: Start HTTP availability before all static servers finish loading.
- **`--enable-lazy-loading`**: Opt into meta-tool exposure for progressive tool discovery. Omit it for full direct exposure.
- **`--enable-config-reload`**: Enable config reload handling.
- **`--enable-session-persistence`**: Enable HTTP session persistence.

### Lifecycle

- **`--background`**: Start a persistent Background Runtime Supervisor and its HTTP Aggregated Runtime for the selected **Runtime Scope**, then return after generation-bound activation. Backend readiness is reported separately. HTTP only.
- **`--status`**: Report the state of the runtime in the selected **Runtime Scope**, then exit without starting a server.
- **`--stop`**: Stop the runtime in the selected **Runtime Scope**, then exit.
- **`--restart`**: Cooperatively replace a compatible background supervisor and worker in the selected **Runtime Scope** using the invoking installation. An empty scope starts a background runtime. After a crash or reboot, it also recovers a cooperative generation whose supervisor and recorded workers are confirmed absent. HTTP only.
- **`--drain-timeout <seconds>`**: Maximum time to let existing backend work finish before applying the deadline action; default `30`.
- **`--on-drain-timeout <restart|abort>`**: Default `restart`: stop the old runtime after the deadline, interrupting unfinished calls, then activate the replacement. Use `abort` to cancel replacement and resume the old runtime. Calls are never automatically replayed.

## Runtime Scope and Lifecycle

A **Runtime Scope** is a configuration directory. Runtime uniqueness is scoped to the config directory, not the whole machine: the default config directory is the default Runtime Scope, and an alternate `--config-dir` is a separate Runtime Scope that can run its own runtime.

Each Runtime Scope has one race-safe lifecycle owner. An ordinary foreground or background `serve` command exits non-zero if that scope is already owned, including while a background runtime is restarting or in `crash-loop`. Use `--restart` when replacement is intentional. Different configuration directories remain independent.

Foreground HTTP and deprecated foreground stdio starts participate in the same ownership rule, but remain unsupervised. Prefer `1mcp proxy` for stdio-compatible clients; background mode is HTTP-only.

### Cooperative background ownership

Compatible background runtimes authenticate a scope-local supervisor control channel. Normal background launch, client attachment, status, stop, and cooperative restart do not require `ps`, `sysctl`, or equivalent OS process inspection. The supervisor controls its own worker through a private parent/child channel. Persisted PIDs and scope metadata alone never authorize signalling or takeover.

Cooperative replacement requires a responsive, compatible supervisor. After a crash or reboot, explicit `serve --restart` can also recover matching cooperative ownership when its supervisor and every recorded worker are confirmed absent. Configuration validation precedes cleanup, and recovery rechecks the generation and process absence while holding the lifecycle stop lock. It starts from the current configuration files and CLI options; launch overrides held only by the exited supervisor cannot be restored. It does not adopt orphaned workers or reclaim ambiguous ownership. Live, incompatible, conflicting, or unverifiable owners retain their records and require explicit recovery through `serve --stop`, the original CLI, or the service manager. Foreground ownership and legacy recovery retain the process-identity rules below.

### Persistent volumes and legacy process identity

On Linux, lifecycle ownership uses kernel file locks; foreground and legacy recovery also use persisted process identity (boot ID, PID namespace, and process start time). The `flock` command must be available; the official Alpine-based Docker image includes it. The config directory must reside on storage that provides working, shared `flock` semantics. Missing locking support fails closed.

After a foreground Docker runtime is externally killed, a replacement container can reclaim its abandoned owner and stop records on the same persistent volume, even when both processes are PID 1. A different live container sharing that volume still holds the kernel lock and excludes a competing start. Changing the hostname alone never authorizes takeover.

The stable `runtime.owner.flock` and `runtime.stop.flock` files remain after shutdown. Their presence does not mean a lock is held. **Do not delete these files while any process may use the scope**: replacing their inodes would defeat coordination.

Foreground and legacy `server.pid`, ownership, and supervisor metadata record process birth evidence. Discovery and stop commands retain ambiguous metadata and refuse to signal an unverified process. Stop checks identity again before escalating from SIGTERM to SIGKILL.

Process-identity-based macOS records use the boot-session UUID and UTC process start time, so network-driven hostname changes do not block restart. Identity errors identify the affected PID and missing or mismatched evidence. Run lifecycle commands as the runtime user on the same host/container with process-inspection permissions. Legacy hostname records require a one-time verified stop through the original CLI or service manager if the hostname changed; the next start writes the current format. Do not delete metadata to bypass verification.

Legacy process-record compatibility is scheduled for removal in the next major release (1.0). Stop old runtimes before upgrading across that boundary; release notes and upgrade tests must cover this transition.

Compatibility and limits:

- **Upgrading a running legacy background runtime:** On Linux, explicit `serve --stop` can recover an old supervisor with a live worker when OS process evidence proves the exact ownership claim, parent relationship, user, execution context, and selected scope. Recovery checks the captured processes again before signals and cleanup, stops the supervisor first, and aborts if a different worker or owner appears. It does not rewrite old identity metadata. Legacy `serve --restart` requires guided migration; it does not take over the old owner. `serve --status` and client commands only provide recovery guidance.
- **Guided legacy recovery:** macOS and Windows, standalone old runtimes, supervisors without a verifiable live worker, conflicting modern identity, foreign execution contexts, or unavailable inspection receive guided recovery instead. Use the original CLI or service manager to stop the old runtime. Before removing abandoned `runtime.owner`, `runtime.stop`, `server.pid`, or `background-runtime.json`, independently verify that every runtime, supervisor, worker, and lifecycle command using that scope has stopped. Never delete these records merely because the recorded PID is absent locally. Stopping before upgrading remains the simplest upgrade procedure.
- **Persisted identity on other platforms:** macOS identity records use `ps` start time in UTC, with one-second precision. Legacy records without identity evidence require guided migration; this does not change normal restarts of runtimes with valid identity records. Windows identity records use PowerShell process start ticks. Missing tools, denied access, unsupported platforms, or mismatched execution contexts remain uncertain and fail closed. Linux file-lock recovery does not apply on these platforms.
- **Background containers:** An abandoned supervisor lock does not prove that its worker has exited. If a worker belongs to a different PID namespace and its death cannot be verified, background recovery remains blocked. Stop or verify the entire old container before manually recovering its metadata.
- **Coordination boundary:** This protects one scope on storage with reliable locking; it is not a distributed multi-host lifecycle service. Run stop/restart from the runtime's execution context. Identity checks precede ordinary numeric-PID signals, so a small check-to-signal race remains; macOS also has the start-time precision limit above. PID-file cleanup rechecks the recorded generation, but does not atomically compare-and-delete against a concurrent publisher.

### Start in the background

`1mcp serve --background` starts a persistent supervisor with one detached runtime worker and returns after the worker acknowledges activation of the intended generation and configuration, so scripts can continue:

```bash
1mcp serve --background
1mcp serve --background --config-dir ./config --port 3051
```

The command reports the activated version, supervisor and worker PIDs, ownership generation, configuration digest, URL, and backend loading summary, then exits `0`. Activation means the intended generation owns the scope, loaded the frozen configuration, and bound its endpoint. It does not mean every backend passes `/health/ready`.

```text
Runtime activated (version <installed-version>).
Background runtime started.
Supervisor PID: 48190
Runtime PID: 48213
Generation: <claim-id>
Configuration: <configuration-digest>
URL: http://localhost:3050/mcp
Backend health: <loading-summary>
```

Behavior:

- **HTTP only.** `--transport stdio` is rejected (stdio cannot be detached). `sse` is normalized to HTTP, and the runtime records `transport: http`.
- **Activation and loading.** Startup timing follows the configured loading mode. `--enable-async-loading` allows the HTTP endpoint to bind while upstream servers load. Backend loading failures remain separate from the activation acknowledgement.
- **Deterministic logs.** When no `--log-file` or `logging.file` is configured, background logs default to `<config-dir>/logs/server.log`.
- **Exclusive startup.** If the Runtime Scope is already owned, the command exits non-zero without spawning another runtime worker or binding a port. Simultaneous starts have exactly one winner. A separate `--config-dir` is a separate scope and can run independently.
- **Crash recovery.** Every unexpected worker exit consumes an attempt. The supervisor retries up to five times after 1, 2, 4, 8, and 16 seconds, reusing the original effective configuration, transport, host, port, logging, and startup options.
- **Stable reset.** The retry counter resets only after a replacement activates and stays alive for five minutes.
- **Health is observational.** A live worker that later fails readiness is reported as unreachable; it is not killed or restarted solely because of health.
- **Terminal failure.** After retry exhaustion, the supervisor stays resident in `crash-loop` without a worker. Use `--stop` before starting again if no worker is available to acknowledge a cooperative drain. Failed initial activation exits non-zero.
- **Orphan handling.** If the supervisor dies while its worker remains alive, new work is closed and ownership evidence remains. Use the original service manager or explicit verified recovery; a cooperative restart does not adopt or signal an orphan based on its recorded PID.
- **Stale ownership.** Cooperative startup requires an empty scope and never reclaims existing records. Resolve stale or ambiguous evidence through explicit recovery before starting.

### Check runtime status

`1mcp serve --status` discovers the runtime occupying the selected Runtime Scope and reports it:

```bash
1mcp serve --status
1mcp serve --status --config-dir ./config
```

A compatible background runtime is queried through its authenticated supervisor; readiness remains a separate HTTP probe. Legacy supervised reports include the supervisor and runtime PIDs, restart attempt, last exit, next retry, URL, start time, log file, and readiness:

```text
Runtime Scope: /home/me/.config/1mcp
Status: running
Supervisor PID: 48190
Runtime PID: 48213
Restart attempt: 0
Last exit: none
Next retry: none
URL: http://localhost:3050/mcp
Started: 2026-06-26T00:00:00.000Z
Log file: /home/me/.config/1mcp/logs/server.log
Process: alive
Readiness (/health/ready): ready
```

The exit code reflects the state, so scripts can branch on it:

- `0` — running and ready
- `3` — not running (the scope is empty, or a stale PID file pointing to a dead process was cleaned up)
- `4` — alive but not yet ready (the process is up but `/health/ready` is not passing, e.g. mid-startup)
- `5` — restarting after an unexpected worker exit
- `6` — `crash-loop` after automatic retries are exhausted
- `7` — orphaned (the supervisor is dead while its runtime worker remains alive)

Status does not restart or kill a process. Cooperative status does not clean lifecycle metadata. Legacy discovery may clean records only when it can independently establish that they are stale; unreachable or ambiguous ownership remains in place.

### Stop the runtime

`1mcp serve --stop` stops only the runtime in the selected Runtime Scope:

```bash
1mcp serve --stop
1mcp serve --stop --config-dir ./config
```

For a compatible background runtime, an authenticated request asks the supervisor to stop its worker and cancel pending retries. Ownership is released only after the tracked worker exits. This is a deliberate stop, not the reversible drain used by restart. An unreachable supervisor requires explicit recovery.

```text
Background runtime stopped.
```

Behavior:

- **Scope-isolated.** Only the runtime recorded for the selected Runtime Scope is signalled; a runtime in a different `--config-dir` is never touched.
- **No respawn.** A pending retry is cancelled before the worker is stopped, and ownership is released only after supervisor and worker termination.
- **Orphan recovery.** Cooperative control cannot stop an unreachable supervisor or adopt a surviving worker. Legacy recovery requires independent identity evidence; otherwise use the original service manager.
- **Clean when idle.** If nothing is running it reports so and exits `0`, removing stale metadata when it is safe to do so.

### Restart the runtime

`1mcp serve --restart` replaces a compatible background supervisor and worker with the installation that runs the command:

```bash
1mcp serve --restart
1mcp serve --restart --config-dir ./config --port 3051 --drain-timeout 60
```

Install the desired version through your package manager or binary deployment process first, then invoke that installation's `serve --restart`. The command does not download or install packages.

Behavior:

- **Preflight before interruption.** Authenticate the old supervisor, require compatible capabilities and explicit launch-input provenance, and strictly validate the current configuration with the invoking installation. Invalid configuration leaves the running generation untouched.
- **Frozen replacement configuration.** Explicit launch settings are preserved, including values equal to old defaults; explicitly supplied restart options override supported settings. Omitted values use the new installation's defaults. The replacement loads the validated snapshot, and hot reload resumes after activation.
- **Reversible drain.** Close admission to new backend work and configuration mutations while existing operations finish. New work receives a retryable draining error; interaction replies, progress, and cancellation remain available. Idle sessions do not block the drain.
- **Listener activation.** Cooperative background startup accepts clients before backend loading finishes, even with `--enable-async-loading=false`. The explicit setting and notification policy remain preserved; foreground startup is unchanged. Backend loading remains visible at `/health/mcp`.
- **Bounded drain.** The default deadline is 30 seconds (`--drain-timeout`). On expiry, the CLI reports the last observed unresolved request count, warns about interrupted calls, and asks the authenticated supervisor to stop. `--on-drain-timeout abort` instead cancels replacement and resumes admission. The deadline policy applies only to this invocation. If the coordinator disappears before requesting retirement, the supervisor resumes admission at expiry; repeating preparation does not extend the deadline.
- **Exclusive activation.** After commit, retire the old worker and supervisor before the replacement claims the scope. A competing owner or incomplete retirement blocks activation. A successful report confirms the new generation and configuration digest, with backend health reported separately.
- **Interruption is expected.** Sessions and connections may disconnect. Tool calls are never automatically replayed. If activation fails after the old runtime retires, the command reports failure and does not roll back automatically; fix the cause and retry.
- **Compatibility and recovery.** After an unclean shutdown, `--restart` recovers a matching cooperative generation only when its supervisor and recorded workers are confirmed absent, then launches from current files and invocation options. No separate `--stop` is required in that case. A live or unverifiable owner is retained and receives scoped recovery guidance. Incompatible live runtimes require the original CLI or service manager. An empty scope starts normally; `--transport stdio` remains unsupported.

### Drain timeout and recovery

Use a longer grace period for slow calls, or keep the old runtime if they do not finish:

```bash
1mcp serve --restart --drain-timeout 120
1mcp serve --restart --drain-timeout 120 --on-drain-timeout abort
```

A timed-out or disconnected backend call may remain tracked until its terminal reply arrives. Increasing the grace period cannot resolve a call that never replies. With the default policy, restart proceeds after the deadline:

```text
Drain deadline reached after 30s; 2 requests remain unresolved.
Restarting now. Unfinished calls may be interrupted and will not be replayed.
```

The deadline starts retirement; it is not a promise that replacement activation completes within 30 seconds. The CLI waits up to another 30 seconds to confirm that the old owner has retired. Compatible older supervisors may briefly resume admission between deadline expiry and the stop request.

If retirement cannot be confirmed, the replacement is not started. The error supplies a scoped `--status` command and explicit stop/retry guidance. If activation fails after retirement, the old runtime has already stopped; inspect status, fix the reported cause, and rerun `--restart`. Preserve the original configuration overrides when retrying. For a custom scope, use the same `--config-dir` throughout:

```bash
1mcp serve --config-dir ./config --status
# If the old runtime is still running and deliberate interruption is acceptable:
1mcp serve --config-dir ./config --stop
# After confirmed stop, or after correcting a replacement activation failure:
1mcp serve --config-dir ./config --restart
```

If control is unreachable, use the original service manager; do not delete ownership records. An interrupted call may already have performed external work, so check its outcome before retrying it.

## Examples

### Start the runtime

```bash
1mcp serve
```

### Agent workflow against a running runtime

```bash
# shell 1
1mcp serve

# shell 2
1mcp instructions
1mcp inspect context7
1mcp inspect context7/query-docs
1mcp run context7/query-docs --args '{"libraryId":"/mongodb/docs","query":"aggregation pipeline"}'
```

### Start with a specific config

```bash
1mcp serve --config ./mcp.json
1mcp serve --config-dir ./config
```

### Start with lazy loading

```bash
1mcp serve --enable-lazy-loading
```

### Start with filtered server exposure

```bash
1mcp serve --filter "web,api"
1mcp serve --filter "(web OR api) AND production"
```

### Start a runtime for direct HTTP MCP clients

```bash
1mcp serve --host 0.0.0.0 --port 3051
```

Then point an MCP-native client at:

```text
http://127.0.0.1:3051/mcp?app=cursor
```

### Start with auth

```bash
1mcp serve --enable-auth --external-url https://mcp.example.com
```

Use this when the client can authenticate against the HTTP runtime. Do not assume stdio clients that cannot complete HTTP auth will work through `proxy` in this configuration.

## Related Commands

- **`1mcp cli-setup --codex`**
- **`1mcp cli-setup --claude --scope repo --repo-root .`**
- **`1mcp instructions`**
- **`1mcp inspect <server>`**
- **`1mcp inspect <server>/<tool>`**
- **`1mcp run <server>/<tool> --args '<json>'`**
- **`1mcp proxy`**

## See Also

- **[CLI Mode Guide](/guide/integrations/cli-mode)**
- **[Proxy Command](/commands/proxy)**
- **[Cloud Deployment with Caddy](/guide/advanced/cloud-deployment)**
- **[Architecture](/reference/architecture)**
- **[Configuration Guide](/guide/essentials/configuration)**

## Backend loss and recovery

Direct `serve --transport stdio` remains deprecated. For stdio-compatible clients, run an HTTP Aggregated Runtime and use the proxy as the client command:

```bash
# Runtime terminal
1mcp serve --transport http --config mcp.json --host 127.0.0.1 --port 3050
# Client command (separate process)
1mcp proxy --url http://127.0.0.1:3050/mcp
```

When a backend exits, ordinary client connections remain responsive: ping and healthy backends continue working, while unavailable tools, resources, and prompts leave the catalog. In-flight requests use the existing bounded failure policy and are not replayed. If configured supervision successfully initializes a replacement backend, its capabilities and catalog change notifications become available on the existing client connection. List-change delivery follows the existing notification settings and visibility policy.

Resource subscriptions for the failed backend are lost; healthy backend watches remain active. After recovery, clients must explicitly subscribe again. There is no automatic resubscription or replay of missed events. Explicit modern subscription filters still fail closed when their acknowledged coverage is lost.

## Legacy-only inbound HTTP compatibility

`--inbound-http-era <dual|legacy-only>` controls the protocol eras offered by this runtime's HTTP MCP endpoint. The default is `dual`. Use `legacy-only` for stateful legacy backends that return process-local handles:

```bash
1mcp serve --inbound-http-era legacy-only
```

The equivalent environment variable is `ONE_MCP_INBOUND_HTTP_ERA=legacy-only`. In `config.toml`, set the top-level key `inboundHttpEra = "legacy-only"`. Explicit CLI flags override environment variables, which override persisted configuration. Restart the runtime to apply a change. An invalid persisted `inboundHttpEra` prevents startup, even when a CLI or environment override is supplied, so valid authentication settings cannot be discarded.

This is endpoint-wide: automatic SDK negotiation falls back to retained legacy sessions, and modern-pinned clients receive an unsupported-protocol-version error. Modern inbound features are unavailable to every client of that endpoint. Authentication and unrelated failures retain their normal errors. Each upstream's outbound `protocolVersion` remains independent, including modern outbound support.

To limit the tradeoff to one client, pin that client's inbound connection to legacy instead. With `@modelcontextprotocol/client`, use:

```ts
const client = new Client({ name: 'my-client', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } });
```

Modern-to-legacy backend state continuity remains unresolved. Modern calls may use a new private legacy peer per operation to preserve interaction isolation, so a handle returned by one call may be unavailable to the next. Legacy-only mode uses the existing retained legacy path; it does not add persistent modern affinity or share private interaction state between callers.

## HTTP request body limit

`--http-body-limit <size>` sets how large a request body the HTTP endpoint accepts. The default is `100kb`, which is the parser default and rejects large JSON-RPC payloads such as base64-encoded images or big tool arguments. Oversized bodies currently fail with an HTTP 500 response; the error handler does not yet map the parser's 413 status.

```bash
1mcp serve --http-body-limit 25mb
```

Accepts a byte count (`26214400`) or a size string (`100kb`, `25mb`, `1gb`). The equivalent environment variable is `ONE_MCP_HTTP_BODY_LIMIT=25mb`; in `config.toml`, set the top-level key `httpBodyLimit = "25mb"`. Explicit CLI flags override environment variables, which override persisted configuration, and a change requires a runtime restart.

The limit applies to every route of the HTTP endpoint, both JSON and form-encoded bodies. Raise it deliberately: it caps how much memory a single request can consume, so a very large value widens the impact of an unauthenticated or misbehaving client.

## Capability catalog freshness

Warm tool calls reuse complete backend inventories and admitted schemas. Visibility, project/session selection, disabled tools, authorization, preparation and argument validation still run for each call. Backend replacement, configuration and catalog notifications invalidate reuse; a lost notification stream invalidates it immediately, even while the backend stays connected. Recovery must negotiate coverage and refresh the inventory before reliable reuse resumes.

For backends without reliable notifications, `--catalog-max-age-ms <milliseconds>` limits inventory age to **30000 ms** by default. Cache hits do not extend that age. Set `0` to disable invocation reuse for those backends, or an integer up to `3600000` to reduce discovery work at the cost of a longer window before unannounced changes are noticed. Backends with reliable notifications use event-driven invalidation.

```bash
1mcp serve --catalog-max-age-ms 10000
```

The environment variable is `ONE_MCP_CATALOG_MAX_AGE_MS`; the top-level `config.toml` key is `catalogMaxAgeMs = 10000`. CLI flags override environment values, then persisted configuration. Negative, fractional, nonnumeric and values above `3600000` are rejected; invalid persisted values prevent startup. Restart the runtime after changing the setting.

A fresh first-page capability listing or an explicit capability refresh bypasses inventory reuse and retries incomplete discovery. Existing pagination cursors retain their captured walk and ordinary staleness checks. Partial listings and failed schema admissions are never treated as complete reusable snapshots.
