# 观测与动作格式

本文件描述工具交给模型的 JSON（观测）和模型交回的答案（动作）。格式与传输方式无关：MCP 工具（入口 A）、自动对局（入口 B，`src/autoplay.ts`）都用它，以后接录像分析或 ocgcore 训练环境时也可以原样复用。改格式时同步更新本文件和 `test/`。

实现：`src/state.ts`（局面与事件）、`src/decisions.ts`（询问与编码）、`src/session.ts`（组装）。所有内容都按本席视角给出，对方看不到的信息不出现在输出里。

## 一次状态

`wait_decision`、`get_state` 和成功送达的 `submit_decision` 直接返回同一种结构：

| 字段 | 含义 |
|---|---|
| `status` | `waiting`（等房主或对方）、`decision`（轮到本席）、`ended`（本局结束）、`closed`（断线或出错，`reason` 写原因）、`unsupported` |
| `result` | 结束时给出：`winner` 为 `self`／`opponent`／`draw`，`reason` 为胜负原因文字 |
| `events` | 上次取状态以来发生的事，一行一事件，最多 80 行，超出时给 `events_truncated` |
| `board`、`board_changes` | MCP 每小局首次返回完整 `board`，之后跨回合沿用 `board_changes`，列出相对上次有变化的顶层字段（`phase`、`chain` 等）和各方字段（如 `you.hand`、`opponent.monster_zones`），墓地/除外区仅追加时发 `graveyard_added`/`banished_added`，额外卡组发 `extra_changed`；完全没变时 `board` 为 `"unchanged"`。`get_state({ full_board: true })` 重新取完整局面。入口 B 每次都给完整局面 |
| `prompt` | 当前询问，只在 `status` 为 `decision` 时出现；MCP 紧凑模式下省略非 `side_deck` 选项的重复 `code` 与通用默认 `hint`，并去重额外卡组同名怪兽的特召选项 |
| `new_cards` | 首次出现时提供卡文。紧凑换副列表不会提前消耗卡文，可通过 `card_text` 查询 |
| `seat`、`host_info` | 开局前和主动请求 `full_board` 时给出；`join_room` 另附精简 `main_deck`（不含副卡组），`get_deck` 默认返回当前生效的主/额外卡组（`include_side=true` 才列副卡组） |
| `clock` | 最近一次房主报秒（未开计时则不出现；MCP 紧凑模式仅发 `seconds_left`） |
| `match` | 只在比赛模式（BO3）房间出现：`games`、`wins`、`losses`、`draws` 为已结束的局数和战绩，`deck_changed` 表示当前用的卡组是否已换副（MCP 紧凑模式下仅在变化、开局/结束、换副或主动请求 `full_board` 时发送）。比赛模式下 `status` 只在整场结束时变为 `ended`，局间 `result` 是上一局的结果 |

同一 MCP 进程仍持有座位时，用 `get_state({ full_board: true, history_from_turn: 1 })` 恢复上下文。返回的 `chain_timing` 包含启动设置、基础模式和临时覆盖（含目标回合）。已换副的具体卡表可用 `get_deck({ include_side: true })` 查看。进程退出或房主断开后无法靠这个接口接管旧座位。

## 局面 `board`

```json
{
  "turn": 13, "turn_player": "you", "phase": "main_1",
  "you": {
    "lp": 7900,
    "hand": [{ "ref": "me:hand:0", "name": "亚马逊女王", "code": 15951532 }],
    "hand_count": 1,
    "monster_zones": [null, { "ref": "me:mzone:1", "name": "苏帕伊", "code": 78552773, "position": "faceup_attack",
                              "atk": 300, "def": 100, "level": 1, "attribute": "EARTH", "race": "Fiend" }, null, null, null],
    "spell_trap_zones": [{ "ref": "me:szone:0", "name": "黑羽-反闪", "code": 89040386, "position": "facedown" }, null, null, null, null],
    "field_zone": null,
    "deck_count": 28, "extra_count": 15,
    "extra": [{ "name": "XZ-战车炮", "code": 99724761, "count": 3 }],
    "graveyard": [], "banished": []
  },
  "opponent": {
    "lp": 8000, "hand_count": 3, "revealed_hand": [],
    "monster_zones": [null, null, null, { "ref": "op:mzone:3", "name": "(hidden)", "position": "facedown_defense" }, null],
    "...": "同上"
  },
  "chain": [{ "link": 1, "player": "opponent", "card": "No.39 希望皇 霍普", "effect": "自坏", "targets": [] }]
}
```

