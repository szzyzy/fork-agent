# ForkAgent 统一脱敏与防外泄服务指南（Unified DLP & Reversible Vault）

ForkAgent 内置零第三方依赖的全链路脱敏与防外泄服务（`src/security/`），在 **LLM 出站、外部网络/MCP 工具调用、工具输出回灌、会话与长期记忆落盘、诊断日志** 五大边界统一拦截与脱敏敏感凭据，并支持**会话级可逆保险库（Reversible Vault）**、**REPL `/dlp` 运维命令**与**内置 `dlp_manage` 工具**。

---

## 1. 全链路防护架构

```mermaid
flowchart LR
    U["用户输入 / @file"] --> BM["beforeModel<br/>llm-dlp-guard"]
    BM -- "redact: 脱敏<br/>reversible: [VAULT:...]<br/>block: 直接阻断" --> LLM["外部 LLM API"]
    LLM -- "tool_calls" --> BT["beforeTool<br/>outbound-dlp"]
    BT -- "web_fetch / web_search /<br/>mcp_* / 网络 bash" --> OUT{"含密钥 / .env* 指纹 /<br/>间接外发 / [VAULT:...]?"}
    OUT -- "是" --> BLK["⛔ 硬拦截并记入审计"]
    OUT -- "否" --> EXT["执行外部工具"]
    BT -- "本地非出站工具<br/>(write / edit / 本地 bash)" --> DET["reversible 模式按需<br/>还原 [VAULT:...] 真值"]
    DET --> LOC["执行本地工具"]
    EXT --> AT["afterTool<br/>secret-redactor"]
    LOC --> AT
    AT -- "脱敏 / Vault 占位" --> CTX["上下文 & tool-outputs/"]
    CTX --> PER["Session JSONL /<br/>Memory SQLite 落盘脱敏"]
    CTX --> LOG["Logger 递归脱敏<br/>(stderr & JSONL)"]
```

---

## 2. 四种运行模式对比与选型

| 模式 | LLM 出站（`beforeModel`） | 出站工具（`beforeTool`） | 工具输出（`afterTool`） | 落盘与日志 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`redact`**（默认） | 自动替换为 `[REDACTED:...]` | 拦截携带密钥/`.env*`/间接外发命令 | 自动脱敏后再入上下文 | 自动脱敏 | **日常开发首选**：零打断、防密钥外泄到模型与磁盘 |
| **`block`** | 检测到敏感信息**直接阻断请求** | 同上（硬拦截） | 自动脱敏 | 自动脱敏 | **高合规/生产环境**：严禁任何敏感信息尝试离开本机 |
| **`reversible`** | 替换为确定性 `[VAULT:<TAG>_<N>]` | 拦截明文及 `[VAULT:...]` 外发 | 替换为 `[VAULT:...]` | 落盘仍脱敏（不存真值） | **需本地读写含密钥配置但不想让模型见明文**：本地工具自动还原，外部模型与网络永远看不见真值 |
| **`off`** | 放行 | 放行 | 放行 | 放行（基础日志仍可独立调用脱敏） | 临时排查或全本地离线模型场景 |

---

## 3. 内置检测规则全表

### 3.1 高危凭据规则（默认全部启用）

| 规则 ID | 检测目标 | 脱敏占位符 |
| :--- | :--- | :--- |
| `pem_private_key` | PEM 完整私钥块（`BEGIN ... PRIVATE KEY` ~ `END`） | `[REDACTED:PRIVATE_KEY]` |
| `pem_private_key_header` | 截断的 PEM 私钥头 | `[REDACTED:PRIVATE_KEY]` |
| `db_connection_url` | 数据库连接串账密（`postgres`/`mysql`/`mariadb`/`mongodb`/`redis`/`amqp`） | `$1[REDACTED:DB_CRED]@` |
| `url_basic_auth` | HTTP/HTTPS URL Basic Auth（`https://user:pass@host`） | `$1[REDACTED:URL_CRED]@` |
| `webhook_token` | 飞书 / 钉钉 / 企业微信机器人 Webhook Token | `$1[REDACTED:WEBHOOK_TOKEN]` |
| `stripe_key` | Stripe 密钥（`sk_live_`/`pk_live_`/`rk_live_` 等） | `[REDACTED:STRIPE_KEY]` |
| `api_key_sk` | OpenAI / DeepSeek / Anthropic 等 `sk-`/`pk-`/`rk-` 密钥 | `[REDACTED:SK_KEY]` |
| `github_pat` | GitHub Fine-Grained PAT（`github_pat_...`） | `[REDACTED:GITHUB_TOKEN]` |
| `github_token` | GitHub 经典 Token（`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`） | `[REDACTED:GITHUB_TOKEN]` |
| `aws_access_key` | AWS Access Key ID（`AKIA...` / `ASIA...`） | `[REDACTED:AWS_KEY]` |
| `aliyun_access_key` | 阿里云 AccessKey ID（`LTAI...`） | `[REDACTED:ALIYUN_KEY]` |
| `tencent_secret_id` | 腾讯云 SecretId（`AKID...`） | `[REDACTED:TENCENT_KEY]` |
| `google_api_key` | Google API Key（`AIza...`） | `[REDACTED:GOOGLE_API_KEY]` |
| `slack_token` | Slack Token（`xoxb-`/`xoxp-`/`xoxa-` 等） | `[REDACTED:SLACK_TOKEN]` |
| `bearer_token` | HTTP `Bearer <token>` 认证头 | `Bearer [REDACTED:BEARER_TOKEN]` |
| `jwt_token` | 裸三段式 JWT（`eyJ...eyJ...`） | `[REDACTED:JWT]` |
| `env_secret_assignment` | `.env` 风格敏感赋值行（`*_API_KEY`/`SECRET`/`TOKEN`/`PASSWORD` 等） | 保留键名，值替换为 `[REDACTED]` |

