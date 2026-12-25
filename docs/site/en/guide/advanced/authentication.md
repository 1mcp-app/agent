---
title: Authentication Guide - OAuth 2.1 Setup and Management
description: Configure OAuth 2.1 authentication in 1MCP. Learn how to enable authentication, manage the OAuth dashboard, and secure your MCP servers.
head:
  - ['meta', { name: 'keywords', content: 'OAuth 2.1 authentication,OAuth setup,OAuth dashboard,security' }]
  - ['meta', { property: 'og:title', content: '1MCP OAuth 2.1 Authentication Guide' }]
  - [
      'meta',
      {
        property: 'og:description',
        content: 'Configure OAuth 2.1 authentication for 1MCP. Secure your MCP servers with industry-standard authentication.',
      },
    ]
---

# Authentication

The 1MCP Agent uses a dynamic, SDK-based approach to OAuth 2.1 authentication. Instead of a static configuration file, the agent provides a set of command-line flags and environment variables to configure authentication, and an interactive dashboard to manage the authorization flow with backend services.

## Enabling Authentication

To enable authentication, start the agent with the `--enable-auth` flag:

```bash
1mcp --config mcp.json --enable-auth
```

This enables OAuth 2.1 bearer protection for MCP transport and API requests. It does not make every HTTP route require a bearer token: health routes and OAuth discovery/authorization endpoints remain intentionally reachable so clients and operators can discover the service and complete OAuth.

The Admin Console is a separate surface. Its browser routes use the Admin Session sign-in flow and session cookie; an MCP/API bearer token is not an Admin Console session, and an Admin Session is not an MCP bearer token.

## Protected Resource Discovery and Token Audience

1MCP serves RFC 9728 Protected Resource Metadata at `/.well-known/oauth-protected-resource/mcp` (or `/.well-known/oauth-protected-resource<basePath>/mcp` when `--external-url` includes a path prefix). Unauthorized requests to `/mcp` return a `WWW-Authenticate` challenge whose `resource_metadata` URL points to that endpoint, and the metadata advertises the canonical `/mcp` endpoint URL as `resource` (for example, `https://example.com/mcp` or `https://example.com/tenant/mcp`, without duplicate slashes).

The root metadata endpoint at `/.well-known/oauth-protected-resource` (plus `/.well-known/oauth-protected-resource<basePath>` for path-bearing external URLs) remains available for `/sse`, `/api/v1`, and legacy clients.

On `/mcp`, 1MCP accepts access tokens issued for the exact `resource` advertised by the `/mcp` metadata or for the exact root `resource` advertised by root metadata (`new URL(<externalUrl>).href`). Tokens bound to any other resource fail with `401 Unauthorized`.

## Approving client access

Create an administrator with `1mcp admin create` before approving MCP clients. The public `/authorize` endpoint redirects to `/admin/oauth/authorize`, where an active Admin Session is required. If prompted, sign in at `/admin` in the linked tab, then reload the consent page. Approval and denial require the session's CSRF token. Disabling Admin or leaving it without an account prevents browser approval; an MCP bearer token cannot substitute for an Admin Session.

Browser consent redirects support registered loopback callbacks (RFC 8252) and exact-path registered non-loopback `https:` callbacks (for example, `https://antigravity.google/oauth-callback`). The consent page's `Content-Security-Policy` `form-action` directive allows `'self'` plus either the validated loopback origin or the exact registered non-loopback HTTPS callback path. For non-loopback callbacks, `http:` URLs, unregistered URIs, wildcard hosts, root paths (`/`), and trailing-slash paths are excluded from `form-action` so the browser policy never broadens beyond the registered callback path.

Local `1mcp auth login` can issue a token automatically only after verifying the selected local runtime and proving possession of its owner-only credentials. Remote contexts require an explicit token. See [auth commands](/commands/auth).

## Refresh Token Rotation

Registered clients receive a refresh token only when they request the `refresh_token` grant. Refresh tokens are single-use and rotate on every successful exchange. Each family has a fixed 30-day lifetime, remains bound to its original client and resource, and permits only equal or narrower scopes.

Reusing any consumed refresh token revokes the entire family and every access token issued from it. Concurrent refreshes therefore allow exactly one successful rotation; clients must reauthorize after a replay response or a lost response that causes a retry.

## OAuth Management Dashboard

Manage upstream OAuth in the Admin Console at `/admin/oauth`. These credentials are shared by the Runtime Scope, so only an operator with an active Admin Session can start or restart authorization. The console includes the session's CSRF token with each action. An MCP client token cannot approve these actions.

### Authorization Walkthrough

1. Open `/admin/oauth` and sign in with an Admin Account. If the Admin Console is disabled, browser authorization is unavailable.
2. Find the backend and select **Authorize** to continue a pending authorization or **Restart** to begin again. Restart can interrupt the backend connection.
3. Follow the provider's instructions to grant access. When you return to the console, check that the backend is connected.

### Migrating legacy links and forms

Before switching to the Admin Console, check the backend names in `mcpServers`. The console accepts service IDs up to 256 characters long with at least one non-whitespace character. If a name falls outside those limits, choose a short, unique name, update references to it, and reload the configuration. Update the registered callback URL to use the new name. You may need to authorize the backend again.

- Replace bookmarks to `/oauth` or `/oauth/authorize/:serverName` with `/admin/oauth`. The old links only open the console. Even if you are signed in, you must select an action.
- Remove forms or scripts that send `POST /oauth/restart/:serverName`. The endpoint returns `410 Gone` without redirecting. Open the console and select **Restart** instead.
- For unchanged names, keep the provider's registered callback at `/oauth/callback/:serverName`. The separate `/authorize` flow for MCP clients is unchanged.

## Tag-Based Scope Validation

The agent supports tag-based scope validation, which allows you to control access to backend services based on their tags. When a client requests an access token, it can specify a set of tags as scopes. A token with granted tags can access services that match at least one of those tags. See the [security reference](/reference/security) for the empty-grant rule.

To enable tag-based scope validation, use the `--enable-scope-validation` flag:

```bash
1mcp --config mcp.json --enable-auth --enable-scope-validation
```

## Configuration

For a complete list of authentication-related configuration options, see the [Configuration documentation](/guide/essentials/configuration).
