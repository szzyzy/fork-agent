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

- **不锁厂商，又快又省**：自由混搭 DeepSeek / Claude / Gemini / OpenAI / Ollama 或私有网关；简单问答自动走快模型，改代码走强模型，支持 Prompt 缓存计费与日预算熔断。
- **改代码有后悔药**：先用 `/grill-me` 聊清需求、`/plan` 确认方案再动手；每次改文件前自动快照，随时 `/diff` 检查、`/undo` 一秒回滚。
- **对话可分叉，经验可复用**：像 Git 一样用 `/fork` 开分支试错而不污染主线；支持长期记忆、跨项目用户画像、Skills 与确定性 YAML 工作流。
- **零黑盒，形态全**：全部源码白盒可控，可编译成单文件二进制；自带终端 REPL、无头管道（`-p`）、Web UI（`--serve`），支持 MCP、Subagent 与热重载插件。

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
/proceed --ask                 # 批准方案，写入文件前逐次确认
/diff  /undo                   # 查看改动，不满意一键回滚
/fork                          # 分叉当前对话，换个思路试错
/goal 补齐单测并跑通 bun test    # 多轮自动推进直到验证通过
```

常用命令行模式：

```bash
forkagent -s                       # 恢复最近的历史会话
forkagent -p "总结最近改动"          # 无头单次执行 / 接入 CI 管道
forkagent --serve                  # 启动内置 Web UI
forkagent --doc                    # 浏览器打开本地文档中心
forkagent --upgrade                # 一键检查并升级（支持 rollback）
```

## 文档

- [完整使用手册](./docs/USER_GUIDE.md) — 命令、范式、工作流与进阶配置
- [插件开发指南](./docs/PLUGIN_DEV.md) · [MCP 接入](./docs/MCP_GUIDE.md) · [多代理 Subagent](./docs/SUBAGENT_GUIDE.md) · [RPC & Web UI](./docs/RPC_GUIDE.md)
- [工程规范 (`AGENTS.md`)](./AGENTS.md) · [更新日志 (`CHANGELOG.md`)](./CHANGELOG.md) · [贡献指南 (`CONTRIBUTING.md`)](./CONTRIBUTING.md)

## License

[MIT](./LICENSE)