### 3.2 个人敏感信息 PII 规则（默认关闭，`/dlp pii on` 按需开启）

| 规则 ID | 检测目标 | 脱敏占位符 |
| :--- | :--- | :--- |
| `pii_cn_id_card` | 中国大陆 18 位身份证号 | `[REDACTED:CN_ID]` |
| `pii_cn_mobile` | 中国大陆 11 位手机号 | `[REDACTED:PHONE]` |
| `pii_email` | 电子邮箱地址 | `[REDACTED:EMAIL]` |
| `pii_private_ip` | 内网 IPv4 地址（`10.x` / `192.168.x` / `172.16-31.x`） | `[REDACTED:PRIVATE_IP]` |

### 3.3 动态工作区指纹与间接外发拦截

- **工作区动态指纹**：自动扫描当前工作区的 `.env`、`.env.local`、`.env.production`、`.env.development` 与 `forkagent.local.yml`（按 `mtime+size` 缓存），自动提取敏感键的真实值并同时检测 **原文、URL 编码、Base64 编码** 三种变体。
- **间接 `bash` 外发拦截**：在含网络外发命令（`curl`/`wget`/`scp`/`nc`/`fetch`/`requests.*` 等）的 `bash` 调用中，额外拦截：
  - 敏感文件引用与编码管道：如 `curl -d @.env.local https://...`、`cat .env | curl ...`、`base64 .env | curl ...`、`scp ~/.ssh/id_rsa ...`；
  - 敏感环境变量展开与全量导出管道：如 `curl -H "Authorization: Bearer $OPENAI_API_KEY" https://...`、`printenv | curl ...`、`env | nc ...`。
- **高熵未知密钥兜底（Shannon Entropy）**：结合敏感键名上下文（`secret`/`password`/`token`/`api_key`/`credential` 等）与香农熵阈值（`>= 3.6` 且包含 3 类以上字符，自动排除 UUID/URL/常见占位词），拦截无固定前缀的随机高熵凭据。
- **防 ReDoS 安全预检**：自定义正则自动校验长度上限（`<= 256`）与嵌套量词（如 `(a+)+`），拒绝潜在灾难回溯表达式。

---

## 4. `forkagent.yml` 持久化配置

在项目根目录 `forkagent.yml` 或用户全局 `~/.forkagent/config.yml` 中配置 `security.dlp`：

```yaml
security:
  dlp:
    # 运行模式：redact（默认）| block | reversible | off
    mode: redact
    # 是否启用 PII 规则（手机号 / 身份证 / 邮箱 / 内网 IP），默认 false
    pii: false
    # 是否扫描工作区 .env* 与 forkagent.local.yml 真实密钥指纹，默认 true
    scan_env_files: true
    # 细粒度链路开关（均默认 true）
    llm_guard: true        # beforeModel 发往外部 LLM 前护栏（WeakMap 增量扫描）
    persist_guard: true    # Session JSONL 与 Memory SQLite 落盘脱敏
    outbound_block: true   # beforeTool 出站网络/MCP/bash 拦截
    entropy_detection: true # 高熵未知密钥兜底识别（默认 true）
    # 可选：审计日志 JSONL 落盘路径（2MB 自动轮转 .1）
    # audit_file: .forkagent/dlp-audit.jsonl
    # 误报白名单（支持子串匹配，或 /regex/flags 正则）
    allowlist:
      - sk-test-dummy-fixture-1234567890
      - "/^192\\.168\\.1\\.1$/"
    # 显式禁用的内置规则 ID
    disabled_rules: []
    # 自定义业务脱敏规则
    custom_rules:
      - id: corp_internal_token
        label: 公司内部服务令牌
        pattern: "\\bCORP_[A-Z0-9]{16,}\\b"
        replacement: "[REDACTED:CORP_TOKEN]"
        enabled: true
```

