import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdaptiveLearner } from "../src/agent/adaptive-learner.ts";
import { detectMetaIntent } from "../src/agent/meta-intent.ts";
import {
  classifyByRules,
  classifyRoute,
  DEFAULT_ROUTING_CONFIG,
  resolveRouteDecision,
} from "../src/agent/model-router.ts";
import { extractInlineSkillMentions, prefilterSkills } from "../src/agent/skill-router.ts";
import { discoverSkills, type SkillMeta } from "../src/agent/skills.ts";
import { computeSlashCompletions } from "../src/cli/commands.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeMockSkill(name: string, desc: string): SkillMeta {
  return {
    name,
    description: desc,
    filePath: `/tmp/${name}/SKILL.md`,
    dirPath: `/tmp/${name}`,
    resources: [],
    source: "project",
  };
}

describe("自适应学习引擎 (AdaptiveLearner) 与持久化进化", () => {
  test("持久化记录技能偏好、成功率与关键词共现，并自动置顶常用技能", () => {
    const dir = makeTempDir("forkagent-adaptive-");
    const file = join(dir, "adaptive-routing.json");
    const skills = [
      makeMockSkill("alpha", "通用工具"),
      makeMockSkill("dual-push", "同步推送 Gitee 和 GitHub"),
      makeMockSkill("tdd", "测试驱动开发"),
    ];

    const learner = new AdaptiveLearner(file);
    learner.recordSkillUse("dual-push", "同步推送到 github", "selected");
    learner.recordSkillUse("dual-push", "同步推送到 github", "success");
    learner.recordSkillUse("dual-push", "发布到 github", "success");
    learner.recordSkillUse("alpha", "试试", "failure");

    // 重新实例化验证磁盘持久化
    const reloaded = new AdaptiveLearner(file);
    const ranked = reloaded.rankSkills(skills, "推送到 github");
    expect(ranked[0]!.name).toBe("dual-push");
    expect(ranked[ranked.length - 1]!.name).toBe("alpha");

    const sum = reloaded.getSummary();
    expect(sum.trackedSkills).toBe(2);
    expect(sum.topSkills[0]?.name).toBe("dual-push");

    // 重置后清空
    reloaded.reset();
    expect(reloaded.getSummary().trackedSkills).toBe(0);
  });

  test("快慢车道自纠偏：慢车道多次 0 工具短答后自动建议走快车道，快车道报错后切回慢车道", async () => {
    const dir = makeTempDir("forkagent-route-bias-");
    const learner = new AdaptiveLearner(join(dir, "adaptive.json"));
    const query = "聊聊微前端架构演进趋势";

    learner.recordRouteOutcome(query, "slow", {
      toolCalls: 0,
      hadToolError: false,
      outputChars: 240,
    });
    expect(learner.getRouteBias(query)).toBeNull(); // 1 次不够保守阈值

    learner.recordRouteOutcome(query, "slow", {
      toolCalls: 0,
      hadToolError: false,
      outputChars: 200,
    });
    expect(learner.getRouteBias(query)).toBe("fast");

    const routed = await classifyRoute({
      userQuery: query,
      routing: DEFAULT_ROUTING_CONFIG,
      rulesOnly: true,
      adaptiveLearner: learner,
    });
    expect(routed.tier).toBe("simple");

    // 快车道报错后立刻纠偏回慢车道
    learner.recordRouteOutcome(query, "fast", {
      toolCalls: 1,
      hadToolError: true,
      outputChars: 120,
    });
    expect(learner.getRouteBias(query)).toBe("slow");
  });
});

describe("4 层感知管线（L0 元意图 / L2 无工具极速档 / L3 extra_dirs & @skill 兼容）", () => {
  test("L0 detectMetaIntent 精准拦截空问技能、不误伤具体任务与多轮追问", () => {
    expect(detectMetaIntent("帮我看看用什么技能来做", 0)?.kind).toBe("skill_picker");
    expect(detectMetaIntent("有哪些技能", 0)?.kind).toBe("skill_picker");
    expect(detectMetaIntent("帮我看看用什么技能来做 PR 审查", 0)).toBeNull();
    expect(detectMetaIntent("用什么技能来做", 2)).toBeNull();
  });

  test("L2 纯概念问答与元咨询命中 chat_only 无工具极速档 (toolFilter=none)", () => {
    const cls = classifyByRules("解释一下什么是闭包");
    expect(cls?.tier).toBe("simple");
    expect(cls?.noTools).toBe(true);
    const dec = resolveRouteDecision({
      classification: cls!,
      mainModel: "main",
      fastModel: "fast",
      routing: DEFAULT_ROUTING_CONFIG,
    });
    expect(dec.lane).toBe("fast");
    expect(dec.toolFilter).toBe("none");

    // 带本地文件锚点时不关工具
    const fileCls = classifyByRules("帮我看看 package.json 的内容");
    expect(fileCls?.tier).toBe("simple");
    expect(fileCls?.noTools).toBeUndefined();
  });

  test("L3 discoverSkills 支持 extraDirs 外部目录发现，且 extractInlineSkillMentions 兼容 $/@/@skill:", () => {
    const dir = makeTempDir("forkagent-extradirs-");
    const extraRoot = join(dir, "ext-skills");
    mkdirSync(join(extraRoot, "dual-push"), { recursive: true });
    writeFileSync(
      join(extraRoot, "dual-push", "SKILL.md"),
      "---\nname: dual-push\ndescription: 双端推送技能\n---\n# steps\n",
      "utf-8",
    );

    const found = discoverSkills(dir, {
      includeBuiltin: false,
      includeGlobal: false,
      extraDirs: [extraRoot],
    });
    expect(found.map((s) => s.name)).toContain("dual-push");

    expect(extractInlineSkillMentions("用 $dual-push 推一下", found)).toHaveLength(1);
    expect(extractInlineSkillMentions("用 @dual-push 推一下", found)).toHaveLength(1);
    expect(extractInlineSkillMentions("用 @skill:dual-push 推一下", found)).toHaveLength(1);

    // prefilterSkills 接受 adaptiveLearner 加权
    const learner = new AdaptiveLearner(join(dir, "a.json"));
    learner.recordSkillUse("dual-push", "推代码", "success");
    const picked = prefilterSkills(found, "推代码", 5, learner);
    expect(picked[0]?.name).toBe("dual-push");
  });

  test("commands.ts 支持 @skill: 补全、@<技能名> 兼容补全与 /learn stats 补全", () => {
    const skills = [
      makeMockSkill("dual-push", "双端推送"),
      makeMockSkill("tdd", "测试驱动开发"),
    ];

    const atSkill = computeSlashCompletions("帮我用 @skill:du", {
      getSkills: () => skills,
      getPromptProfiles: () => [],
      getCachedModels: () => [],
    });
    expect(atSkill.candidates[0]?.value).toBe("$dual-push ");
    expect(atSkill.candidates[0]?.desc).toContain("[skill]");

    const atDirect = computeSlashCompletions("用 @du", {
      getSkills: () => skills,
      getPromptProfiles: () => [],
      getCachedModels: () => [],
    });
    expect(atDirect.candidates.some((c) => c.value === "$dual-push ")).toBe(true);

    const learnComp = computeSlashCompletions("/learn ", {
      getSkills: () => skills,
      getPromptProfiles: () => [],
      getCachedModels: () => [],
    });
    expect(learnComp.candidates.map((c) => c.value.trim())).toContain("stats");
    expect(learnComp.candidates.map((c) => c.value.trim())).toContain("reset");
  });
});