- **ref** 标出一张卡的位置：`me`／`op`，区域（`hand`、`mzone`、`szone`、`grave`、`banished`、`extra`、`deck`），序号从 0 起。超量素材在后面加 `:m0`、`:m1`。选项里的 `ref` 与局面一致。
- **对方的暗牌**（手牌、里侧卡、卡组、里侧额外）只给数量和位置，`name` 为 `"(hidden)"`。公开状态的手牌出现在 `revealed_hand`；曾经由公开确认/检索/回手等途径可见、且尚未公开离开手牌的卡名汇总在 `opponent.confirmed_hand`（为空时省略；洗牌会清除位置对应关系，未知离手后保守清除无法定位的记录）。
- **怪兽区**给当前攻守、等级或阶级、属性、种族；攻击力被改动时附 `base_atk`，效果被无效时附 `disabled`。另有 `materials`（素材卡名）、`counters`（指示物名与数量）、`equipped_to`、`linked_to`（取对象关系）。
- **墓地与除外区**的怪兽卡附精简 `monster` 字段（如 `"LIGHT Beast Lv2 ATK200"`，反映受不死世界等影响的当前属性/种族），若存在效果无效状态（如被冥界之魔王 哈迪斯战破进墓）同样附 `disabled: true`。
- **魔陷区**的 `position` 只分 `faceup`／`facedown`。场地区单列为 `field_zone`。额外卡组按卡名计数，顺序没有意义。
- **连锁**列出当前连锁每一环的发动者、卡、效果说明和对象。

## 事件 `events`

可读的英文句子，卡名用环境卡库的语言，例如：

```
Opponent Normal Summoned X-首领加农 (op:mzone:2, faceup_attack).
Chain link 1: Opponent activated No.39 希望皇 霍普 (op:mzone:0) — 自坏.
燃烧士兵 (me:mzone:1) attacks No.39 希望皇 霍普 (op:mzone:0).
Opponent took damage: 800 (LP 850).
```

包括：抽卡（对方只给张数）、召唤与特殊召唤、盖放、发动与连锁处理、无效、卡片移动、攻击、伤害与 LP 变化、指示物、确认与公开、洗切、投硬币与掷骰、宣言结果、阶段与回合。战斗步骤之类的时点文字不进事件流，改附在下一条询问的 `hint` 里。

## 询问 `prompt`

```json
{
  "prompt_id": "20b547d8-18", "kind": "chain",
  "hint": "Respond with a chain, or pass.",
  "answer": "one", "cancel_id": "pass",
  "choices": [{ "id": "0", "action": "chain", "effect": "activate", "card": "奈落的落穴", "code": 29401950, "ref": "me:szone:0" }]
}
```

| 字段 | 含义 |
|---|---|
| `kind` | 询问类型，见下表 |
| `hint` | 这次在问什么。来自房主的 `MSG_HINT`（如“请选择要破坏的卡”）、效果描述文字和当前时点 |
| `answer` | 答案形状：`one` 恰好一个 id；`some` 在 `min`～`max` 之间的若干 id；`order` 全部 id 排好序；`card_code` 一个卡号或准确卡名 |
| `min`、`max` | 多选的数量范围（祭品按祭品数计，见 `notes`） |
| `cancel_id` | 允许取消或放弃时出现，单独作为答案即可（如连锁的 `pass`、排序的 `default`） |
| `notes` | 补充约束，比如合计选卡里已经必选的卡 |
| `choices` | 候选。卡片候选带 `card`、`code`、`ref`，怪兽带攻守；发动类带 `effect`（效果描述文字）；`owner: "opponent"` 表示对方的卡 |