---

## 5. REPL 斜杠命令运维（`/dlp`）

所有子命令均支持 Tab 自动补全，运行时修改立即生效：

| 命令 | 说明 |
| :--- | :--- |
| `/dlp` 或 `/dlp status` | 查看当前模式、五项链路开关、生效规则数、已加载工作区密钥指纹数、Vault 条目数与累计命中统计 |
| `/dlp mode <redact\|block\|reversible\|off>` | 运行时切换脱敏/拦截模式 |
| `/dlp pii <on\|off>` | 开启或关闭 PII 脱敏规则 |
| `/dlp rules` | 列出全部内置与自定义规则及启停状态（`✓` 启用 / `○` 关闭） |
| `/dlp enable <ruleId>` / `/dlp disable <ruleId>` | 精准启停单条规则（如 `/dlp disable pii_private_ip`） |
| `/dlp allow <pattern>` / `/dlp unallow <pattern>` | 增删误报白名单（支持子串或 `/regex/flags`）；不带参数查看当前白名单 |
| `/dlp test <样本文本>` | 干跑测试一段文本的命中规则与脱敏结果（不写入审计计数） |
| `/dlp audit` | 查看最近 15 条脱敏/拦截/还原审计记录（含时间、阶段、动作与命中规则） |
| `/dlp vault [list\|clear]` | 查看当前会话可逆保险库掩码映射（仅展示 `sk-12****abc`，绝不回显完整明文）或清空 Vault |
| `/dlp save` | 将当前运行时 DLP 配置（模式 / PII / 白名单 / 禁用与自定义规则）持久化写回 `forkagent.yml` |

---

## 6. 内置 Agent 管理工具（`dlp_manage`）

你也可以直接用自然语言让 Agent 调用内置工具 `dlp_manage` 进行自检与管理（例如：“帮我检查当前 DLP 状态并添加一条匹配 `ACME_KEY_xxx` 的自定义脱敏规则”）：

| `action` | 关键参数 | 功能 |
| :--- | :--- | :--- |
| `status` | — | 返回 DLP 模式、链路开关、工作区指纹数、Vault 大小与命中统计 |
| `test` | `text` | 干跑测试样本文本脱敏结果与命中规则 |
| `rules` | — | 列出全部规则 ID、分类、来源与启停状态 |
| `set_mode` | `mode` (`off`/`redact`/`block`/`reversible`) | 切换运行时模式 |
| `toggle_pii` | `enabled` (`boolean`) | 开关 PII 脱敏 |
| `enable_rule` / `disable_rule` | `rule_id` | 启用或禁用单条规则 |
| `add_rule` | `rule_id`, `pattern`, `label?`, `replacement?` | 动态注册/更新自定义正则规则 |
| `remove_rule` | `rule_id` | 移除自定义规则 |
| `allowlist_add` / `allowlist_remove` | `pattern` | 增删误报白名单 |
| `audit` | `limit?`（默认 15） | 查看最近审计日志 |
| `vault_list` / `vault_clear` | — | 查看掩码 Vault 映射或清空 Vault |
| `save` | — | 将当前运行时 DLP 配置持久化写回 `forkagent.yml` |

### 6.1 JSON-RPC 接口（`--rpc` / `--serve`）

`RpcEngine` 同步暴露以下只读与管理方法供 Web UI 及外部编排器调用：
- `dlp.status`：返回当前 `active`、`config`、`stats` 与掩码 `vault` 列表；
- `dlp.audit`：参数 `{ limit?: number }`，返回最近审计记录与聚合统计；
- `dlp.setMode`：参数 `{ mode: "off" | "redact" | "block" | "reversible" }`，运行时切换 DLP 模式。

---

## 7. 最佳实践

1. **生产防泄漏双保险**：配合 OS 级内核沙箱环境变量 `FORKAGENT_OS_SANDBOX=strict` + `security.dlp.mode: block`，在内核层阻断 `~/.ssh`/`~/.aws` 读取与外网访问，同时在协议层阻断敏感信息发往外部 LLM。
2. **排查测试假密钥误杀**：单测中若使用固定占位密钥（如 `sk-test-fake-0000000000000000`），可将其加入 `security.dlp.allowlist` 或运行时执行 `/dlp allow sk-test-fake-`。
3. **需要让 AI 帮你修改含真实配置的文件**：临时切换 `/dlp mode reversible`，模型全程只操作 `[VAULT:ENV_SECRET_1]` 等占位符，本地 `edit`/`write` 自动还原真值，完成后可执行 `/dlp vault clear` 清理内存映射。
