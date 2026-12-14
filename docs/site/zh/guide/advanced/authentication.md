---
title: 身份验证指南 - OAuth 2.1 设置和管理
description: 在 1MCP 中配置 OAuth 2.1 身份验证。了解如何启用身份验证、管理 OAuth 仪表板并保护您的 MCP 服务器。
head:
  - ['meta', { name: 'keywords', content: 'OAuth 2.1 身份验证,OAuth 设置,OAuth 仪表板,安全性' }]
  - ['meta', { property: 'og:title', content: '1MCP OAuth 2.1 身份验证指南' }]
  - [
      'meta',
      {
        property: 'og:description',
        content: '为 1MCP 配置 OAuth 2.1 身份验证。使用行业标准身份验证保护您的 MCP 服务器。',
      },
    ]
---

# 身份验证

1MCP 代理使用基于 SDK 的动态方法进行 OAuth 2.1 身份验证。代理不使用静态配置文件，而是提供一组命令行标志和环境变量来配置身份验证，以及一个交互式仪表板来管理与后端服务的授权流程。

## 启用身份验证

要启用身份验证，请使用 `--enable-auth` 标志启动代理：

```bash
1mcp --config mcp.json --enable-auth
```

这会为 MCP 传输和 API 请求启用 OAuth 2.1 bearer 保护。它不会让每个 HTTP 路由都要求 bearer token：健康检查路由以及 OAuth 发现和授权端点会有意保持可访问，以便客户端和运维人员发现服务并完成 OAuth。

Admin Console 是独立的访问面。其浏览器路由使用 Admin Session 登录流程和会话 cookie；MCP/API bearer token 不是 Admin Console 会话，Admin Session 也不是 MCP bearer token。

## 受保护资源发现与令牌受众

1MCP 在 `/.well-known/oauth-protected-resource/mcp` 提供符合 RFC 9728 的受保护资源元数据（若 `--external-url` 包含路径前缀，则位于 `/.well-known/oauth-protected-resource<basePath>/mcp`）。未认证的 `/mcp` 请求会返回 `WWW-Authenticate` 质询，其 `resource_metadata` 指向该端点，且元数据中的 `resource` 为规范化后的 `/mcp` 端点 URL（例如 `https://example.com/mcp` 或 `https://example.com/tenant/mcp`，不包含重复斜杠）。

根路径元数据端点 `/.well-known/oauth-protected-resource`（以及带路径前缀外部 URL 对应的 `/.well-known/oauth-protected-resource<basePath>`）继续为 `/sse`、`/api/v1` 和旧版客户端保留。

`/mcp` 端点同时接受受众为 `/mcp` 元数据所公布的精确 `resource` 值，或根元数据所公布的精确根 `resource` 值（即 `new URL(<externalUrl>).href`）的访问令牌，以兼容既有授权；绑定到其他资源的令牌会被拒绝并返回 `401 Unauthorized`。

## 批准客户端访问

批准 MCP 客户端之前，先运行 `1mcp admin create` 创建管理员。公开的 `/authorize` 端点会跳转到 `/admin/oauth/authorize`，该页面要求有效的管理员会话。若页面提示登录，请在链接打开的标签页中登录 `/admin`，再刷新授权页面。批准和拒绝请求都必须携带当前会话的 CSRF 令牌。禁用管理界面或未创建管理员时，无法通过浏览器批准访问；MCP 访问令牌不能代替管理员会话。

浏览器同意页跳转支持已注册的回环回调（RFC 8252）以及已精确注册的非回环 `https:` 回调（例如 `https://antigravity.google/oauth-callback`）。同意页的 `Content-Security-Policy` `form-action` 指令允许 `'self'` 加上经过校验的回环源，或精确注册的非回环 HTTPS 回调路径。对于非回环回调，`http:` URL、未注册 URI、通配符主机、根路径（`/`）和末尾带斜杠的路径均不会加入 `form-action`，以避免浏览器策略超出已注册的回调路径。

本地 `1mcp auth login` 只有在验证所选本地运行时，并证明持有仅属主可读的凭据后，才能自动签发令牌。远程上下文需要显式提供令牌。详见 [auth 命令](/zh/commands/auth)。

## 刷新令牌轮换

只有请求 `refresh_token` 授权类型的已注册客户端才会收到刷新令牌。刷新令牌只能使用一次，每次成功交换都会轮换。每个令牌家族的生命周期固定为 30 天，并始终绑定到原始客户端和资源；后续请求只能保持或缩小原始作用域。

重复使用任何已消费的刷新令牌会撤销整个家族及其签发的所有访问令牌。因此，并发刷新只允许一次成功轮换；发生重放响应，或响应丢失后重试导致重放时，客户端必须重新授权。

## OAuth 管理仪表板

启用身份验证后，您可以使用 OAuth 管理仪表板来管理与后端服务的授权流程。该仪表板可在代理 URL 的 `/oauth` 端点处获得（例如，`http://localhost:3050/oauth`）。

该仪表板允许您：

- 查看所有后端服务的连接状态。
- 为需要授权的服务启动 OAuth 流程。
- 批准或拒绝授权请求。

以下是管理仪表板的预览：

![OAuth 管理仪表板](/images/auth-management.png)

当您启动授权流程时，系统将提示您批准或拒绝该请求：

![OAuth 授权应用程序](/images/oauth-authorize-application.png)

### 授权演练

1.  **导航到仪表板**：打开浏览器并转到 `http://localhost:3050/oauth`（或您的自定义 URL）。
2.  **识别待处理的服务**：查找任何状态为“等待 OAuth”的服务。
3.  **启动授权**：单击服务旁边的“授权”按钮。
4.  **授予同意**：您将被重定向到服务的授权页面。如有必要，请登录并授予所请求的权限。
5.  **在仪表板中批准**：返回 1MCP 仪表板，您将看到一个提示，要求批准连接。单击“批准”。
6.  **验证连接**：服务的状态现在应更改为“已连接”，其工具将对客户端可用。

## 基于标签的范围验证

代理支持基于标签的范围验证，允许您根据其标签控制对后端服务的访问。当客户端请求访问令牌时，它可以指定一组标签作为范围。获授标签的令牌可以访问至少匹配一个授权标签的服务。未获授标签时的访问规则见[安全参考](/zh/reference/security)。

要启用基于标签的范围验证，请使用 `--enable-scope-validation` 标志：

```bash
1mcp --config mcp.json --enable-auth --enable-scope-validation
```

## 配置

有关与身份验证相关的配置选项的完整列表，请参阅[配置文档](/guide/essentials/configuration)。
