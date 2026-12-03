# 兼容性记录

只记录实际跑过的组合。没有列出的组合一律视为未验证。

| 日期 | 房型 | 房主 | 位置 | 客户端 | 结果 |
|---|---|---|---|---|---|
| 2026-12-02～03 | 单局，OCG，MR2，1103 禁限首表，不限时 | `ygopro-loopback.exe`（mycard/ygopro 5e63f18、core e04144d、回环补丁） | 本机 127.0.0.1 | 两个 `dist/src/mcp.js` stdio 进程（`scripts/duel-local.mjs`，随机合法答案） | 固定与随机卡组共约 50 局全部正常结束，房主 `MSG_RETRY` 0 次 |
| 2026-12-03 | 比赛（BO3），其余同上 | 同上 | 本机 | 同上，局间随机换副 | 22 场全部打完，含 1:1 进第三局与 2:0 结束；换副后的卡组被房主采用 |
| 2026-12-03 | 单局 | 同上 | 本机 | 入口 B `autoplay.js`，本地 qwen3:8b（llama.cpp）对随机策略 | 一局打完，43 次决策，单次中位 2.8 秒、最长 6.8 秒，0 次被拒、0 次兜底 |
| 2026-12-03 | 单局，每人 180 秒 | 回环房主 | 本机 | Claude Code + Sonnet（入口 A）对维护者（图形客户端） | 打完，AI 负；30 次决策，模型每步中位 2.4 秒；上下文 48k→110k token |
| 2026-12-03 | 单局 | 维护者用 `ygopro_old` 客户端（1.0.36.2）建的局域网房 | 本机 | 同上 | 补发 `CTOS_HS_READY` 后可入房准备（d340da2）。第二局打完（T3 被击杀）：69 次决策，51 次连锁询问中 49 次不连锁，上下文 48k→150k |
| 2026-12-03 | 同上 | 同上 | 本机 | 同上，增量局面 + 每回合选时点 | 16 回合，71 次决策，连锁询问 2 次（AI 每回合都选默认时点），上下文 48k→119k。最后一击时房主客户端 `ygopro.exe` 访问违例崩溃（事件日志 0xc0000005，偏移 0x4044a7），AI 侧收到连接重置；原因未定 |
| 2026-12-03 | 同第一行，每人 180 秒 | 回环房主 | 本机 | Claude Code + Opus 对维护者 | 8 回合打完，AI 负；54 次提交，上下文 48.5k→111k，工具返回共 115 KB；每回合都选默认时点 |
| 2026-12-03 | 单局（房名 `mcptest1`，无 `#` 参数，按服务器默认） | 本服正式服 SRVPro（srvprotianti），维护者用图形客户端建房 | 远程 121.4.34.71:7911 | Claude Code + Sonnet 对维护者 | 8 回合打完，AI 负。`HostInfo` 为禁限表哈希 0x73ec4051、单局、MR2、180 秒；进房 187 ms，补发准备后房主可直接开局；无需账号。40 次提交中 1 次填了不存在的选项 id，被本地校验拒绝后重答；上下文 48k→93k |
| 2026-12-03 | 比赛（BO3），每人 180 秒 | 回环房主 | 本机 | Codex + GPT sol 对维护者 | 三局打完，AI 以 1:2 告负；两次换副被房主接受，第三局由输家选先。AI 三局均在复盘中列出额外卡组相关路线 |

握手：`CTOS_PLAYER_INFO` + `CTOS_JOIN_GAME`（版本 0x1362）；`HostInfo` 校验禁限表哈希 0x73ec4051 与 MR2。

## 未验证

- 远程：AI 自己建房当房主（能否发出开始决斗）；挂机踢人；BO3 房。房名约定见 srvprotianti `ygopro-server.coffee` 的 `ROOM_find_or_create_by_name`：空名、`S`、`M`、`T`、`TT`（天梯）进随机房，`AI` 开头进 WindBot 房，其余不带 `#` 的房名按服务器默认建单局。
- 原版 `mycard/srvpro` 部署。
- Gemini CLI 作为入口 A。
- BO3 中平局、房主拒绝换副（`ERRMSG_SIDEERROR`）。

## English

As of 2026-12-03, MCP seats finished about fifty single duels and twenty-two best-of-three matches on a local loopback host with random legal answers. A local qwen3:8b auto-play duel had no rejected answers. Claude Code with Sonnet and Opus played the maintainer locally, and Sonnet finished a game in a named ordinary room on the community server. Codex with GPT sol finished a local BO3 1–2, with the host accepting both side-deck submissions. The AI acting as room host, idle kicks, and upstream `mycard/srvpro` remain unverified.
