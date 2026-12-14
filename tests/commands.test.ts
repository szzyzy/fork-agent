import { describe, expect, test } from "bun:test";
import {
  computeSlashCompletions,
  formatHelpText,
  SLASH_COMMANDS,
} from "../src/cli/commands.ts";

const mockCtx = {
  getPromptProfiles: () => [
    { name: "coding", filePath: "/p/coding.md", summary: "Coding 默认模式", source: "builtin" as const },
    { name: "research", filePath: "/p/research.md", summary: "代码调研模式", source: "builtin" as const },
    { name: "review", filePath: "/p/review.md", summary: "代码审查模式", source: "builtin" as const },
  ],
  getSkills: () => [
    {
      name: "git-commit-review",
      description: "提交前自检",
      filePath: "/s/git/SKILL.md",
      dirPath: "/s/git",
      resources: [],
      source: "builtin" as const,
    },
    {
      name: "skill-creator",
      description: "创建或更新 Skill",
      filePath: "/s/creator/SKILL.md",
      dirPath: "/s/creator",
      resources: [],
      source: "builtin" as const,
    },
  ],
  getCachedModels: () => [
    { id: "auto/glm-5.4", label: "GLM-5.4" },
    { id: "auto/deepseek-v4.1-flash", label: "DeepSeek Flash" },
  ],
  getSessions: () => [
    {
      sessionId: "20261213-132501-a1b2",
      filePath: "/s/1.jsonl",
      createdAt: new Date().toISOString(),
      updatedAt: Date.now(),
      title: "排查CPU型号",
      nodeCount: 4,
      branchCount: 1,
    },
  ],
};