| kind | 706 消息 | 答案 |
|---|---|---|
| `main_phase`、`battle_phase` | `SELECT_IDLECMD`、`SELECT_BATTLECMD` | one；`action` 为召唤、特召、改表示、盖放、发动、攻击、进入战阶、结束等 |
| `chain` | `SELECT_CHAIN` | one 或 `pass`；有 `forced` 时不能 pass。没有可发动的卡时工具自动 pass，不打扰模型 |
| `activate_effect`、`yes_no` | `SELECT_EFFECTYN`、`SELECT_YESNO` | one：`yes`／`no` |
| `option` | `SELECT_OPTION` | one |
| `select_cards` | `SELECT_CARD` | some（可取消时有 `cancel`） |
| `select_tribute` | `SELECT_TRIBUTE` | some；`counts_as: 2` 的怪兽算两只 |
| `select_cards_one_by_one` | `SELECT_UNSELECT_CARD` | one；每次加入或撤回一张，`finish` 结束 |
| `select_sum` | `SELECT_SUM` | some；按引擎规则校验和值（恰好等于或刚好达到） |
| `select_zone`、`select_disabled_zone` | `SELECT_PLACE`、`SELECT_DISFIELD` | some，id 就是区域的 ref，如 `me:mzone:2` |
| `select_position` | `SELECT_POSITION` | one：`faceup_attack` 等 |
| `remove_counters` | `SELECT_COUNTER` | some；从某张卡取除几个，就把它的 id 写几次 |
| `sort_cards` | `SORT_CARD` | order，或 `default` |
| `declare_type`、`declare_attribute` | `ANNOUNCE_RACE`、`ANNOUNCE_ATTRIB` | some，恰好 `min` 个 |
| `declare_card` | `ANNOUNCE_CARD` | card_code；按引擎的宣言条件校验 |
| `declare_number` | `ANNOUNCE_NUMBER` | one |
| `rock_paper_scissors`、`choose_turn_order` | 猜拳、选先后 | one |
| `chain_mode` | 工具自己问，每回合开始一次 | one：`all` 为全时点，每个能连锁的时机都问；`default` 为默认时点，按 706 客户端默认规则，只在有卡对上当前时点（核心给的 specount > 0）、正在连锁或攻击时点才问，其余自动不连锁，必发效果和诱发选择照常问。启动参数 `--chain-mode all|default` 可固定为一种，不再询问。工具自动作答（无可发动的卡、默认时点跳过）前随机停 0.3～0.7 秒，与 706 客户端的“等待连锁”选项相同，避免对手从回应速度判断手里有没有牌；`--auto-delay-ms 0` 关闭 |
| `side_deck` | BO3 局间换副 | some；每项写 `"换出卡号>换入卡号"`，同一张多换几张就写几次；答 `keep` 或空列表表示不换。主卡组与副卡组一换一，额外卡组只与副卡组里的融合、同调、超量怪兽互换；房主接受后才生效，被拒时重新开出询问 |

## 动作与校验

答案是 id 列表：`submit_decision({ prompt_id, answer: ["0", "2"] })`。工具先按引擎自己的规则在本地校验（数量、重复、祭品数、合计、宣言条件、指示物数量），不合法时直接报错并保持询问打开，模型改正后重答，不会发给房主。房主仍然拒绝时（原生 `MSG_RETRY`）重新开出同一询问，新编号上带 `retry_of`。同一询问重复提交相同答案返回原回执，不同答案报冲突。对手投降等情况可能让尚未作答的询问失效，此时返回 `stale_prompt_id` 和当前状态，旧答案不会发送。按新的 `status` 和 `prompt` 继续。其他会话的编号仍会报错。

## 卡文

`new_cards` 与 `card_text` 返回：

```json
{ "code": 29401950, "name": "奈落的落穴", "types": ["trap"],
  "text": "①：对方把攻击力1500以上的怪兽召唤·反转召唤·特殊召唤时才能发动。那些攻击力1500以上的怪兽破坏并除外。" }
```

卡文取自启动参数 `--env <环境目录> --lang <语言>` 指定的卡库（默认 zh-CN；也有 en-US、ja-JP、ko-KR）。1103 环境的卡库与 706 客户端玩家看到的一致，是现代排版，不是 2011 年的印刷原文；效果的实际处理以服务器的旧裁定脚本为准。2011 年 3 月之后的效果勘误不适用：据 yugioh-wiki「エラッタ」页统计，1103 卡池里至少 56 张卡在那之后有改变效果的勘误（其中 12 张在本环境禁止），这些卡的现代卡文与实际处理不符。工具在给模型的说明里写明了这一点，并要求以询问给出的选项为准。

## 体积

