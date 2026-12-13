import { describe, expect, test } from "bun:test";
import {
  computeSlashCompletions,
  resolveSlashCommandHelp,
} from "../src/cli/commands.ts";
import {
  CommandRegistry,
  type CommandNode,
  resolveCommandTreeCompletions,
} from "../src/command/tree.ts";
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
});
