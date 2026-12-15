<!-- 译自 README.md @ ea4980d；如有出入，以英文版为准。 -->
<!-- Translated from README.md @ ea4980d. The English README is authoritative. -->

# Swarm Map

[English](README.md) | **简体中文** | [繁體中文](README.zh-TW.md)

<img src="docs/images/swarm-map-banner.png" alt="Swarm Map: multiplayer AI for the cyborg era" width="1280" />

Swarm Map 是一个自托管的控制台，用来为一个团队运行一支聊天智能体队伍。
你部署智能体，给它们配上密钥和模型，把它们接进聊天室，并决定每个智能体听谁的话。
它面向这样的人：为不止一个人运行不止一个智能体，并希望所有规则集中在一处。

它曾名为 Hermes Swarm Map（HSM）。一些文件名和环境变量仍沿用旧名。
它是 [Cyborg Garden](https://www.cyborg.garden/) 的公共品（commons）项目，以 AGPL v3 许可发布。

<img width="1352" height="763" alt="The Swarm Map dashboard showing agents and their settings" src="https://github.com/user-attachments/assets/4b94f0d1-d9b8-4a81-8b47-b2dae1940741" />

## 两类智能体

**Hermes 容器。** 主路径，日常在用。
每个智能体是一个 Docker 容器，运行 [hermes-agent-mt](https://github.com/cyborg-garden/hermes-agent-mt)——[Hermes Agent](https://github.com/NousResearch/hermes-agent) 的多租户分支。
Swarm Map 负责写配置，Hermes 负责执行。
接入面：Signal、Telegram、Mattermost、Discord 和 Slack。

**Door 智能体。** 较新，属于实验室级别。
一个守卫进程（“门”，door）运行在智能体之外。
它保管聊天令牌、模型密钥、规则、回执和预算。
智能体运行在一个密封的 Docker 隔间里：没有令牌、没有真实密钥，除了那扇门之外没有任何网络通路。
智能体从不会被要求去执行某条规则，所以即使 harness 无视规则，也改变不了什么。

- **Harness。** Pi（默认）、Letta Code、OpenCode 和 Claude Agent SDK 运行同一套 harness 中立的合规测试套件，并通过它们实际跑到的每一项检查。有些检查并不会对每个 harness 都运行；见 `conformance/matrix/`。控制台可以创建 Pi、Letta Code 和 OpenCode 智能体。Pi 和 OpenCode 智能体可以配备工具；对 OpenCode 来说，每一条 shell 命令和每一次文件写入都要等待管理员批准。Claude Agent SDK 只能从测试装置运行。
- **Discord 房间。** 一个智能体可以同时待在多个频道里。每个频道可以有自己的规则：谁能被听到、是否需要 @提及、允许哪些工具。
- **房间内的审批（Pi 和 OpenCode）。** 设为 `ask` 的工具会把请求发到频道里。管理员回复批准或拒绝，或点个表情回应。超时没有答复就视为拒绝。
- **会真正叫停的预算。** 每个智能体一个月度上限。花完以后，模型调用会被拒绝。
- **尚未证明的部分。** 隔间的密封性只在一台机器、一套 Docker 环境上验证过。Door 智能体只在 Discord 上运行。Swarm Map 会给出一条用来看护 door 的 `pm2` 命令；它自己暂时还不会替你看护。

详见：[Runtimes](docs/runtimes.md)（英文）和[控制台中的第一个 door 智能体](docs/lab/dashboard-slice.md)（英文）。

## 快速开始

你需要 Node.js 22.14 或更高版本（door 智能体需要 22.18 或更高）、pnpm，以及 Docker（Docker Desktop 或 OrbStack）。Swarm Map 使用你 `PATH` 中的那个 `docker` CLI。

```bash
git clone https://github.com/cyborg-garden/swarm-map.git
cd swarm-map
pnpm install
pnpm seed         # 首次运行：写入设置和初始数据
pnpm dev          # http://localhost:3000, 或下一个空闲端口
```

首次启动时，Swarm Map 会生成一个操作者令牌（operator token）并写入 `.env.local`。
在 `/login` 用这个令牌登录。
随后，设置向导会找到你的 Hermes compose 目录，或者五步之内部署一个新智能体。

[Getting Started 指南](docs/getting-started.md)（英文）会带你部署第一个智能体。

## 它能做什么

- **设置向导。** 五步：身份、模型、平台、密钥、部署。新智能体自带压缩、记忆、会话重置和语音转写的默认设置。
- **模型级联。** 每个智能体一份有序的模型列表。某个服务商失败时，自动尝试下一个。级联可以保存，并应用到其他智能体。
- **智能体听谁的话。** 群组审批、私信白名单、按接入面设置的管理员、提及门槛。
- **记忆范围。** 按频道或全局，按智能体设置。
- **队伍视图。** 健康状态、CPU、内存、成本和会话数。启动、停止、重启、重建或清除容器。
- **密钥。** 使用 AES-256-GCM 加密存储，加密密钥保存在本机。
- **每日限额。** 每个 Hermes 智能体都有每日花费上限和轮次上限，在它的“设置”标签页配置，并显示当日用量。任一达到后，智能体停止回复，直到 UTC 午夜。队伍表格显示每个智能体的花费相对其上限的情况，并标记已达上限的智能体，以及用量台账无法读取的智能体（此时智能体会拒绝所有消息）。新设置的值会在智能体的下一轮中生效。清除某个值、服务多个 profile 的智能体、或因达到上限而暂停的智能体，都需要重启；Swarm Map 会记录这一点，并在卡片和队伍表格中持续标记，直到容器在变更之后完成重启（清除值的情况需要重建）。被暂停智能体的标记也会在 UTC 午夜消除。
- **预算。** 每个密钥一份月度预算，对照实际花费显示。它只是一个标签：Hermes 智能体改由每日限额约束；door 智能体则会在预算耗尽时停止。
- **审计日志。** 谁在什么时候改了什么。
- **基础包。** 安装进每个智能体的插件、技能和钩子，附带漂移报告和只增不删的同步。

<img width="911" height="742" alt="An agent's detail page" src="https://github.com/user-attachments/assets/68a7f594-4e17-419a-8cb6-180b94cac40a" />

<img width="680" height="686" alt="智能体创建向导" src="https://github.com/user-attachments/assets/62ff24dc-d266-4c18-9542-038ac1b09eaa" />

## 安全模型

Swarm Map 假设使用者是一个彼此信任的小团队。

- **每个人都要登录。** 每一次写入、以及大多数读取，都需要会话。如果操作者令牌未设置，这些请求会被拒绝。
- **操作者令牌是主钥匙。** 它以所有者身份登录，不指名任何人。把它留给初始设置和恢复之用。
- **每人一个账号。** 所有者在“设置”的“控制台访问”（Dashboard access）下添加成员，并发给每人一个登录码。账号分为所有者（owner）和管理员（admin）。管理员可以管理所有智能体和密钥，但不能管理账号。只把管理员角色授予你信得过这台机器的人：能管理智能体的人就能触达宿主机所能触达的一切，因此这个角色只决定谁能管理账号，本身并不是沙箱。账号会话有效期 30 天。从控制台退出登录、变更角色、关闭登录、生成新登录码或删除账号，都会立即结束此人在所有设备上的会话。更换操作者令牌会让所有账号退出登录；他们的登录码仍然有效。
- **智能体无需登录即可访问少数几个路由。** 它们问的是是非问题（这个人是不是管理员、这个群组是否被允许），以及被拉进群组时请求批准。这些回答不携带任何机密。
- **密钥加密存储。** 审计日志记录所有变更。
- **Hermes 智能体执行自己的规则。** 和任何 LLM 智能体一样，它们可能被所读消息或文档中的文字操纵引导。
- **Door 智能体不持有自己的机密。** 提示注入仍然能改变智能体说什么，但无法让它在门不允许的地方发言，也无法让它使用规则已关闭的工具。

把 Swarm Map 跑在私有网络里，或放在带 HTTPS 的 VPN 或反向代理之后。

## 在服务器上运行

```bash
pnpm build
npx next start --port 3000 --hostname 0.0.0.0
```

然后打开 `http://<host>:3000`。
在远程机器上跑开发模式时，把它的主机名列入 `ALLOWED_DEV_ORIGINS`。

在一台全新的 Ubuntu 24.04 服务器上，`scripts/install-server.sh` 一条命令即可完成全部安装：软件包、系统服务、HTTPS 和防火墙。
见[在服务器上安装](docs/server-install.md)（英文）。

## 配置

将 `.env.example` 复制为 `.env`。

| 变量 | 默认值 | 作用 |
|---|---|---|
| `HERMES_DIR` | 无 | 现有 Hermes docker-compose 文件所在目录 |
| `DATA_DIR` | `~/.hermes-swarm-map` | 设置、密钥、审计日志、生成的 compose 文件、door 智能体 |
| `PORT` | `3000` | 控制台端口。端口被占用时 `pnpm dev` 会改用下一个空闲端口。`.env.example` 设为 `3002`，这是生产环境的惯例 |
| `HSM_OPERATOR_TOKEN` | 自动生成并写入 `.env.local` | 登录令牌。仅存在于服务端 |
| `ALLOWED_DEV_ORIGINS` | 无 | 允许访问开发服务器的主机名，逗号分隔 |
| `DISCORD_GUILD_IDS` | 无 | 你的 Discord 服务器 id，防止它们被误用作 bot 角色 id |
| `SWARM_MAP_NODE` | Swarm Map 运行所用的 Node | door 智能体启动脚本所用的 Node 二进制完整路径 |
| `SWARM_MAP_COLIBRI` | 关闭 | 设为 `1` 时，服务可以在 [Colibri](https://colibri.social) 上持有并启动一个 door 智能体——Colibri 是一个基于 AT Protocol 构建的开源聊天应用（见 `docs/lab/colibri.md`）。其他任何值都表示关闭 |

存储 API 密钥所用的加密密钥位于 `<DATA_DIR>/.key`。

## API 参考

控制台里的每个操作同时也是一个 REST 调用，所以另一个智能体也可以驱动整个队伍。完整路由表见[英文 README 的 API Reference 部分](README.md#api-reference)。

调用需要 `hsm_session` cookie：先 `POST /api/auth/login`，提交 `{ "token": "..." }`；令牌可以是操作者令牌，也可以是某个账号的登录码。`POST /api/auth/logout` 会清除该 cookie；加上请求头 `X-SM-Sign-Out: everywhere` 可同时结束该账号在所有设备上的会话。

```bash
curl -c jar -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" -d '{"token":"<operator token>"}'
curl -b jar http://localhost:3000/api/harnesses
curl -b jar -X POST http://localhost:3000/api/harnesses/h_myagent/restart \
  -H "Content-Type: application/json" -d '{"mode":"quick"}'
```

## 技术栈

Next.js 16（App Router）与 TypeScript，Tailwind CSS v4 与 shadcn/ui，Docker CLI，以及 Vitest。

<img width="1023" height="724" alt="Architecture diagram" src="https://github.com/user-attachments/assets/a2ad3118-81a2-433a-ae02-289546e7e02d" />

## 文档（英文）

- [Getting Started](docs/getting-started.md)：部署第一个智能体
- [Install on a server](docs/server-install.md)：在全新的 Ubuntu 服务器上一条命令装完，含 HTTPS
- [Desktop app](docs/desktop.md)：macOS、Windows 和 Linux 安装包
- [Runtimes](docs/runtimes.md)：Hermes、door 智能体，以及被移除的部分
- [Migrating Existing Agents](docs/migrating.md)：把现有 Hermes 智能体纳入 Swarm Map 管理
- [Platform Setup](docs/platforms.md)：Signal、Telegram、Mattermost、Discord、Slack、Google Workspace
- [Surface Permissions](docs/surface-permissions.md)：智能体在每个平台上听谁的话
- [Image vs Swarm Map boundary](docs/architecture/image-vs-hsm-boundary.md)：哪些属于 Docker 镜像，哪些由 Swarm Map 安装
- [Door agents in the lab](docs/lab/primitives.md)：设计，以及 [Pi](docs/lab/pi-slice.md)、[Letta Code](docs/lab/letta-code.md)、[Claude Agent SDK](docs/lab/claude-sdk.md) 和 [OpenCode](docs/lab/acp.md) 的结果
- [Sanitization gate](docs/sanitization-gate.md)：把部署细节挡在本仓库之外的那道检查
- [Roadmap](docs/ROADMAP.md)
- [Contributing](CONTRIBUTING.md)
- [Agent guide](AGENTS.md)：服务层与约定，写给编程智能体，也写给人

**欢迎用中文提 issue 和 PR。**

## 许可证

Swarm Map —— Copyright (C) 2025-2026 Juniper Bevensee 及贡献者。见 [NOTICE](NOTICE)。

采用 [AGPL v3](LICENSE) 许可。你可以自由使用、修改和部署本软件。如果你修改了它并通过网络对外提供（例如作为托管服务），必须以相同许可证公开修改后的源代码。为自己的智能体自托管无需公开源代码。
