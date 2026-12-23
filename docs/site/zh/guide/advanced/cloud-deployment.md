---
title: 使用 Caddy 进行云端部署
description: 在 Caddy 后面运行 1MCP，通过 HTTPS 提供 Admin Console 和本地 CLI Runtime Target 访问。
head:
  - ['meta', { name: 'keywords', content: '1MCP 云端部署,Caddy,Admin Console,Runtime Target,HTTPS' }]
  - ['meta', { property: 'og:title', content: '使用 Caddy 部署 1MCP 云端运行时' }]
  - ['meta', { property: 'og:description', content: '用 Caddy 提供公开 HTTPS，让 1mcp serve 保持在 TLS 终止之外。' }]
---

# 使用 Caddy 进行云端部署

当你要在云主机上运行一个远程 `1mcp serve`，并且需要安全的浏览器 Admin Console 与本地 CLI 访问时，使用本页。

Caddy 是第一条推荐的公开 HTTPS 反向代理路径。公开流量通过 HTTPS 到达 1MCP，`1mcp serve 不在第一版设计中终止 TLS`。Caddy 负责证书和 TLS 终止，然后把普通 HTTP 转发到 loopback 或私有网卡上的运行时。

## 部署形态

```text
浏览器或本地 CLI
  -> https://mcp.example.com
  -> Caddy TLS 终止
  -> http://127.0.0.1:3050
  -> 1mcp serve
```

如果 Caddy 与 1MCP 在同一台主机上，把 `1mcp serve` 绑定到 `127.0.0.1`。如果 Caddy 在另一台主机上，把 1MCP 绑定到私有网卡，并用安全组或防火墙限制只有代理可以访问。

## 1MCP 运行时配置

把 MCP server 定义放在 `mcp.json`：

```json
{
  "$schema": "https://docs.1mcp.app/schemas/v1.0.0/mcp-config.json",
  "mcpServers": {}
}
```

在同级的 `config.toml` 应用配置中启用 Admin Console 和 CLI Admin Adapter：

```toml
[admin]
enabled = true
```

在 loopback 上启动运行时，并声明公开 URL 与 Caddy 信任边界：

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

`externalUrl` 必须是用户和本地 CLI 访问的公开 HTTPS origin。它用于公开 URL、Runtime Identity、OAuth 回调和安全 cookie 判断。

`trustProxy` 告诉 1MCP 哪些代理头可以代表原始协议和客户端地址。同机 Caddy 使用 `loopback`。如果 Caddy 通过私有网络访问 1MCP，使用明确的私有 CIDR，例如 `10.0.0.0/8`。除非已禁止所有绕过受信任代理的直连访问，否则不要使用 `true`。

当 `externalUrl` 是 HTTPS 时，Admin Console cookie 会带上 `Secure`。只要运行时通过受信任代理头看到原始请求是 HTTPS，浏览器 Admin Session 就能在 Caddy 后正常工作，而不需要让 `1mcp serve` 自己终止 TLS。

## Caddyfile

```caddyfile
mcp.example.com {
  encode zstd gzip

  reverse_proxy 127.0.0.1:3050
}
```

Caddy 会为公开主机名申请和续期证书。如果 1MCP 绑定到非 loopback 地址，确保公网不能直接访问 `3050` 端口。

## 暴露前先创建 Admin Account

在配置公开 DNS 或开放防火墙之前，先创建第一个 Admin Account。在运行时主机上，用与 `serve` 相同的 `--config` 或 `--config-dir` 选择本地 Runtime Scope，然后执行 bootstrap：

```bash
1mcp admin bootstrap \
  --config /etc/1mcp/mcp.json \
  --username operator \
  --password 'use-a-long-random-password'
```

无人值守启动时，只在第一次启动使用环境变量 bootstrap：

```bash
ONE_MCP_ADMIN_USERNAME=operator \
ONE_MCP_ADMIN_PASSWORD='use-a-long-random-password' \
1mcp serve --config /etc/1mcp/mcp.json --host 127.0.0.1 --port 3050
```

两种 bootstrap 路径都只会在没有任何 Admin Account 时创建第一个账号。首次启动成功后，从服务环境中移除密码。

## 恢复本地 Admin 访问权限 {#recover-local-admin-access}

