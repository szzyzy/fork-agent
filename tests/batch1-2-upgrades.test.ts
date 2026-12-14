import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyByRules } from "../src/agent/model-router.ts";
import {
  analyzeProjectPath,
  buildScopedRuleFromInput,
  buildSyntheticToolCall,
  createPermissionHook,
  matchPermissionRule,
  PermissionEngine,
  savePermissionRulesToFile,
  validatePermissionRule,
} from "../src/agent/permission.ts";
import { resolveInlineAtReferences } from "../src/cli/at-file-resolver.ts";
import {
  computeSlashCompletions,
  invalidateWorkspacePathCache,
  SLASH_COMMANDS,
} from "../src/cli/commands.ts";
import { buildNotificationCommand } from "../src/cli/desktop-notify.ts";
import { computeLineDiff, renderToolDiffPreview } from "../src/cli/diff-render.ts";
import { buildFts5Query, MemoryStore } from "../src/memory/store.ts";
import { SessionTree } from "../src/session/tree.ts";
import { SnapshotManager } from "../src/snapshot/manager.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Batch 1-2: /rewind 会话↔快照节点对齐", () => {
  test("SnapshotManager 自动绑定 nodeId 并支持沿祖先链查找与手改漂移检测", async () => {
    const dir = makeTempDir("forkagent-rewind-");
    const sessionsDir = join(dir, ".forkagent", "sessions");
    const session = SessionTree.create(sessionsDir);
    const snapMgr = new SnapshotManager({ cwd: dir, sessionId: session.sessionId });
    snapMgr.setNodeIdProvider(() => session.headId);

    writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf-8");
    const n1 = session.appendMessage({ role: "user", content: "v1" });
    const s1 = await snapMgr.captureIfChanged({ tool: "write", step: 1 });
    expect(s1).not.toBeNull();
    expect(s1!.trigger.nodeId).toBe(n1.id);

    writeFileSync(join(dir, "app.ts"), "export const v = 2;\n", "utf-8");
    const n2 = session.appendMessage({ role: "assistant", content: "updated v2" });
    const s2 = await snapMgr.captureIfChanged({ tool: "edit", step: 2 });
    expect(s2).not.toBeNull();
    expect(s2!.trigger.nodeId).toBe(n2.id);

    // n3 是纯聊天节点（无新快照），沿祖先链应定位到 s2
    const n3 = session.appendMessage({ role: "user", content: "just chatting" });
    const chain3 = session.getAncestorIds(n3.id);
    expect(chain3).toEqual([n3.id, n2.id, n1.id]);
    expect(snapMgr.findForNodeChain(chain3, session.sessionId)?.id).toBe(s2!.id);
    expect(snapMgr.findForNodeChain(session.getAncestorIds(n1.id), session.sessionId)?.id).toBe(s1!.id);
    expect(snapMgr.findEarliestForSession(session.sessionId)?.id).toBe(s1!.id);

    // 未手改时 drift 为 false，手改后 drift 为 true
    expect(await snapMgr.hasUncommittedDrift()).toBe(false);
    writeFileSync(join(dir, "app.ts"), "export const v = 999;\n", "utf-8");
    expect(await snapMgr.hasUncommittedDrift()).toBe(true);

    // 模拟工具执行时尚未落盘本轮消息，回填后仅非基线快照绑定到新节点
    const beforeRebind = Date.now();
    const baseSnap = await snapMgr.captureIfChanged({ tool: "baseline", step: 0 });
    writeFileSync(join(dir, "app.ts"), "export const v = 1000;\n", "utf-8");
    const editSnap = await snapMgr.captureIfChanged({ tool: "edit", step: 3 });
    const n4 = session.appendMessage({ role: "assistant", content: "v1000" });
    const rebound = snapMgr.rebindTurnSnapshots(beforeRebind, n4.id, session.sessionId);
    expect(rebound).toBeGreaterThanOrEqual(1);
    expect(snapMgr.get(editSnap!.id)?.trigger.nodeId).toBe(n4.id);
    if (baseSnap) {
      expect(snapMgr.get(baseSnap.id)?.trigger.nodeId).not.toBe(n4.id);
    }
  });
});

