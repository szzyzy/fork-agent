# ForkAgent

<p align="center">
  <strong>一个零依赖、可自由换模型、改坏能一键回滚的终端 AI 编程助手（Bun + TypeScript）</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/runtime-Bun%20%3E%3D1.2-f472b6?style=flat-square" alt="Bun" />
  <img src="https://img.shields.io/badge/language-TypeScript-3178c6?style=flat-square" alt="TypeScript" />
  <img src="https://img.shields.io/badge/runtime%20deps-0-10b981?style=flat-square" alt="Zero Runtime Dependencies" />
  <img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" />
</p>

写一个能调工具的 Agent 只要几十行代码，但要放心让 AI 进真实项目改代码，难的是可控性。**ForkAgent** 用纯 Bun + TypeScript 从零手写（**0 第三方运行时依赖**），把多模型路由、改前快照、会话分叉、长期记忆和工作流都做进了轻量单文件里。

## 为什么用 ForkAgent

- **不锁厂商，又快又省**：自由混搭 DeepSeek / Claude / Gemini / OpenAI / Ollama 或私有网关；支持 `/model-detection` 主动探测模型能力，纯问答自动走无工具极速小脑，改代码走强模型，支持 Prompt 缓存计费与日预算熔断。
- **改代码有后悔药、权限引擎与防越权护栏**：内置**防越权写护栏（`/guard`，默认 `auto`）**，方案讨论/只读问答阶段自动物理裁剪写工具或写前弹窗确认，杜绝激进模型聊着方案顺手改完代码；也可先用 `/grill-me` 聊清需求、`/plan` 确认方案再动手；写文件前后内联彩色 Diff，`/permissions` 引擎实时护航（拦截时可人工同意、按 `p` 改放行范围、跳过或结束）；每次改动自动快照，随时 `/diff`、`/undo` 或 `/rewind` 对话与文件同步回溯。
- **对话可分叉，越用越懂你**：像 Git 一样用 `/fork` 开分支试错而不污染主线；支持 `@file`/`@dir/` 逐层钻取预装载、SQLite FTS5 长期记忆自动召回、外部 Skills（`skills.extra_dirs`）与双层可复制的持久化自学引擎（`/learn stats|export|import`）。
- **AI-Native 自治闭环与评测基准**：`/goal` 与无头 `--goal` / `--goal-file` 支持 Spec-First 契约、多 `--verify` 硬门禁、证据驱动 DoD 软验收、防作弊扫描、`forbidden_paths` 禁改守卫与同错自动快照回滚；结束自动生成决策级交付卡，配合 `/eval capture` 与 `bun run eval:tasks`（`--gold` / `--save` / `--compare`）形成“编码 → 验收 → 沉淀回归集”的完整闭环。
- **零黑盒，形态全**：全部源码白盒可控，可编译成单文件二进制；自带终端 REPL、无头管道（`-p` / `--goal`）、Web UI（`--serve`），支持 MCP、Subagent 与热重载插件。

## 快速开始

**一键安装（macOS / Linux）：**

```bash
curl -fsSL https://raw.githubusercontent.com/szzyzy/fork-agent/main/scripts/install.sh | bash
```

> Windows 可在 [GitHub Releases](https://github.com/szzyzy/fork-agent/releases) 下载单文件可执行程序。

**源码运行（需 [Bun](https://bun.sh/) >= 1.2）：**

```bash
git clone https://github.com/szzyzy/fork-agent.git && cd fork-agent
bun start -- --init   # 交互式配置模型 API Key
bun start             # 启动终端交互
```

## 日常怎么用

在 REPL 里最常用的几个动作：

```text
/grill-me 重构认证模块          # 先逐题对齐需求，再生成方案
/proceed --ask                 # 批准方案，写入前展示彩色 Diff 逐次确认
/permissions report            # 扫描当前项目关联路径的 ACCEPT / REJECT 影响
/diff  /undo  /rewind <节点>   # 查看改动，一键回滚或对话+文件同步回溯
/fork                          # 分叉当前对话，换个思路试错
/goal 补齐单测并跑通 bun test              # 多轮自动推进直到验证通过（结束输出交付卡）
/goal --spec specs/auth.md                 # 按 Spec 契约执行（含多 verify / DoD / 禁改路径）
/eval capture --verify "bun test" 复现说明  # 将当前踩坑会话脱敏沉淀为 Eval 回归用例
/learn stats                               # 查看自适应学习账本（支持 pin/mute/export/import）
```

常用命令行模式：

```bash
forkagent -s                                           # 恢复最近的历史会话
forkagent -p "总结最近改动"                              # 无头单次执行 / 接入 CI 管道
forkagent --goal "修复并发竞态" --verify "bun test" -o json  # 无头自治闭环并输出 JSON 交付卡
forkagent --goal-file specs/auth.md                    # 从 Spec 契约文件启动无人值守开发
forkagent --serve                                      # 启动内置 Web UI
forkagent --doc                                        # 浏览器打开本地文档中心
forkagent --upgrade                                    # 一键检查并升级（支持 rollback）
bun run eval:tasks --gold                              # 0-token 离线校验 Task Eval 基准题目
bun run eval:tasks --save                              # 实跑端到端编码基准并落盘报告（支持 --compare）
```

## 文档

- [完整使用手册](./docs/USER_GUIDE.md) — 命令、范式、工作流与进阶配置
- [设计与实现理念（含开源 Agent 对比）](./docs/ARCHITECTURE_AND_DESIGN.md) — 核心哲学、架构分层与主流开源 Agent 横向对比
- [插件开发指南](./docs/PLUGIN_DEV.md) · [MCP 接入](./docs/MCP_GUIDE.md) · [多代理 Subagent](./docs/SUBAGENT_GUIDE.md) · [RPC & Web UI](./docs/RPC_GUIDE.md)
- [工程规范 (`AGENTS.md`)](./AGENTS.md) · [更新日志 (`CHANGELOG.md`)](./CHANGELOG.md) · [贡献指南 (`CONTRIBUTING.md`)](./CONTRIBUTING.md)

## License

[MIT](./LICENSE)