describe("Slash 命令自动补全与 desc 说明", () => {
  test("一级补全：唯一前缀直接补全，多匹配返回带 desc 的候选清单", () => {
    const unique = computeSlashCompletions("/tr", mockCtx);
    expect(unique.completions).toEqual(["/tree "]);
    expect(unique.candidates[0]?.desc).toContain("会话树");

    const multi = computeSlashCompletions("/s", mockCtx);
    const names = multi.candidates.map((c) => c.value.trim());
    expect(names).toContain("/sessions");
    expect(names).toContain("/skill");
    expect(multi.candidates.every((c) => c.desc.length > 0)).toBe(true);
  });

  test("二级参数补全：/prompt、/skill、/learn -u、/model 均返回对应候选与 desc", () => {
    const promptRes = computeSlashCompletions("/prompt re", mockCtx);
    expect(promptRes.completions).toEqual(["research", "review"]);
    expect(promptRes.candidates[0]?.desc).toBe("代码调研模式");

    const skillRes = computeSlashCompletions("/skill g", mockCtx);
    expect(skillRes.completions).toEqual(["git-commit-review"]);
    expect(skillRes.candidates[0]?.desc).toBe("提交前自检");

    const learnUpdateRes = computeSlashCompletions("/learn -u s", mockCtx);
    expect(learnUpdateRes.completions).toEqual(["skill-creator"]);

    const modelRes = computeSlashCompletions("/model auto/g", mockCtx);
    expect(modelRes.completions).toEqual(["auto/glm-5.4"]);

    const resumeRes = computeSlashCompletions("/resume 2026", mockCtx);
    expect(resumeRes.completions).toEqual(["20261213-132501-a1b2"]);
    expect(resumeRes.candidates[0]?.desc).toContain("排查CPU型号");

    // /s 别名与 /proceed Plan 文件名补全 + /goal show 补全
    const sRes = computeSlashCompletions("/s 2026", mockCtx);
    expect(sRes.completions).toEqual(["20261213-132501-a1b2"]);

    const proceedPlanRes = computeSlashCompletions("/proceed plan-", {
      ...mockCtx,
      getPlans: () => [
        {
          filePath: "/p/plan-abc.md",
          fileName: "plan-abc.md",
          status: "pending",
          sessionId: "abc",
          nodeId: "n1",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          summary: "重构方案",
          body: "# 重构方案",
          remainingDays: 3,
          remainingHours: 72,
        },
      ],
    });
    expect(proceedPlanRes.completions).toEqual(["plan-abc.md "]);

    const goalShowRes = computeSlashCompletions("/goal sh", mockCtx);
    expect(goalShowRes.completions).toEqual(["show "]);

    // /checkout、/fork 节点与标签补全 + /sessions rm 会话补全
    const coRes = computeSlashCompletions("/checkout ", {
      ...mockCtx,
      getCheckoutTargets: () => [
        { value: "v1", label: "🏷 v1", desc: "-> [abc12345] user: hello" },
      ],
    });
    expect(coRes.completions).toEqual(["v1", "root"]);

    const forkRes = computeSlashCompletions("/fork v", {
      ...mockCtx,
      getCheckoutTargets: () => [
        { value: "v1", label: "🏷 v1", desc: "-> [abc12345] user: hello" },
      ],
    });
    expect(forkRes.completions).toEqual(["v1"]);

    const rmSessRes = computeSlashCompletions("/sessions rm 2026", mockCtx);
    expect(rmSessRes.completions).toEqual(["20261213-132501-a1b2"]);

    const nameRes = computeSlashCompletions("/na", mockCtx);
    expect(nameRes.completions).toEqual(["/name "]);
    const nameResetRes = computeSlashCompletions("/name r", mockCtx);
    expect(nameResetRes.completions).toEqual(["reset"]);
  });

  test("所有命令均具备非空 desc，且 formatHelpText 完整覆盖", () => {
    expect(SLASH_COMMANDS.every((c) => c.desc.trim().length > 0)).toBe(true);
    const help = formatHelpText();
    expect(help).toContain("/tree");
    expect(help).toContain("/learn");
    expect(help).toContain("Tab");
  });

  test("支持行内 $xxx 技能补全（含 desc）与 /技能名 一级直达补全", () => {
    // 行首 $ 补全全部技能
    const allDollar = computeSlashCompletions("$", mockCtx);
    expect(allDollar.completions).toEqual([
      "$git-commit-review ",
      "$skill-creator ",
    ]);
    expect(allDollar.candidates[0]?.desc).toBe("提交前自检");
    expect(allDollar.candidates[0]?.submitOnEnter).toBe(false);

    // 句子中间 $g 补全
    const midDollar = computeSlashCompletions("帮我改完代码后跑 $g", mockCtx);
    expect(midDollar.substring).toBe("$g");
    expect(midDollar.completions).toEqual(["$git-commit-review "]);

    // /git 一级补全直接命中 Skill 并带 [skill] desc，选中 Enter 立刻执行
    const slashSkill = computeSlashCompletions("/git", mockCtx);
    expect(slashSkill.completions).toEqual(["/git-commit-review "]);
    expect(slashSkill.candidates[0]?.desc).toContain("[skill]");
    expect(slashSkill.candidates[0]?.submitOnEnter).toBe(true);

    // /proceed、/plando 与 /grill-me 补全
    const proceedRes = computeSlashCompletions("/pro", mockCtx);
    expect(proceedRes.completions).toContain("/proceed ");
    const plandoArg = computeSlashCompletions("/plando ", mockCtx);
    expect(plandoArg.completions).toContain("--ask ");
    const grillRes = computeSlashCompletions("/gr", mockCtx);
    expect(grillRes.completions).toContain("/grill-me ");
    const planGrillRes = computeSlashCompletions("/plan /g", mockCtx);
    expect(planGrillRes.completions).toContain("/grill-me ");
  });

  test("/model 与 /fast-model 补全将当前已配置模型置顶并标注 isCurrent 与角色标签", () => {
    const ctxWithCurrent = {
      ...mockCtx,
      getCurrentModel: () => "auto/glm-5.4",
      getCurrentFastModel: () => "auto/deepseek-v4.1-flash",
    };

    const modelRes = computeSlashCompletions("/model ", ctxWithCurrent);
    expect(modelRes.candidates[0]?.value).toBe("auto/glm-5.4");
    expect(modelRes.candidates[0]?.isCurrent).toBe(true);
    expect(modelRes.candidates[0]?.desc).toContain("✓ 当前大脑");
    expect(modelRes.candidates[0]?.desc).toContain("GLM-5.4");
    expect(modelRes.candidates[1]?.value).toBe("auto/deepseek-v4.1-flash");
    expect(modelRes.candidates[1]?.isCurrent).toBe(false);
    expect(modelRes.candidates[1]?.desc).toContain("当前小脑");

    const fastRes = computeSlashCompletions("/fast-model ", ctxWithCurrent);
    expect(fastRes.candidates[0]?.value).toBe("auto/deepseek-v4.1-flash");
    expect(fastRes.candidates[0]?.isCurrent).toBe(true);
    expect(fastRes.candidates[0]?.desc).toContain("✓ 当前小脑");
    expect(fastRes.candidates[0]?.desc).toContain("DeepSeek Flash");
    expect(fastRes.candidates[1]?.value).toBe("auto/glm-5.4");
    expect(fastRes.candidates[1]?.isCurrent).toBe(false);
    expect(fastRes.candidates[1]?.desc).toContain("当前大脑");

    // 大小脑相同时，/fast-model 与 /model 均正确置顶并同时展示大小脑标签，且不丢元数据
    const sameCtx = {
      ...mockCtx,
      getCurrentModel: () => "auto/deepseek-v4.1-flash",
      getCurrentFastModel: () => "auto/deepseek-v4.1-flash",
    };
    const sameFast = computeSlashCompletions("/fast-model ", sameCtx);
    expect(sameFast.candidates[0]?.value).toBe("auto/deepseek-v4.1-flash");
    expect(sameFast.candidates[0]?.isCurrent).toBe(true);
    expect(sameFast.candidates[0]?.desc).toContain("✓ 当前小脑");
    expect(sameFast.candidates[0]?.desc).toContain("当前大脑");
    expect(sameFast.candidates[0]?.desc).toContain("DeepSeek Flash");

    // 当前配置模型不在网关缓存清单中时，仍作为首项展示
    const customCtx = {
      ...mockCtx,
      getCurrentModel: () => "custom/my-brain",
      getCurrentFastModel: () => "custom/my-fast",
    };
    const customFast = computeSlashCompletions("/fast-model ", customCtx);
    expect(customFast.candidates[0]?.value).toBe("custom/my-fast");
    expect(customFast.candidates[0]?.isCurrent).toBe(true);
    expect(customFast.candidates[0]?.desc).toBe("✓ 当前小脑");
  });

  test("/theme、/prompt、/provider use、/pattern 补全置顶并标注当前生效项", () => {
    const ctx = {
      ...mockCtx,
      getThemes: () => [
        { name: "tokyo-night", description: "暗蓝护眼", filePath: "/t/tn.yml", source: "builtin" as const },
        { name: "dracula", description: "吸血鬼紫", filePath: "/t/dr.yml", source: "builtin" as const },
      ],
      getCurrentTheme: () => "dracula",
      getCurrentPrompt: () => "review",
      getProviders: () => [
        { name: "openai", api: "openai" as const, baseUrl: "https://api.openai.com/v1", apiKey: "k" },
        { name: "zhipu", api: "openai" as const, baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKey: "k" },
      ],
      getCurrentProvider: () => "zhipu",
      getPatterns: () => [
        { name: "react", icon: "⚡", description: "默认单轮工具循环", run: async function* () {} },
        { name: "reflexion", icon: "🪞", description: "自省反思", run: async function* () {} },
      ],
      getCurrentPattern: () => "reflexion",
    };

    const themeRes = computeSlashCompletions("/theme ", ctx);
    expect(themeRes.candidates[0]?.value).toBe("dracula");
    expect(themeRes.candidates[0]?.isCurrent).toBe(true);
    expect(themeRes.candidates[0]?.desc).toBe("✓ 当前 · 吸血鬼紫");

    const promptRes = computeSlashCompletions("/prompt ", ctx);
    expect(promptRes.candidates[0]?.value).toBe("review");
    expect(promptRes.candidates[0]?.isCurrent).toBe(true);
    expect(promptRes.candidates[0]?.desc).toBe("✓ 当前 · 代码审查模式");

    const providerRes = computeSlashCompletions("/provider use ", ctx);
    expect(providerRes.candidates[0]?.value).toBe("zhipu");
    expect(providerRes.candidates[0]?.isCurrent).toBe(true);
    expect(providerRes.candidates[0]?.desc).toContain("✓ 当前");

    const patternRes = computeSlashCompletions("/pattern ", ctx);
    expect(patternRes.candidates[0]?.value).toBe("reflexion");
    expect(patternRes.candidates[0]?.isCurrent).toBe(true);
    expect(patternRes.candidates[0]?.desc).toBe("✓ 当前 · 自省反思");

    const modeRes = computeSlashCompletions("/mode ", {
      ...ctx,
      getCurrentMode: () => "plan",
    });
    expect(modeRes.candidates[0]?.value).toBe("plan");
    expect(modeRes.candidates[0]?.isCurrent).toBe(true);
    expect(modeRes.candidates[0]?.desc).toContain("✓ 当前");

    const thinkRes = computeSlashCompletions("/think ", {
      ...ctx,
      getCurrentReasoning: () => "high",
    });
    expect(thinkRes.candidates[0]?.value).toBe("high");
    expect(thinkRes.candidates[0]?.isCurrent).toBe(true);
    expect(thinkRes.candidates[0]?.desc).toContain("✓ 当前");

    const gateRes = computeSlashCompletions("/gate ", {
      ...ctx,
      getCurrentGate: () => "strict",
    });
    expect(gateRes.candidates[0]?.value).toBe("strict");
    expect(gateRes.candidates[0]?.isCurrent).toBe(true);
    expect(gateRes.candidates[0]?.desc).toContain("✓ 当前");
  });
});