当已有 Admin Account 的密码丢失，且你拥有运行时实际配置目录的本地写入权限时，可使用此流程。先检查 `1mcp admin reset-password --help`；0.40.4 和 0.41.0 没有此恢复命令，请升级到包含它的发行版。`admin bootstrap` 仅创建首个账户；修改 `ONE_MCP_ADMIN_USERNAME` / `ONE_MCP_ADMIN_PASSWORD` 不会改变已有凭据。

**POSIX 前提条件。** 从原服务配置确认实际运行服务的用户。确认该用户拥有所选目录中的 Admin 状态文件，并以同一用户执行恢复。如果文件所有者不同，或者服务依赖组权限或 ACL 访问其他用户的文件，请先停止操作，由服务管理员核对并修正所有权。CLI 只能验证文件所有者。其他用户即使在密码提示时取消，也可能已创建仅该用户可访问的 Linux 生命周期锁文件。替换后的状态文件使用 `0600` 权限，不保留组权限或文件 ACL。

1. 从服务的启动命令或环境中查明实际配置目录。使用 `--config` 文件的父目录，或 `--config-dir` / `ONE_MCP_CONFIG_DIR` 的值。Windows 服务账户的默认目录可能不同于交互式账户，请勿根据自己的主目录猜测。确定目录后，请从当前终端清除 `ONE_MCP_CONFIG` 和 `ONE_MCP_CONFIG_DIR`，再显式传入一个选择器。恢复会拒绝同时存在的两个选择器（包括继承的值），避免修改非预期作用域。
2. 禁用计划恢复和自动重启，再停止该目录对应的服务、监督进程或前台运行时。CLI 管理的后台运行时使用 `1mcp serve --config-dir <目录> --stop`；操作系统服务使用其服务管理器。
3. 在本地交互式终端运行 `1mcp admin reset-password --config-dir <目录> --username <已有用户名>`。输入并确认至少 12 个字符且不同于当前密码的新密码。重复使用当前密码会被拒绝，凭据及会话均不会更改。提示不会回显密码；请勿通过参数或管道传入。此命令不需要旧密码或 Admin Session。
4. 通过原服务管理器重启运行时，并恢复预期的自动重启策略。使用新密码登录 `/admin`，或对指向该运行时的目标运行 `1mcp admin login --context <名称> --username <已有用户名>`。旧密码和该账户所有已有浏览器及 CLI Admin Session 应均失效。

### Windows PowerShell

将下方服务名、目录、账户和目标名替换为服务实际配置的值。请以预期的服务用户运行 PowerShell，并具有安装所需的文件系统及服务权限。恢复会在发布前保留并验证替换文件的所有者和 DACL。如果无法读取、保留或验证所有者或 ACL，恢复会拒绝替换状态，不会扩大权限，也不要求修改现有目录的 ACL。如果运行时由计划任务启动，请先禁用该任务，恢复后再重新启用。

```powershell
# 查看服务启动命令；同时检查服务的环境或包装程序配置。
Get-CimInstance Win32_Service -Filter "Name='OneMCP'" | Select-Object Name, PathName, StartName
$RuntimeConfigDir = 'C:\ProgramData\1mcp'
Remove-Item Env:ONE_MCP_CONFIG, Env:ONE_MCP_CONFIG_DIR -ErrorAction SilentlyContinue
Stop-Service -Name 'OneMCP'
# CLI 管理的后台安装改用：1mcp serve --config-dir $RuntimeConfigDir --stop
1mcp admin reset-password --config-dir $RuntimeConfigDir --username operator
if ($LASTEXITCODE -ne 0) { throw '恢复失败；重启前请先解决报告的错误' }
Start-Service -Name 'OneMCP'
1mcp admin login --context local --config-dir $RuntimeConfigDir --username operator
1mcp admin status --context local --config-dir $RuntimeConfigDir
```

恢复不接受远程 URL 或命名 context（包括 `local`）；只有后续登录使用 context。生命周期元数据表明运行中或不可读、写入锁不可用、账户状态不可读、用户名未知或账户已禁用时，恢复均会拒绝且不更改凭据。请检查目录和权限；对于陈旧的生命周期元数据，请使用受支持的运行时恢复流程，不要删除身份文件。恢复不会创建或重新启用账户，也不会修改 OAuth 凭据。

