---
title: Admin 命令
description: 管理 Runtime Target Context 的 CLI Admin 会话。
---

# Admin 命令

`admin` 管理本地 Admin 账户及 CLI Admin 会话。`bootstrap` 和 `reset-password` 通过配置选项选择本地 Runtime Scope。`login`、`status` 和 `logout` 必须使用 `--context`。Admin 凭据命令不支持 `--url`。

```bash
1mcp admin <subcommand> [options]
```

## bootstrap

```bash
1mcp admin bootstrap --username <name> --password <password> [--json]
```

为选定的本地 Runtime Scope 创建第一个 Admin Account。`--username` 和 `--password` 均为必填项。`--json` 默认值为 `false`。

## reset-password

```bash
1mcp admin reset-password --config-dir <运行时配置目录> --username <已有用户名> [--json]
```

拥有本地文件系统访问权限的操作者可恢复已有且未禁用的 Admin Account。通过 `--config-dir`、`--config` 或常规配置环境变量及默认值，选择与 `serve` 相同的 Runtime Scope。恢复会拒绝同时提供的 `config` 和 `config-dir` 选择器，包括继承的环境变量值。请先从当前终端清除 `ONE_MCP_CONFIG` 和 `ONE_MCP_CONFIG_DIR`，再显式传入一个选择器。先停止运行时、监督进程及自动重启服务。

在 POSIX 系统上，必须以启动服务的同一用户运行恢复命令，该用户也必须是 Admin 状态文件的所有者。如果两者不同，请停止操作。CLI 会在申请独占访问和替换状态文件之前检查文件所有权，但无法判断服务管理器将使用哪个用户。新的状态文件和 Linux 生命周期锁文件使用 `0600` 权限。恢复不会复制原有的组权限或文件 ACL。

在 Windows 上，恢复会在写入凭据前验证空的替换文件是否保留了原文件所有者和自主访问控制列表（DACL），并在替换前再次检查。如无法保留这些权限，恢复会拒绝修改。

恢复操作独占运行时和 Admin 写入锁；发现活动所有者或无法确认所有权时会安全拒绝。

在不回显的终端提示中输入新密码两次（至少 12 个字符）。即使使用 `--json` 也需要交互式终端。不支持密码参数、管道输入、`--url` 或任何 `--context` 值。取消、密码不一致或密码无效均不会更改凭据。恢复不接受与当前密码相同的新密码，拒绝时不会更改凭据或会话。此限制仅适用于恢复操作。恢复不会创建、替换或重新启用缺失、未知、已禁用或不可读的账户。

成功重置后，账户标识与角色、其他账户、其他 Runtime Scope 以及 OAuth 凭据保持不变。该账户所有已有浏览器及 CLI Admin Session 均被撤销。重启运行时后使用新密码登录；旧密码和旧会话将失效。参阅[操作者恢复流程](/zh/guide/advanced/cloud-deployment#recover-local-admin-access)，其中包含 Windows PowerShell 步骤。

仅在 `1mcp admin reset-password --help` 列出此命令的构建中可用。0.40.4 和 0.41.0 版本未提供此命令；恢复前请升级到包含此命令的发行版。Bootstrap 及修改 bootstrap 环境变量均无法重置已有账户。

## login

```bash
1mcp admin login --context <name> [--username <name>] [--password <password>] [--json]
```

为具名 context 创建 CLI Admin 会话。`--json` 默认值为 `false`。

在交互式终端中，省略的凭据可以通过提示输入。使用 `--json` 或 stdin 为非交互式时，`--username` 和 `--password` 均为必填项。

## status

```bash
1mcp admin status --context <name> [--json]
```

显示已保存的 Admin 会话状态。`--json` 默认值为 `false`。

## logout

```bash
1mcp admin logout --context <name> [--forget] [--json]
1mcp admin logout --context local --all-local [--json]
```

撤销 CLI Admin 会话。`--forget` 仅清除本地会话引用，不确认远程撤销。`--all-local` 清除所有本地 Admin 会话引用，且必须使用 `--context local`。三个标志默认均为 `false`。

## 示例

```bash
1mcp target add prod https://mcp.example.com/mcp --use
1mcp admin login --context prod --username operator
1mcp admin status --context prod
```

另请参阅 [Runtime Target Context 命令](/zh/commands/target)。