describe("Batch 1-2: 审批与编辑内联 Diff 渲染", () => {
  test("edit 工具生成包含增删行与统计的彩色 diff 预览", () => {
    const ops = computeLineDiff("a\nb\nc", "a\nB\nc\nd");
    expect(ops.some((o) => o.kind === "del" && o.line === "b")).toBe(true);
    expect(ops.some((o) => o.kind === "add" && o.line === "B")).toBe(true);
    expect(ops.some((o) => o.kind === "add" && o.line === "d")).toBe(true);

    const preview = renderToolDiffPreview(
      "edit",
      JSON.stringify({
        path: "src/demo.ts",
        old_string: "const x = 1;\nconst y = 2;",
        new_string: "const x = 1;\nconst y = 42;",
      }),
    );
    expect(preview).not.toBeNull();
    expect(preview!).toContain("src/demo.ts");
    expect(preview!).toContain("+1");
    expect(preview!).toContain("-1");
    expect(preview!).toContain("const y = 42;");
  });

  test("write 工具区分新文件与覆盖文件，非写工具返回 null", () => {
    const dir = makeTempDir("forkagent-diff-");
    const newPreview = renderToolDiffPreview(
      "write",
      JSON.stringify({ path: "fresh.ts", content: "line1\nline2\n" }),
      { cwd: dir },
    );
    expect(newPreview).toContain("(新文件)");
    expect(newPreview).toContain("line1");

    writeFileSync(join(dir, "exist.ts"), "old line\n", "utf-8");
    const overwritePreview = renderToolDiffPreview(
      "write",
      JSON.stringify({ path: "exist.ts", content: "new line\n" }),
      { cwd: dir },
    );
    expect(overwritePreview).not.toContain("(新文件)");
    expect(overwritePreview).toContain("- old line");
    expect(overwritePreview).toContain("+ new line");

    expect(renderToolDiffPreview("read", JSON.stringify({ path: "exist.ts" }))).toBeNull();
  });
});

describe("Batch 1-2: MemoryStore FTS5 全文检索与中英文兼容", () => {
  test("支持英文前缀 FTS5 检索、中文多词检索与删除同步", () => {
    const dir = makeTempDir("forkagent-fts5-");
    const store = new MemoryStore({
      cwd: dir,
      projectDbPath: join(dir, "project.db"),
      globalDbPath: join(dir, "global.db"),
    });

    expect(buildFts5Query("SQLite FTS5")).toContain('"SQLite"*');

    const m1 = store.write({
      scope: "project",
      category: "decision",
      content: "Architecture uses Bun SQLite FTS5 virtual table for fast recall",
      tags: ["sqlite", "memory"],
    });
    store.write({
      scope: "project",
      category: "pitfall",
      content: "部署生产环境前必须执行数据库迁移脚本",
      tags: ["deploy", "db"],
    });

    // 英文前缀检索
    const hitEn = store.search("Architect", { scope: "project" });
    expect(hitEn.length).toBe(1);
    expect(hitEn[0]!.id).toBe(m1.item.id);

    // 中文子串检索
    const hitZh = store.search("数据库迁移", { scope: "project" });
    expect(hitZh.length).toBe(1);
    expect(hitZh[0]!.content).toContain("数据库迁移");

    // 删除后 FTS5 触发器同步清理，不再命中
    expect(store.forget(m1.item.id, "project")).toBe(true);
    expect(store.search("Architect", { scope: "project" })).toHaveLength(0);
    store.close();
  });
});