### 恢复中断与写入锁

恢复中断后，请保持自动重启禁用，并确认恢复进程已经退出。使用同一个支持恢复的二进制文件运行 `1mcp serve --config-dir <目录> --status`，它可以回收已确认死亡的恢复进程所持有的声明。只有状态显示作用域已停止后，才能重试恢复或启动服务。请在替换或降级恢复二进制文件之前完成此步骤，因为旧版本无法识别恢复声明类型。活动所有者或无法验证的所有者仍受保护。

损坏的 Admin 写入锁需要单独离线修复。请先停止使用该目录的所有运行时、监督进程及恢复 CLI，禁用其自动启动，并使用同版本的状态命令确认选定作用域已停止。同时检查服务管理器和进程列表。如果无法确认所有写入者均已停止，请勿移动任何锁。

确认所有写入者已停止后，在选定配置目录的 `admin` 子目录中查找唯一的 `runtime-scope-admin-*.lock` 文件。如果存在多个匹配文件或无法确定目标，请停止并寻求操作者支持。将这个损坏的锁文件移至活动目录之外的私有备份位置，并保留其内容。不要删除运行时身份、Admin 状态或 OAuth 文件。保持运行时停止，以预期的服务用户重新执行 `1mcp admin reset-password --config-dir <目录> --username <已有用户名>`，并确认恢复成功。然后重启运行时，在交互式终端运行 `1mcp admin login --context <名称> --username <已有用户名>`，并按提示输入新密码。确认登录成功且没有出现 “Admin login succeeded, but mutation commands are currently unavailable” 警告后，再恢复自动启动。写入者仍活动时移动锁是不安全的。

## Admin Session 与 OAuth 的区别

Admin Session 授权与 OAuth/client-token 授权彼此独立。

Admin Session 保护 `/admin`、`/admin/api`、`/admin/cli/v1`、`1mcp admin login`，以及 `1mcp mcp enable --context prod` 这类运行时后台管理变更。Admin Session 表示操作者可以管理该运行时。

OAuth 和 client-token 授权保护 MCP 协议客户端以及 OAuth 协议端点。放在 Caddy 后面后，OAuth 协议端点保持不变。有效的 OAuth 客户端 token 不会授予 Admin Console 权限，Admin Session 也不会替代 MCP 客户端的 OAuth 授权。

## 本地 CLI Target 设置

在你的工作站上，把远程运行时加入一个命名 Runtime Target Context。URL 使用 Caddy 提供的公开 HTTPS 地址：

```bash
1mcp target add prod https://mcp.example.com/mcp --use
1mcp target verify prod
```

`target add` 和 `target verify` 会读取 Runtime Identity endpoint，并把本地上下文绑定到运行时的 `runtimeScopeId`。如果之后运行时报告不同身份，1MCP 会在发送 OAuth token 或 Admin Session reference 前失败关闭。

使用公开 CA 证书时不需要额外 TLS 参数。如果使用私有 CA，把 CA bundle 绑定到目标：

```bash
1mcp target add prod https://mcp.example.com/mcp --ca-file /path/to/org-ca.pem --use
1mcp target verify prod
```

生产环境避免使用 `--insecure-skip-verify`。如果必须导入或测试不安全 TLS 元数据，应保持临时状态，并在首次使用前显式确认。

身份验证通过后，为命名上下文建立 CLI Admin Session：

```bash
1mcp admin login --context prod --username operator
1mcp admin status --context prod
```

之后运行时后台管理命令就可以使用远程上下文：

```bash
1mcp mcp disable filesystem --context prod --json
1mcp mcp enable filesystem --context prod --json
```

## 暴露前检查清单

- 公开 DNS 只指向 Caddy。
- Caddy 将公开 HTTP 重定向到 HTTPS。
- `1mcp serve` 监听 `127.0.0.1` 或私有网卡，而不是公网网卡。
- `externalUrl` 是公开 HTTPS origin。
- `trustProxy` 与真实代理边界一致。
- 开放公网访问前，第一个 Admin Account 已存在。
- 本地 CLI target 使用 HTTPS，并通过 Runtime Identity 验证。