随机对局实测（2026-12-03，两副示例卡组）：改为增量局面后，单次状态的 JSON 中位约 0.8 KB，九成在 2.5 KB 以内（此前给完整局面时中位约 2.5 KB）。真实客户端实测（Claude Code + Sonnet，对真人，T3 被击杀的一局，改动前）：模型共读到约 200 KB 的工具结果，其中局面占 68%；上下文从 48k 涨到 150k token，按这个速度一局正常长度的对局会顶到上下文上限。

## Automatic replies and waiting

- The MCP automatically answers provably unique semantic choices (including single mandatory options, exact all-card selections, and small validated sum/tribute selections); standalone cancellable choices are kept manual, while an immediate single-card follow-up `select_cards` right after a model-initiated `special_summon` or `attack` (e.g. only tuner or only attack target) is auto-confirmed. After an explicit Chaos Sorcerer summon, a unique LIGHT/DARK pair or a sole remaining partner is confirmed automatically. Multiple alternatives and battle positions remain manual. Ordinary single-zone placement on your own monster or spell/trap field is automatic by default and omitted from `automatic_actions` (already recorded in `events`). Use `--select-zone` to ask for placement decisions; genuinely forced choices remain automatic. Opponent/mixed/zone-disabling choices remain manual unless forced.
- `automatic_actions` reports intervening non-routine automatic answers (excluding routine chain passes and ordinary own-field single-zone placement), including selected visible cards; they also participate in first-seen card text delivery. The engine still validates every response. A rejected automatic answer is exposed as a manual retry.
- Opt in to `chain_only_this_turn` to pass optional chain openers, including summon and attack windows. Responses to an existing chain, trigger selection and mandatory effects stay available. Tracking errors restore full timing for this mode.
- `--chain-mode default|all|ask` controls chain timing. `ask` retains per-turn questions; fixed modes do not ask. During a duel, `submit_decision` also accepts an optional `chain_mode` override (`"default"`, `"all_this_turn"`, `"chain_only_this_turn"`, `"off_until_battle"`, `"off_until_end"`, `"off_this_turn"`): `"off_*"` auto-passes optional chains (never mandatory triggers) with the same `autoDelayMs` pacing until the target phase or next turn, while `"all_this_turn"` enables full timing (e.g. Draw/Standby Trap Dustshoot). Passing an override on `end_turn` / `end_phase` (or during End Phase) targets the next turn and auto-resets afterward. Local stdio waits up to 45 seconds by default (`--wait-ms 1000..90000`); configure the client timeout above this value. Ordinary opponent actions do not wake the model, only an actionable prompt, end/disconnect or wait timeout. HTTP clients may need a shorter timeout.

## 低开销状态提示

- 公开选牌时仅在位置仍可确认时显示对方手牌名。换副时的 `opponent_seen` 记录本局公开确认、召唤或发动过的对方卡名，`main_types` 统计自己的主卡构成。
- `normal_summons_declared` 和 `attacked` 是本回合观测到的召唤宣言次数和攻击过的在场怪兽位置。剩余召唤权和攻击权以引擎选项为准。
- `get_state({synchro_level:9})` 按当前表侧怪兽的等级和调整身份列出等级组合，素材限制仍需查阅卡文和引擎提示。
- 新日志中 `size_unit` 为 `utf8`，旧版的两个长度列按 UTF-16 代码单元统计。

## English summary

Each state carries `status`, new `events` (plain sentences), the seat-visible `board` once, then `board_changes` with only the fields that changed (or `"unchanged"`; `get_state({ full_board: true })` gives it whole again), the open `prompt`, and `new_cards` with each card's text once. Places are named by refs such as `op:mzone:2`. The opponent's hidden cards report only count and place. A prompt states its `kind`, a `hint` from the host's select hint and effect descriptions, the answer shape (`one`, `some` with `min`/`max`, `order`, or `card_code`), optional `cancel_id`, and `choices`. Answers are lists of choice ids; the tool validates them with the engine's own rules before anything is sent, keeps the prompt open on a local error, and reopens it with `retry_of` when the host itself rejects the answer. At each turn start a `chain_mode` prompt chooses full timing (`all`) or the 706 client's default timing (`default`, passing chain prompts with no fitting timing). In a best-of-three room, `match` carries the score, and between games a `side_deck` prompt takes swaps written `"<out code>><in code>"` (or `keep`).