describe("Batch 1-2: 声明式权限规则与 /permissions", () => {
  test("matchPermissionRule 支持工具名与参数 glob 通配", () => {
    expect(
      matchPermissionRule("bash(bun test*)", {
        id: "1",
        name: "bash",
        arguments: JSON.stringify({ command: "bun test tests/a.test.ts" }),
      }),
    ).toBe(true);
    expect(
      matchPermissionRule("bash(bun test*)", {
        id: "2",
        name: "bash",
        arguments: JSON.stringify({ command: "rm -rf /tmp/x" }),
      }),
    ).toBe(false);
    expect(
      matchPermissionRule("write(docs/*)", {
        id: "3",
        name: "write",
        arguments: JSON.stringify({ path: "docs/guide.md", content: "hi" }),
      }),
    ).toBe(true);
    // 防 ./ 前缀绕过 + 目录规则自动前缀匹配（write(docs/) 等价于 write(docs/*)）
    expect(
      matchPermissionRule("write(.env*)", {
        id: "4",
        name: "write",
        arguments: JSON.stringify({ path: "./.env.local", content: "SECRET=1" }),
      }),
    ).toBe(true);
    expect(
      matchPermissionRule("write(docs/)", {
        id: "5",
        name: "write",
        arguments: JSON.stringify({ path: "docs/sub/guide.md", content: "hi" }),
      }),
    ).toBe(true);
  });

  test("deny 最高优先级（auto 模式下也拦截），allow 在 ask 模式下免弹窗放行", async () => {
    let askCalled = 0;
    let mode: "auto" | "ask" | "plan" = "auto";
    const hook = createPermissionHook({
      getMode: () => mode,
      getRules: () => ({
        allow: ["bash(bun test*)"],
        deny: ["bash(*curl*|*sh*)", "write(.env*)"],
      }),
      askApproval: async () => {
        askCalled++;
        return "allow_session";
      },
    });

    // auto 模式下命中 deny 依然拦截
    const denyRes = await hook.beforeTool!({
      call: {
        id: "c1",
        name: "write",
        arguments: JSON.stringify({ path: ".env.local", content: "SECRET=1" }),
      },
      step: 1,
      cwd: "/tmp",
    });
    expect(denyRes?.block).toBe(true);

    // ask 模式下命中 allow 自动放行不弹窗
    mode = "ask";
    const allowRes = await hook.beforeTool!({
      call: {
        id: "c2",
        name: "bash",
        arguments: JSON.stringify({ command: "bun test" }),
      },
      step: 2,
      cwd: "/tmp",
    });
    expect(allowRes).toBeUndefined();
    expect(askCalled).toBe(0);

    // ask 模式下未命中规则走审批，allow_session 被记录
    await hook.beforeTool!({
      call: {
        id: "c3",
        name: "edit",
        arguments: JSON.stringify({ path: "src/a.ts" }),
      },
      step: 3,
      cwd: "/tmp",
    });
    expect(askCalled).toBe(1);
    expect(hook.getSessionApprovals()).toEqual(["edit"]);

    // 动态增删规则 + 重置闭环
    expect(validatePermissionRule("bash(bun test*)").ok).toBe(true);
    expect(validatePermissionRule("bad rule!!!").ok).toBe(false);
    expect(hook.addRule("deny", "bash(rm -rf*)").added).toBe(true);
    expect(hook.getRules().deny).toContain("bash(rm -rf*)");
    expect(hook.removeRule("bash(rm -rf*)").removedFrom).toEqual(["deny"]);
    expect(hook.getRules().deny).not.toContain("bash(rm -rf*)");
    hook.resetRuntimeRules();
    expect(hook.getRules().allow).toEqual(["bash(bun test*)"]);

    // 持久化到 forkagent.local.yml 保留其他配置段
    const dir = makeTempDir("forkagent-perm-save-");
    const localYml = join(dir, "forkagent.local.yml");
    writeFileSync(localYml, "llm:\n  model: demo/test\n", "utf-8");
    savePermissionRulesToFile(localYml, {
      allow: ["bash(bun test*)"],
      deny: ["write(.env*)"],
    });
    const saved = await Bun.file(localYml).text();
    expect(saved).toContain("model: demo/test");
    expect(saved).toContain('    - "bash(bun test*)"');
    expect(saved).toContain('    - "write(.env*)"');

    // /permissions 二级子命令、规则模板与动态 remove 补全
    const subComp = computeSlashCompletions("/permissions ", {
      getSkills: () => [],
      getPromptProfiles: () => [],
      getCachedModels: () => [],
    });
    const subValues = subComp.candidates.map((c) => c.value.trim());
    expect(subValues).toContain("list");
    expect(subValues).toContain("allow");
    expect(subValues).toContain("deny");
    expect(subValues).toContain("remove");
    expect(subValues).toContain("check");
    expect(subValues).toContain("report");
    expect(subValues).toContain("log");
    expect(subValues).toContain("reset");

    const allowComp = computeSlashCompletions("/permissions allow ", {
      getSkills: () => [],
      getPromptProfiles: () => [],
      getCachedModels: () => [],
    });
    expect(allowComp.candidates.map((c) => c.value.trim())).toContain("bash(bun test*)");

    const denyComp = computeSlashCompletions("/permissions deny ", {
      getSkills: () => [],
      getPromptProfiles: () => [],
      getCachedModels: () => [],
    });
    expect(denyComp.candidates.map((c) => c.value.trim())).toContain("write(.env*)");

    const rmComp = computeSlashCompletions("/permissions remove ", {
      getSkills: () => [],
      getPromptProfiles: () => [],
      getCachedModels: () => [],
      getPermissionRules: () => ({
        allow: ["bash(bun test*)"],
        deny: ["write(.env*)"],
      }),
    });
    expect(rmComp.candidates.map((c) => c.value.trim())).toEqual([
      "bash(bun test*)",
      "write(.env*)",
    ]);

    // /permissions check / test 子命令补全 + 预编译索引高速判定
    const checkComp = computeSlashCompletions("/permissions check ", {
      getSkills: () => [],
      getPromptProfiles: () => [],
      getCachedModels: () => [],
    });
    expect(checkComp.candidates.map((c) => c.value.trim())).toContain("bash");
    expect(checkComp.candidates.map((c) => c.value.trim())).toContain("write");

    const vDeny = hook.check(buildSyntheticToolCall("write", ".env.prod"), "auto");
    expect(vDeny.action).toBe("deny");
    expect(vDeny.source).toBe("deny_rule");
    expect(vDeny.matchedRule).toBe("write(.env*)");

    const vAllow = hook.check(buildSyntheticToolCall("bash", "bun test"), "ask");
    expect(vAllow.action).toBe("allow");
    expect(vAllow.source).toBe("allow_rule");

    const vAsk = hook.check(buildSyntheticToolCall("write", "src/new.ts"), "ask");
    expect(vAsk.action).toBe("ask");
    expect(vAsk.source).toBe("ask_prompt");

    // 预编译分桶性能验证：1000 次判定应在极短时间内完成
    const t0 = performance.now();
    const probe = buildSyntheticToolCall("bash", "bun test tests/a.test.ts");
    for (let i = 0; i < 1000; i++) {
      hook.check(probe, "ask");
    }
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test("PermissionEngine 识别项目内外路径、防绝对路径绕过、扫描项目影响并记录审计日志", async () => {
    const dir = makeTempDir("forkagent-perm-engine-");
    mkdirSync(join(dir, "docs"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, ".env.local"), "KEY=1\n", "utf-8");
    writeFileSync(join(dir, "docs", "guide.md"), "# doc\n", "utf-8");
    writeFileSync(join(dir, "src", "app.ts"), "export {};\n", "utf-8");

    const inside = analyzeProjectPath(join(dir, ".env.local"), dir);
    expect(inside.relation).toBe("inside_project");
    expect(inside.normalized).toBe(".env.local");
    expect(inside.isSensitive).toBe(true);

    const outside = analyzeProjectPath(join(dir, "..", "outside.txt"), dir);
    expect(outside.relation).toBe("outside_project");

    const engine = new PermissionEngine({
      cwd: dir,
      getMode: () => "ask",
      getRules: () => ({
        allow: ["write(docs/)"],
        deny: ["write(.env*)"],
      }),
    });

    // 传入绝对路径同样归一化为项目相对路径并命中 write(.env*)
    const absDeny = engine.evaluate(
      buildSyntheticToolCall("write", join(dir, ".env.local")),
      { recordAudit: true },
    );
    expect(absDeny.action).toBe("deny");
    expect(absDeny.pathRelation).toBe("inside_project");
    expect(absDeny.normalizedTarget).toBe(".env.local");

    const docAllow = engine.evaluate(
      buildSyntheticToolCall("write", "docs/guide.md"),
      { recordAudit: true },
    );
    expect(docAllow.action).toBe("allow");

    // 审计统计与日志闭环
    const stats = engine.getStats();
    expect(stats.decisions.total).toBe(2);
    expect(stats.decisions.rejected).toBe(1);
    expect(stats.decisions.accepted).toBe(1);
    expect(engine.getRecentDecisions(5)).toHaveLength(2);

    // 全项目关联路径影响报告
    const report = engine.scanProjectImpact({ tool: "write", modeOverride: "ask" });
    expect(report.totalPaths).toBe(5); // docs/, src/, .env.local, docs/guide.md, src/app.ts
    expect(report.dirCount).toBe(2);
    expect(report.fileCount).toBe(3);
    expect(report.rejectedCount).toBe(1);
    expect(report.rejectedSamples[0]?.path).toBe(".env.local");
    expect(report.acceptedCount).toBe(2); // docs/ 与 docs/guide.md
    expect(report.askedCount).toBe(2); // src/ 与 src/app.ts
  });

  test("拦截后人工判定闭环：onDenied 支持 同意放行一次 / 跳过 / 结束本轮，ask 支持 abort", async () => {
    let nextOverride: "allow_once" | "skip" | "abort" = "skip";
    const hook = createPermissionHook({
      getMode: () => "ask",
      getRules: () => ({ allow: [], deny: ["write(.env*)"] }),
      onDenied: async () => nextOverride,
      askApproval: async () => "abort",
    });

    const denyCall = buildSyntheticToolCall("write", ".env.local");

    // 1. 人工选跳过 -> block=true, abort!=true
    nextOverride = "skip";
    const skipRes = await hook.beforeTool!({ call: denyCall, step: 1, cwd: "/tmp" });
    expect(skipRes?.block).toBe(true);
    expect(skipRes?.abort).toBeUndefined();

    // 2. 人工选同意放行一次 -> 放行（undefined）
    nextOverride = "allow_once";
    const allowRes = await hook.beforeTool!({ call: denyCall, step: 2, cwd: "/tmp" });
    expect(allowRes).toBeUndefined();

    // 3. 人工选结束本轮 -> abort=true 立即中止整轮
    nextOverride = "abort";
    const abortRes = await hook.beforeTool!({ call: denyCall, step: 3, cwd: "/tmp" });
    expect(abortRes?.abort).toBe(true);

    // 4. ask 审批处选结束本轮 -> abort=true
    const askAbortRes = await hook.beforeTool!({
      call: buildSyntheticToolCall("write", "src/normal.ts"),
      step: 4,
      cwd: "/tmp",
    });
    expect(askAbortRes?.abort).toBe(true);
  });

  test("人工修改同意路径范围：把 xxx/xx1 放宽为 xxx 后，xxx 以下全部直接放行", async () => {
    expect(buildScopedRuleFromInput("write", "xxx")).toBe("write(xxx/*)");
    expect(buildScopedRuleFromInput("write", "xxx/")).toBe("write(xxx/*)");
    expect(buildScopedRuleFromInput("write", "xxx/a.ts")).toBe("write(xxx/a.ts)");
    expect(buildScopedRuleFromInput("bash", "bun test")).toBe("bash(bun test*)");

    let deniedPromptCount = 0;
    const hook = createPermissionHook({
      getMode: () => "ask",
      getRules: () => ({ allow: [], deny: ["write(xxx/*)"] }),
      onDenied: async () => {
        deniedPromptCount++;
        // 用户把被拦截的 xxx/xx1 修改为 xxx，放行 xxx 以下全部路径
        return {
          action: "allow_scope",
          rule: buildScopedRuleFromInput("write", "xxx"),
        };
      },
    });

    // 首次 xxx/xx1 触发人工判定并放宽到 write(xxx/*)
    const r1 = await hook.beforeTool!({
      call: buildSyntheticToolCall("write", "xxx/xx1"),
      step: 1,
      cwd: "/tmp",
    });
    expect(r1).toBeUndefined();
    expect(deniedPromptCount).toBe(1);
    expect(hook.getOverrideRules()).toEqual(["write(xxx/*)"]);

    // 后续 xxx/xx2 与 xxx/sub/xx3 直接放行，不再重复弹窗
    const r2 = await hook.beforeTool!({
      call: buildSyntheticToolCall("write", "xxx/xx2"),
      step: 2,
      cwd: "/tmp",
    });
    const r3 = await hook.beforeTool!({
      call: buildSyntheticToolCall("write", "xxx/sub/xx3"),
      step: 3,
      cwd: "/tmp",
    });
    expect(r2).toBeUndefined();
    expect(r3).toBeUndefined();
    expect(deniedPromptCount).toBe(1);
    expect(hook.check(buildSyntheticToolCall("write", "xxx/xx2")).source).toBe("user_override");
  });
});

describe("Batch 1-2: @file 补全、命令注册与跨平台桌面通知", () => {
  test("@file 补全能扫描工作区文件并忽略 node_modules/.git", () => {
    const dir = makeTempDir("forkagent-atfile-");
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "src", "index.ts"), "export {};\n", "utf-8");
    writeFileSync(join(dir, "README.md"), "# hi\n", "utf-8");
    writeFileSync(join(dir, "node_modules", "pkg", "x.js"), "", "utf-8");

    const res = computeSlashCompletions("帮我看看 @src", {
      getSkills: () => [],
      getCwd: () => dir,
    });
    const dirCand = res.candidates.find((c) => c.label === "@src/");
    const fileCand = res.candidates.find((c) => c.label === "@src/index.ts");
    expect(dirCand).toBeDefined();
    // 选目录不加尾随空格以支持逐层钻取；选文件加空格结束本次引用
    expect(dirCand!.value).toBe("@src/");
    expect(fileCand?.value).toBe("@src/index.ts ");
    expect(res.candidates.some((c) => c.label.includes("node_modules"))).toBe(false);

    // 隐藏文件仅在输入 @. 时展示（主动失效缓存确保新建文件立即可见）
    writeFileSync(join(dir, ".env.example"), "A=1\n", "utf-8");
    invalidateWorkspacePathCache();
    const noHidden = computeSlashCompletions("看看 @", {
      getSkills: () => [],
      getCwd: () => dir,
    });
    expect(noHidden.candidates.some((c) => c.label.includes(".env.example"))).toBe(false);
    const withHidden = computeSlashCompletions("看看 @.", {
      getSkills: () => [],
      getCwd: () => dir,
    });
    expect(withHidden.candidates.some((c) => c.label === "@.env.example")).toBe(true);

    // 发送前 @file / @dir 预装载闭环 + PermissionEngine 读拦截联动
    const permEngine = new PermissionEngine({
      cwd: dir,
      getMode: () => "auto",
      getRules: () => ({ allow: [], deny: ["read(.env*)"] }),
    });
    const resolved = resolveInlineAtReferences(
      "请看 @src/index.ts 和 @src/ 以及 @.env.example ，忽略 foo@bar.com 和 @coder",
      {
        cwd: dir,
        excludeNames: new Set(["coder"]),
        checkReadPermission: (p) => {
          const v = permEngine.evaluate(buildSyntheticToolCall("read", p));
          return { allowed: v.action !== "deny", reason: v.reason, matchedRule: v.matchedRule };
        },
      },
    );
    expect(resolved.attached.some((a) => a.displayPath === "src/index.ts" && a.kind === "file")).toBe(true);
    expect(resolved.attached.some((a) => a.displayPath === "src/" && a.kind === "dir")).toBe(true);
    expect(resolved.rejected).toHaveLength(1);
    expect(resolved.rejected[0]?.displayPath).toBe(".env.example");
    expect(resolved.injectedBlock).toContain("<referenced_workspace_paths>");
    expect(resolved.injectedBlock).toContain("src/index.ts");
    expect(resolved.injectedBlock).not.toContain("A=1");

    // /permissions check write <路径> 与 /permissions deny write(<路径> 自动识别补全目录与文件
    const checkPathComp = computeSlashCompletions("/permissions check write src", {
      getSkills: () => [],
      getPromptProfiles: () => [],
      getCachedModels: () => [],
      getCwd: () => dir,
    });
    expect(checkPathComp.candidates.map((c) => c.value.trim())).toContain("src/");
    expect(checkPathComp.candidates.map((c) => c.value.trim())).toContain("src/index.ts");

    const rulePathComp = computeSlashCompletions("/permissions deny write(src", {
      getSkills: () => [],
      getPromptProfiles: () => [],
      getCachedModels: () => [],
      getCwd: () => dir,
    });
    expect(rulePathComp.candidates.map((c) => c.value.trim())).toContain("write(src/*)");
    expect(rulePathComp.candidates.map((c) => c.value.trim())).toContain("write(src/index.ts)");

    const names = SLASH_COMMANDS.map((c) => c.name);
    expect(names).toContain("/rewind");
    expect(names).toContain("/permissions");
  });

  test("buildNotificationCommand 按平台生成安全命令", () => {
    const macCmd = buildNotificationCommand("ForkAgent", '完成 "构建"', "darwin");
    expect(macCmd?.[0]).toBe("osascript");
    expect(macCmd?.[2]).toContain('\\"构建\\"');

    const linuxCmd = buildNotificationCommand("ForkAgent", "Done", "linux");
    expect(linuxCmd).toEqual(["notify-send", "ForkAgent", "Done"]);

    expect(buildNotificationCommand("ForkAgent", "Done", "win32")).toBeNull();
  });

  test("口语化只读与技能咨询 0ms 命中快车道（不走慢车道大脑深度思考）", () => {
    const r1 = classifyByRules("帮我看看用什么技能来做");
    expect(r1?.tier).toBe("simple");
    expect(r1?.readonly).toBe(true);

    const r2 = classifyByRules("帮我看看 package.json 版本");
    expect(r2?.tier).toBe("simple");
    expect(r2?.readonly).toBe(true);

    // 含排查/写信号的依然不误入快车道
    const r3 = classifyByRules("这个接口有点慢，帮我看看怎么回事");
    expect(r3?.tier).not.toBe("simple");
  });
});
