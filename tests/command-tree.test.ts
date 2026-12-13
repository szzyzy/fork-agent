import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeSlashCompletions,
  resolveSlashCommandHelp,
} from "../src/cli/commands.ts";
import {
  clipByTerminalWidth,
  parseArrowKey,
  shouldAutoOpenMenuOnInsert,
} from "../src/cli/prompt-input.ts";
import { resolveSelectorArg } from "../src/cli/selector-engine.ts";
import {
  computeFrecencyScore,
  fuzzyMatchCommandScore,
  loadCommandUsageStats,
  recordCommandUsage,
} from "../src/command/ranker.ts";
import {
  CommandRegistry,
  type CommandNode,
  resolveCommandTreeCompletions,
} from "../src/command/tree.ts";
import {
  loadUserPreferences,
  recordRecentCommand,
} from "../src/config/preferences.ts";
import type { PluginCommandSpec } from "../src/plugin/kernel.ts";

describe("去中心化命令注册中心与无限级递归补全/子帮助 (CommandRegistry)", () => {
  test("支持 4 级以上无限深度嵌套子命令、选项名与选项值递归补全且绝不泄漏父级菜单", () => {
    const reg = new CommandRegistry();
    const deployCmd: CommandNode = {
      name: "/cloud",
      desc: "云端资源管理",
      takesArgs: true,
      subcommands: [
        {
          name: "k8s",
          desc: "Kubernetes 集群管理",
          subcommands: [
            {
              name: "pod",
              desc: "Pod 操作",
              subcommands: [
                {
                  name: "restart",
                  desc: "重启指定 Pod",
                  takesArgs: true,
                  args: [
                    {
                      name: "podName",
                      desc: "Pod 名称",
                      required: true,
                      complete: () => [
                        { value: "api-0 ", label: "api-0", desc: "Running", submitOnEnter: false },
                        { value: "worker-1 ", label: "worker-1", desc: "Running", submitOnEnter: false },
                      ],
                    },
                  ],
                  options: [
                    {
                      flag: "--env",
                      valueHint: "<环境>",
                      desc: "目标环境",
                      choices: [
                        { value: "staging", label: "staging", desc: "预发环境" },
                        { value: "prod", label: "prod", desc: "生产环境" },
                      ],
                    },
                    { flag: "--force", desc: "强制立即重启" },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const dispose = reg.register(deployCmd);
    const root = reg.get("/cloud")!;

    // 第 1 级: /cloud -> k8s
    const l1 = resolveCommandTreeCompletions(root, "/cloud ");
    expect(l1.candidates.some((c) => c.value.trim() === "k8s")).toBe(true);

    // 第 2 级: /cloud k8s -> pod（不泄漏 k8s）
    const l2 = resolveCommandTreeCompletions(root, "/cloud k8s ");
    expect(l2.candidates.some((c) => c.value.trim() === "pod")).toBe(true);
    expect(l2.candidates.some((c) => c.value.trim() === "k8s")).toBe(false);

    // 第 3 级: /cloud k8s pod -> restart
    const l3 = resolveCommandTreeCompletions(root, "/cloud k8s pod ");
    expect(l3.candidates.some((c) => c.value.trim() === "restart")).toBe(true);

    // 第 4 级位置参数: /cloud k8s pod restart -> 仅提示位置参数 api-0 / worker-1，不抢弹 --env
    const l4 = resolveCommandTreeCompletions(root, "/cloud k8s pod restart ");
    expect(l4.candidates.some((c) => c.value === "api-0 ")).toBe(true);
    expect(l4.candidates.some((c) => c.value === "--env ")).toBe(false);
    expect(l4.candidates.some((c) => c.value.trim() === "restart")).toBe(false);

    // 显式输入 `-` 才弹出可用选项 --env / --force / --help
    const l4Opt = resolveCommandTreeCompletions(root, "/cloud k8s pod restart -");
    expect(l4Opt.candidates.some((c) => c.value === "--env ")).toBe(true);
    expect(l4Opt.candidates.some((c) => c.value === "--force ")).toBe(true);

    // 第 5 级选项值: /cloud k8s pod restart api-0 --env -> staging / prod
    const l5 = resolveCommandTreeCompletions(root, "/cloud k8s pod restart api-0 --env ");
    expect(l5.completions).toEqual(["staging", "prod"]);

    // 已使用的 --env 不再重复提示，仅提示未用的 --force 与 --help
    const l6 = resolveCommandTreeCompletions(root, "/cloud k8s pod restart api-0 --env prod --");
    expect(l6.candidates.some((c) => c.value.trim() === "--env")).toBe(false);
    expect(l6.candidates.some((c) => c.value.trim() === "--force")).toBe(true);

    // 任意深度子帮助自动生成
    const help3 = reg.resolveHelpRequest("/cloud", "k8s pod --help");
    expect(help3).toContain("用法: /cloud k8s pod");
    expect(help3).toContain("restart");

    const help4 = reg.resolveHelpRequest("/cloud", "k8s pod restart -h");
    expect(help4).toContain("用法: /cloud k8s pod restart");
    expect(help4).toContain("--env <环境>");
    expect(help4).toContain("podName <必填>");

    // 可逆注销
    dispose();
    expect(reg.get("/cloud")).toBeUndefined();
  });

  test("内置 /provider 与插件命令共享同一套无限级补全和子帮助引擎", () => {
    const customPluginCmd: PluginCommandSpec = {
      name: "/deploy",
      aliases: ["/dep"],
      desc: "自定义插件发布命令",
      takesArgs: true,
      subcommands: [
        {
          name: "rollback",
          desc: "回滚版本",
          takesArgs: true,
          options: [
            {
              flag: "--target",
              valueHint: "<版本>",
              desc: "目标版本号",
              choices: [
                { value: "v1.0.0", label: "v1.0.0", desc: "稳定版" },
                { value: "v1.1.0", label: "v1.1.0", desc: "最新版" },
              ],
            },
          ],
        },
      ],
      execute() {},
    };

    const ctx = {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
      getPluginCommands: () => [customPluginCmd],
    };

    // 插件命令通过别名 /dep 也能递归补全到 3 级选项值
    const pluginComp = computeSlashCompletions("/dep rollback --target ", ctx);
    expect(pluginComp.completions).toEqual(["v1.0.0", "v1.1.0"]);

    // 插件命令自动获得多层 --help 子帮助
    const pluginHelp = resolveSlashCommandHelp("/deploy", "rollback --help", [customPluginCmd]);
    expect(pluginHelp).toContain("用法: /deploy rollback");
    expect(pluginHelp).toContain("--target <版本>");

    // 内置 /provider add --help 自动输出该层子帮助
    const provHelp = resolveSlashCommandHelp("/provider", "add --help");
    expect(provHelp).toContain("/provider add");
    expect(provHelp).toContain("--api <协议>");
    expect(provHelp).toContain("--model <模型ID>");
  });

  test("输入 `/` 自动弹出菜单并按「🕒 最近使用 → ★ 常用精选 → 其余命令」智能排序", () => {
    // 1. 自动弹菜单触发条件
    expect(shouldAutoOpenMenuOnInsert("/", "/")).toBe(true);
    expect(shouldAutoOpenMenuOnInsert("/model ", " ")).toBe(true);
    expect(shouldAutoOpenMenuOnInsert("hello ", " ")).toBe(false);
    expect(shouldAutoOpenMenuOnInsert("src/", "/")).toBe(false);
    expect(shouldAutoOpenMenuOnInsert("$", "$")).toBe(true);
    expect(shouldAutoOpenMenuOnInsert("帮我用 @", "@")).toBe(true);
    expect(shouldAutoOpenMenuOnInsert("a@b", "@")).toBe(false);

    // 1b. 子命令/参数支持子串模糊匹配（如 `/model glm` 直接命中 `auto/glm-5.4`）
    const glmComp = computeSlashCompletions("/model glm", {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [
        { id: "auto/deepseek-v4.1-flash", label: "DeepSeek" },
        { id: "auto/glm-5.4", label: "GLM 5.4" },
      ],
    });
    expect(glmComp.completions).toEqual(["auto/glm-5.4"]);

    // 2. MRU 最近命令持久化
    const dir = mkdtempSync(join(tmpdir(), "forkagent-recent-cmd-"));
    try {
      const prefFile = join(dir, "preferences.yml");
      recordRecentCommand("/theme", prefFile);
      recordRecentCommand("/provider", prefFile);
      recordRecentCommand("/theme", prefFile); // 去重并置顶
      const loaded = loadUserPreferences(prefFile);
      expect(loaded.recentCommands).toEqual(["/theme", "/provider"]);

      // 3. 裸 `/` 排序：高频/最近使用带 🔥 常用，紧接新手精选带 ★ 精选
      const res = computeSlashCompletions("/", {
        getPromptProfiles: () => [],
        getSkills: () => [],
        getCachedModels: () => [],
        getRecentCommands: () => loaded.recentCommands ?? [],
      });
      expect(res.candidates[0]?.desc).toContain("🔥 常用");
      expect(res.candidates.some((c) => c.value.trim() === "/plan" && c.desc.includes("★ 精选"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("懂人性的智能排序算法：Frecency 胜过死板 MRU + 72h 衰减 + 实时场景感知 + 缩写模糊匹配", () => {
    const now = 1_750_000_000_000;
    const hour = 3600_000;

    // 1. Frecency vs 死板 MRU：经常用的 /plan (15次, 2小时前) 稳定压过 15 分钟前偶尔点过 1 次的 /theme
    const planScore = computeFrecencyScore({ count: 15, lastUsedAt: now - 2 * hour }, now);
    const themeScore = computeFrecencyScore({ count: 1, lastUsedAt: now - 0.25 * hour }, now);
    expect(planScore).toBeGreaterThan(themeScore);

    // 2. 指数时间衰减：30 天前的旧习惯平滑让位于今天频繁使用的新命令
    const oldHabit = computeFrecencyScore({ count: 10, lastUsedAt: now - 30 * 24 * hour }, now);
    const activeToday = computeFrecencyScore({ count: 4, lastUsedAt: now - 1 * hour }, now);
    expect(activeToday).toBeGreaterThan(oldHabit);

    // 3. 实时场景态势感知：
    // 3a. 刚出完 Plan 方案 -> /proceed 跃居第 1 且附带 ✨ 提示
    const planReady = computeSlashCompletions("/", {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
      getSituation: () => ({ llmConfigured: true, inPlanMode: true, hasPendingPlan: true }),
    });
    expect(planReady.candidates[0]?.value.trim()).toBe("/proceed");
    expect(planReady.candidates[0]?.desc).toContain("✨ 执行已生成方案");

    // 3b. 上下文占用 82% -> /compact 跃居第 1 主动提醒压缩
    const ctxHigh = computeSlashCompletions("/", {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
      getSituation: () => ({ llmConfigured: true, contextRatio: 0.82 }),
    });
    expect(ctxHigh.candidates[0]?.value.trim()).toBe("/compact");
    expect(ctxHigh.candidates[0]?.desc).toContain("82%");

    // 3c. 新用户未配模型 -> /init 跃居第 1
    const unconfigured = computeSlashCompletions("/", {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
      getSituation: () => ({ llmConfigured: false }),
    });
    expect(unconfigured.candidates[0]?.value.trim()).toBe("/init");
    expect(unconfigured.candidates[0]?.desc).toContain("首次必配");

    // 4. 人类打字缩写模糊匹配：/cfg -> /config，/fm -> /fast-model，且 /tr 不误伤 /restore
    expect(fuzzyMatchCommandScore("/cfg", "/config")).toBeGreaterThan(0);
    expect(fuzzyMatchCommandScore("/fm", "/fast-model")).toBeGreaterThan(0);
    expect(fuzzyMatchCommandScore("/tr", "/restore")).toBe(0);

    const cfgComp = computeSlashCompletions("/cfg", {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
    });
    expect(cfgComp.completions[0]).toBe("/config ");

    // 5. 频次与时间戳落盘统计
    const dir = mkdtempSync(join(tmpdir(), "forkagent-stats-"));
    try {
      const statsFile = join(dir, "command-stats.json");
      recordCommandUsage("/plan", now - 5000, statsFile);
      recordCommandUsage("/plan", now, statsFile);
      const loaded = loadCommandUsageStats(statsFile);
      expect(loaded["/plan"]?.count).toBe(2);
      expect(loaded["/plan"]?.lastUsedAt).toBe(now);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("统一 SelectorEngine 参数解析 + 全协议方向键识别 + 宽字符列宽截断", () => {
    // 1. 兼容普通 CSI、SS3 应用模式、Kitty 协议方向键，并忽略 key-release (:3)
    expect(parseArrowKey("\x1b[A")).toBe("up");
    expect(parseArrowKey("\x1b[B")).toBe("down");
    expect(parseArrowKey("\x1bOA")).toBe("up");
    expect(parseArrowKey("\x1bOB")).toBe("down");
    expect(parseArrowKey("\x1b[1;1A")).toBe("up");
    expect(parseArrowKey("\x1b[1;1:2B")).toBe("down");
    expect(parseArrowKey("\x1b[1;1:3A")).toBeNull();

    // 2. 按显示列宽精确截断中文宽字符
    expect(clipByTerminalWidth("你好世界测试", 7)).toBe("你好世…");
    expect(clipByTerminalWidth("short", 10)).toBe("short");

    // 3. SelectorEngine 统一参数解析：序号 / 精确 / 子串模糊 / 自定义透传
    const items = [
      { id: "auto/deepseek-v4.1-flash", description: "DeepSeek" },
      { id: "auto/glm-5.4", description: "GLM" },
      { id: "claude/claude-sonnet-4", description: "Claude" },
    ];
    expect(resolveSelectorArg("2", items).id).toBe("auto/glm-5.4");
    expect(resolveSelectorArg("glm-5.4", items).id).toBe("auto/glm-5.4");
    expect(resolveSelectorArg("sonnet", items).id).toBe("claude/claude-sonnet-4");
    expect(resolveSelectorArg("custom/my-model", items, true)).toEqual({
      matched: true,
      id: "custom/my-model",
      isCustom: true,
    });
    expect(resolveSelectorArg("nonexistent", items, false).matched).toBe(false);
  });
});
