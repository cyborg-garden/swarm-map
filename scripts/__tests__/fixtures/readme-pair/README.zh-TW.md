<!-- 譯自 README.md @ ea4980d；如有出入，以英文版為準。 -->
<!-- Translated from README.md @ ea4980d. The English README is authoritative. -->

# Swarm Map

[English](README.md) | [简体中文](README.zh-CN.md) | **繁體中文**

<img src="docs/images/swarm-map-banner.png" alt="Swarm Map: multiplayer AI for the cyborg era" width="1280" />

Swarm Map 是一個自託管的儀表板，用來為團隊執行一整支聊天代理隊伍。
你可以部署代理、發給它們金鑰和模型、把它們連進聊天室，並決定每個代理要聽誰的話。
它適合為多人執行多個代理、並希望把規則集中在一處的人。

它原名 Hermes Swarm Map（HSM）。部分檔案名稱和環境變數仍沿用舊名。
它是 [Cyborg Garden](https://www.cyborg.garden/) 的公共財（commons）專案，採 AGPL v3 授權。

<img width="1352" height="763" alt="The Swarm Map dashboard showing agents and their settings" src="https://github.com/user-attachments/assets/4b94f0d1-d9b8-4a81-8b47-b2dae1940741" />

## 兩種代理

**Hermes 容器。** 主要路徑，日常使用中。
每個代理都是一個執行 [hermes-agent-mt](https://github.com/cyborg-garden/hermes-agent-mt) 的 Docker 容器；hermes-agent-mt 是 [Hermes Agent](https://github.com/NousResearch/hermes-agent) 的多租戶分支。
Swarm Map 負責寫入設定，Hermes 負責執行。
連線管道：Signal、Telegram、Mattermost、Discord 和 Slack。

**Door 代理。** 較新，仍屬實驗室等級。
一個守衛行程（「door」）執行在代理之外。
它持有聊天權杖、模型金鑰、規則、收據和預算。
代理執行在密封的 Docker 隔離艙中，沒有權杖、沒有真正的金鑰，除了 door 之外沒有任何網路路由。
代理從不被要求執行規則，所以即使 harness 無視某條規則，也改變不了任何事。

- **Harness。** Pi（預設）、Letta Code、OpenCode 和 Claude Agent SDK 都執行同一套 harness 中立的符合性測試套件，並通過每一項實際執行的檢查。部分檢查並非對每種 harness 都會執行；見 `conformance/matrix/`。儀表板可建立 Pi、Letta Code 和 OpenCode 代理。Pi 和 OpenCode 代理可以配置工具；OpenCode 的每個 shell 指令和檔案寫入都要等待管理員核准。Claude Agent SDK 只能從測試台架執行。
- **Discord 房間。** 一個代理可以同時進駐多個頻道。每個頻道可以有自己的規則：誰的話會被聽見、是否需要提及、允許哪些工具。
- **房間內審核（Pi 和 OpenCode）。** 設為 `ask` 的工具會把請求貼到頻道中。管理員可回覆核准或拒絕，或用表情符號回應。逾時沒有回覆就視為拒絕。
- **會真正生效的預算。** 每個代理有每月上限。額度用完後，模型呼叫會被拒絕。
- **尚未驗證的部分。** 隔離艙的密封只在一台機器和一種 Docker 環境下測試過。Door 代理目前只能在 Discord 執行。Swarm Map 會顯示一條用來監督 door 的 `pm2` 指令，但它自己還不會代為監督。

細節：[Runtimes](docs/runtimes.md)（英文）和[儀表板中的第一個 door 代理](docs/lab/dashboard-slice.md)（英文）。

## 快速開始

你需要 Node.js 22.14 或更新版本（door 代理需要 22.18 或更新）、pnpm，以及 Docker（Docker Desktop 或 OrbStack）。Swarm Map 會使用你 `PATH` 中的 `docker` CLI。

```bash
git clone https://github.com/cyborg-garden/swarm-map.git
cd swarm-map
pnpm install
pnpm seed         # 首次執行：寫入設定與起始資料
pnpm dev          # http://localhost:3000, 若被占用則改用下一個空閒連接埠
```

首次啟動時，Swarm Map 會產生一個操作者權杖並寫入 `.env.local`。
用這個權杖在 `/login` 登入。
接著設定精靈會找到你的 Hermes compose 目錄，或用五個步驟部署一個新代理。

[Getting Started 指南](docs/getting-started.md)（英文）會帶你完成第一個代理。

## 功能

- **設定精靈。** 五個步驟：身分、模型、平台、金鑰、部署。新代理會獲得壓縮、記憶、工作階段重設和語音轉文字的預設設定。
- **模型級聯。** 每個代理有一份有序的模型清單。某個供應商失敗時，會嘗試下一個。級聯可以儲存並套用到其他代理。
- **代理聽誰的話。** 群組審核、私訊允許清單、各連線管道管理員、提及門檻。
- **記憶範圍。** 每個代理各自選擇依頻道或全域。
- **隊伍總覽。** 健康狀態、CPU、記憶體、成本和工作階段數。可啟動、停止、重啟、重建或清除容器。
- **金鑰。** 以 AES-256-GCM 加密儲存，加密金鑰保存在本機。
- **每日上限。** 每個 Hermes 代理可在其「設定」分頁設定每日花費上限和回合數上限，並查看今日用量。任一上限達到時，代理停止回應，直到 UTC 午夜。隊伍表格會顯示每個代理的花費對照其上限，並標記達到上限或用量帳本無法讀取的代理（此時代理會拒絕所有訊息）。代理會在下一個回合採用新值。清除某個值、服務多個設定檔的代理，或已因達到上限而暫停的代理，則需要重新啟動；Swarm Map 會記錄這一點，並在卡片和隊伍表格中標記，直到容器在變更之後重新啟動（清除值的情況為重建）為止。被暫停代理的標記也會在 UTC 午夜解除。
- **預算。** 每個金鑰可設每月預算，並對照花費顯示。它只是標籤：Hermes 代理實際上由每日上限約束。Door 代理則會在預算用完時停止。
- **稽核紀錄。** 誰在什麼時候改了什麼。
- **基礎套件。** 安裝到每個代理中的外掛、技能和鉤子，附漂移報告和只增不減的同步。

<img width="911" height="742" alt="An agent's detail page" src="https://github.com/user-attachments/assets/68a7f594-4e17-419a-8cb6-180b94cac40a" />

<img width="680" height="686" alt="Agent creation wizard" src="https://github.com/user-attachments/assets/62ff24dc-d266-4c18-9542-038ac1b09eaa" />

## 安全模型

Swarm Map 假設使用者是一個彼此信任的小團隊。

- **人人都要登入。** 每個寫入操作和大多數讀取操作都需要工作階段。若未設定操作者權杖，這些請求會被拒絕。
- **操作者權杖是萬用金鑰。** 它以擁有者身分登入，但不指名任何人。請保留它，用於設定和救援。
- **每個人都有自己的帳號。** 擁有者在「設定」的「儀表板存取」中新增成員，並發給每人一個登入碼。帳號分為擁有者或管理員。管理員可以管理所有代理和金鑰，但不能管理帳號。管理員角色只應交給你願意託付這台機器的人：能管理代理的人就能觸及主機所能觸及的一切，所以這個角色只是用來決定誰能管理帳號，而不是沙箱。帳號的工作階段效期為 30 天。從儀表板登出、變更角色、停用登入、產生新登入碼或刪除帳號，都會立即結束該使用者在所有裝置上的工作階段。變更操作者權杖會將所有帳號登出，但他們的登入碼仍然有效。
- **代理無需登入即可存取少數路由。** 它們用來詢問是／否問題（這個人是管理員嗎、這個群組被允許嗎），並在被加入群組時請求核准。這些回答不含任何機密。
- **金鑰加密儲存。** 稽核紀錄會記下所有變更。
- **Hermes 代理自行執行規則。** 和任何 LLM 代理一樣，它們可能被所讀訊息或文件中的文字操縱。
- **Door 代理不持有自己的機密。** 提示注入仍能改變代理說的話，但無法讓代理在 door 不允許的地方發文，或使用規則已關閉的工具。

請在私有網路中執行 Swarm Map，或放在具備 HTTPS 的 VPN 或反向代理之後。

## 在伺服器上執行

```bash
pnpm build
npx next start --port 3000 --hostname 0.0.0.0
```

然後開啟 `http://<host>:3000`。
若要在遠端機器上使用開發模式，請將其主機名稱列入 `ALLOWED_DEV_ORIGINS`。

在一台全新的 Ubuntu 24.04 伺服器上，`scripts/install-server.sh` 一條指令即可完成全部設定：套件、系統服務、HTTPS 和防火牆。
見[在伺服器上安裝](docs/server-install.md)（英文）。

## 設定

將 `.env.example` 複製為 `.env`。

| 變數 | 預設值 | 說明 |
|---|---|---|
| `HERMES_DIR` | 無 | 現有 Hermes docker-compose 檔案所在目錄 |
| `DATA_DIR` | `~/.hermes-swarm-map` | 設定、金鑰、稽核紀金鑰、稽核紀錄、產生的 compose 檔案、door 代理 |
| `PORT` | `3000` | 儀表板連接埠。若被占用，`pnpm dev` 會改用下一個空閒連接埠。`.env.example` 設為 `3002`，這是生產環境慣例 |
| `HSM_OPERATOR_TOKEN` | 產生並寫入 `.env.local` | 登入權杖。僅在伺服器端使用 |
| `ALLOWED_DEV_ORIGINS` | 無 | 允許存取開發伺服器的主機名稱，逗號分隔 |
| `DISCORD_GUILD_IDS` | 無 | 你的 Discord 伺服器 id，使其不會被誤當成機器人角色 id |
| `SWARM_MAP_NODE` | Swarm Map 執行所用的 Node | door 代理啟動腳本使用的 Node 執行檔完整路徑 |
| `SWARM_MAP_COLIBRI` | 關閉 | 設為 `1` 可讓服務在 [Colibri](https://colibri.social)（以 AT Protocol 打造的開源聊天應用，見 `docs/lab/colibri.md`）上持有並啟動 door 代理。其他任何值皆為關閉 |

儲存 API 金鑰所用的加密金鑰位於 `<DATA_DIR>/.key`。

## API 參考

儀表板中的每個操作也都是一個 REST 呼叫，因此另一個代理也能驅動整個隊伍。呼叫需帶上 `hsm_session` cookie，由 `POST /api/auth/login`（請求內容為 `{ "token": "..." }`）取得；token 為操作者權杖或帳號的登入碼。`POST /api/auth/logout` 會清除 cookie；加上標頭 `X-SM-Sign-Out: everywhere` 可一併結束該帳號在所有裝置上的工作階段。完整路由表見[英文 README 的 API reference 章節](README.md#api-reference)。

```bash
curl -c jar -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" -d '{"token":"<operator token>"}'
curl -b jar http://localhost:3000/api/harnesses
curl -b jar -X POST http://localhost:3000/api/harnesses/h_myagent/restart \
  -H "Content-Type: application/json" -d '{"mode":"quick"}'
```

## 技術組成

Next.js 16（App Router）和 TypeScript、Tailwind CSS v4 搭配 shadcn/ui、Docker CLI，以及 Vitest。

<img width="1023" height="724" alt="Architecture diagram" src="https://github.com/user-attachments/assets/a2ad3118-81a2-433a-ae02-289546e7e02d" />

## 文件（英文）

- [Getting Started](docs/getting-started.md)：部署你的第一個代理
- [Install on a server](docs/server-install.md)：在全新的 Ubuntu 伺服器上一條指令完成安裝，含 HTTPS
- [Desktop app](docs/desktop.md)：macOS、Windows 和 Linux 安裝程式
- [Runtimes](docs/runtimes.md)：Hermes、door 代理，以及已移除的部分
- [Migrating Existing Agents](docs/migrating.md)：將現有 Hermes 代理納入 Swarm Map 管理
- [Platform Setup](docs/platforms.md)：Signal、Telegram、Mattermost、Discord、Slack、Google Workspace
- [Surface Permissions](docs/surface-permissions.md)：代理在各平台上聽誰的話
- [Image vs Swarm Map boundary](docs/architecture/image-vs-hsm-boundary.md)：哪些屬於 Docker 映像檔、哪些由 Swarm Map 安裝
- [Door agents in the lab](docs/lab/primitives.md)：設計，以及 [Pi](docs/lab/pi-slice.md)、[Letta Code](docs/lab/letta-code.md)、[Claude Agent SDK](docs/lab/claude-sdk.md) 和 [OpenCode](docs/lab/acp.md) 的結果
- [Sanitization gate](docs/sanitization-gate.md)：防止部署細節進入此儲存庫的檢查
- [Roadmap](docs/ROADMAP.md)
- [Contributing](CONTRIBUTING.md)
- [Agent guide](AGENTS.md)：服務層與慣例，寫給程式代理和人類

**歡迎用中文提 issue 和 PR。**

## 授權條款

Swarm Map —— Copyright (C) 2025-2026 Juniper Bevensee 及貢獻者。見 [NOTICE](NOTICE)。

採用 [AGPL v3](LICENSE) 授權。你可以自由使用、修改和部署本軟體。如果你修改了它並透過網路對外提供（例如作為託管服務），必須以相同授權條款公開修改後的原始碼。為自己的代理自託管無需公開原始碼。
