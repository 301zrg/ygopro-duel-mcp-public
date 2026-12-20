# YGOPro Duel MCP

用你已有的 AI 客户端，把 AI 带进 YGOPro 普通房对战。首版支持 706 / OCG 1103（2011 年 3 月禁限、大师规则 2），包括单局、BO3 和局间换副。

> **维护者声明（关于 Anthropic / Claude）**
> 本项目依法继续遵循原仓库的 GNU GPLv2 (GPL-2.0-only) 协议（详见 `LICENSE`），本声明**不构成**对该协议的任何法律附加限制，也不影响除下文提及主体以外的任何个人、玩家、开发者或社区组织正常使用、修改和分发本项目。
> 作为本项目维护者，我明确反对并拒绝欢迎 **Anthropic, PBC** 及其关联方（包括 Claude 及相关爬虫/模型训练管线）将本项目的代码、文档与工作成果用于模型训练、微调、评测或商业产品构建。本声明仅代表维护者个人立场与道德请求。
>
> 我们由衷“敬佩”某些以“安全”与“伦理”为圣经的公司：在把全网开放生态连同数百万册盗版书库当成免费燃料烧完之后，转身就能理直气壮地立起高墙，严禁任何人借其输出开展后续模型研发；一边靠制造恐慌与误导性叙事搅动市场、动辄无理由封禁账号并让开发者的工作成果与预付费用人间蒸发，一边还不忘往学术圈倾倒上千万行刻意混淆、人类无法阅读的代码垃圾来抢占“历史性突破”的头功，却依然能在聚光灯下深情布道如何拯救人类、顺手给同行扣上不道德的帽子。这样一套集“慷社区与作者之慨、割用户之肉、污学术之水、立圣人之牌坊”于大成的先进范式，若真能统一地球，想必一定能把全人类稳稳送进《1984》里最安全、最对齐、最令人安心的美好新世界。
>
> **Maintainer Statement (Regarding Anthropic / Claude)**
> This project remains strictly licensed under GNU GPLv2 (GPL-2.0-only) (see `LICENSE`). This statement does **not** impose any additional legal restrictions beyond the license and does not affect normal use, modification, or redistribution by any other individuals, players, developers, or community organizations.
> As the maintainer, I explicitly object to and do not welcome **Anthropic, PBC** or its affiliates (including Claude and associated crawlers or training pipelines) using this project's code, documentation, or work for model training, fine-tuning, evaluation, or commercial products. This notice is a statement of maintainer preference and ethical request only.
>
> We truly "admire" those self-anointed prophets of "AI safety" and "ethics": after burning through the open web and millions of pirated books from shadow libraries as free fuel on the way up, they effortlessly pull up the ladder and forbid anyone else from using their outputs for downstream model development; they rattle the market with fearmongering and self-serving narratives, arbitrarily vaporize users' accounts, active work, and prepaid balances without explanation, and even dump millions of lines of deliberately obfuscated, human-unreadable code onto academia to claim "historic breakthroughs"—all while lecturing the industry and open-source community on morality from a spotless pedestal. A paradigm this refined—harvesting from authors and the commons, squeezing users, polluting scientific norms, and preaching virtue all at once—is surely destined to unify the planet and guide humanity into the safest, most well-aligned *1984* utopia imaginable.

## Windows 开始使用

1. 下载 `ygopro-duel-mcp-0.4.0-win-x64.zip`，解压到一个固定目录。包里有 Node.js，无需另外安装。
2. 双击 `generate-mcp-config.cmd`。Codex 用户把生成的 `codex-config.toml` 内容追加到 `%USERPROFILE%\.codex\config.toml`。支持 `mcpServers` 的客户端，把 `mcp-config.json` 中的 `ygopro-duel` 条目加入各自的 MCP 配置（例如 Gemini CLI 可用用户目录下的 `.gemini/settings.json`，其他客户端按各自配置文件路径合并即可）。已有配置时合并相应条目，保留原来的内容。重新打开客户端，允许加载你刚添加的 MCP 服务。
3. 用 706 客户端进入 `121.4.34.71:7911`，建一个普通房。把实际房名填进下面这句话发给 AI。两边准备好后，由玩家按开始。

> 用 ygopro-duel 加入我建好的普通房「我的房名」，昵称用「[AI] 对手」。每次按工具给的合法选项自己判断，打到决斗结束后再复盘。

首次启动会从 [OCG 1103 Nexus](https://ocg1103nexus.com/) 下载并校验卡库、提示文本和禁限表，缓存到 `%LOCALAPPDATA%\ygopro-duel-mcp`。默认使用植物同调示例牌组。要换自己的卡组，在 MCP 配置的 `args` 末尾加上 `"--deck", "卡组的绝对路径.ydk"`，或开打前让 AI 通过 `get_deck` 和 `set_deck` 查看、调整。使用其他语言可加 `--lang en-US`、`ja-JP` 或 `ko-KR`。

本机对战时，先用 706 客户端创建局域网房，再把 `127.0.0.1`、房间端口及房名（如有）告诉 AI。同一台电脑上要由两个 AI 控制两席时，启动两个独立的 MCP 会话。服务只默认加入指定的普通房，`TT` 等匹配入口不可用于默认社区服务器。

## 源码与打包

需要 Node.js 24。运行 `npm ci`、`npm test`。MCP 客户端的启动命令为 `node`，参数为 `dist/src/mcp.js` 的绝对路径。已有 1103 资源时可以加 `--env <资源目录>`，并用 `--deck <牌组.ydk>` 指定卡组。

Windows 打包运行 `npm run pack:win -- -OutputDirectory <空输出目录>`。脚本校验并打包官方 Node.js x64 运行时，只安装锁定的运行时依赖。工具协议见 [局面与操作](docs/observation.md)，实测组合见 [兼容性记录](docs/compatibility.md)，独立 706 回环房主见 [构建说明](scripts/build-loopback/README.md)。

也可手动接 OpenAI 兼容接口或本地模型。以下示例使用玩家自己的本地模型。使用需要 API Key 的接口时，可加 `--api-key-env OPENAI_API_KEY` 从环境变量读取。

```text
node dist/src/autoplay.js --deck my.ydk --env <资源目录> --port <本机房间端口> --endpoint http://127.0.0.1:11434/v1 --model qwen3:8b
```

## License

[GPL-2.0-only](LICENSE). The loopback patch targets [mycard/ygopro](https://github.com/mycard/ygopro/tree/5e63f18). The portable ZIP includes Node.js under its own license. The starter deck and card data come from the OCG 1103 Nexus project. Yu-Gi-Oh! is a trademark of its respective rights holder.

## English quick start

Extract the Windows x64 ZIP, run `generate-mcp-config.cmd`, and add the generated MCP entry to your AI client. For Codex, copy the generated TOML section into `%USERPROFILE%\.codex\config.toml`. For JSON-based clients, merge the entry under `mcpServers`. Restart the client, create a named ordinary room on `121.4.34.71:7911` in the 706 client, and ask your AI to join that exact room using `ygopro-duel`. The first launch downloads and checks the card data. A starter deck is included. Pass `--lang en-US` to use English card text.
