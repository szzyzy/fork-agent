import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionTree } from "../src/session/tree.ts";

describe("SessionTree (树形 JSONL 会话与 /fork 分叉)", () => {
  let sessionsDir: string;

  beforeEach(async () => {
    sessionsDir = await mkdtemp(join(tmpdir(), "forkagent-sessions-"));
  });

  afterEach(async () => {
    await rm(sessionsDir, { recursive: true, force: true });
  });

  test("追加落盘与重新加载完整还原对话树、分叉与标签", () => {
    const tree = SessionTree.create(sessionsDir, "/tmp/demo");
    const u1 = tree.appendMessage({ role: "user", content: "我想做一个 CLI" });
    const a1 = tree.appendMessage({ role: "assistant", content: "用 Rust 还是 Bun？" });

    // 分支 A：沿着 a1 继续聊 Bun
    tree.appendMessage({ role: "user", content: "选 Bun" });
    const a2Bun = tree.appendMessage({ role: "assistant", content: "Bun 迭代很快！" });
    tree.addLabel(a2Bun.id, "bun-plan");

    // 核心分叉：回到 a1（使用短 ID 前缀），贴标签并长出分支 B（聊 Rust）
    tree.fork(a1.id.slice(0, 4), "choice-point");
    tree.appendMessage({ role: "user", content: "换 Rust 试试" });
    const a2Rust = tree.appendMessage({ role: "assistant", content: "Rust 单文件很强！" });
    tree.addLabel(a2Rust.id, "rust-plan");

    tree.setTitle("技术栈选型讨论");

    // 验证当前在 Rust 分支，不包含 Bun 分支的任何消息
    const rustMsgs = tree.getActiveMessages("SYS");
    expect(rustMsgs.map((m) => m.content)).toEqual([
      "SYS",
      "我想做一个 CLI",
      "用 Rust 还是 Bun？",
      "换 Rust 试试",
      "Rust 单文件很强！",
    ]);

    // 从磁盘 JSONL 重新加载整棵树，验证持久化完全无损
    const reloaded = SessionTree.load(tree.filePath);
    expect(reloaded.title).toBe("技术栈选型讨论");
    expect(reloaded.getNodeCount()).toBe(6);
    expect(reloaded.countLeaves()).toBe(2);

    // 通过分支标签切换回 Bun 分支
    reloaded.checkout("bun-plan");
    const bunMsgs = reloaded.getActiveMessages("SYS");
    expect(bunMsgs.map((m) => m.content)).toEqual([
      "SYS",
      "我想做一个 CLI",
      "用 Rust 还是 Bun？",
      "选 Bun",
      "Bun 迭代很快！",
    ]);

    // 验证树形渲染包含两个分支与 HEAD 标记
    const rendered = reloaded.renderTree();
    expect(rendered).toContain(`[${u1.id}]`);
    expect(rendered).toContain("*HEAD*");
    expect(rendered).toContain("[bun-plan]");
    expect(rendered).toContain("[rust-plan]");
    expect(rendered).toContain("[choice-point]");
  });

  test("checkout root 开启干净新根分支且不删除已有历史", () => {
    const tree = SessionTree.create(sessionsDir, "/tmp/demo");
    tree.appendMessage({ role: "user", content: "旧话题" });
    const oldHead = tree.headId!;

    tree.checkout("root");
    expect(tree.headId).toBeNull();
    expect(tree.getActiveMessages("SYS")).toEqual([
      { role: "system", content: "SYS" },
    ]);

    tree.appendMessage({ role: "user", content: "全新话题" });
    expect(tree.getNodeCount()).toBe(2);
    expect(tree.countLeaves()).toBe(2);

    // 仍能切回旧话题
    tree.checkout(oldHead);
    expect(tree.getActiveMessages("SYS")[1]?.content).toBe("旧话题");
  });

  test("pruneExpired 自动清理超过 3 天的过期会话，保留 3 天内活跃会话；deleteIfEmpty 清理空会话", async () => {
    const expired = SessionTree.create(sessionsDir, "/tmp/demo", "4天前的旧会话");
    expired.appendMessage({ role: "user", content: "old" });
    const fourDaysAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
    await utimes(expired.filePath, fourDaysAgo, fourDaysAgo);

    const recent = SessionTree.create(sessionsDir, "/tmp/demo", "昨天的会话");
    recent.appendMessage({ role: "user", content: "recent" });
    const oneDayAgo = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);
    await utimes(recent.filePath, oneDayAgo, oneDayAgo);

    const empty = SessionTree.create(sessionsDir, "/tmp/demo");
    expect(empty.deleteIfEmpty()).toBe(true);
    expect(existsSync(empty.filePath)).toBe(false);

    const pruned = SessionTree.pruneExpired(sessionsDir, 3);
    expect(pruned).toBe(1);
    expect(existsSync(expired.filePath)).toBe(false);
    expect(existsSync(recent.filePath)).toBe(true);

    const listed = SessionTree.listSessions(sessionsDir);
    expect(listed.map((s) => s.sessionId)).toEqual([recent.sessionId]);
  });

  test("listCheckoutCandidates 优先返回书签与最近节点、exportBranchMarkdown 导出纯净对话、deleteSession 安全删除", () => {
    const s1 = SessionTree.create(sessionsDir, "/tmp/demo", "会话生命周期测试");
    const u1 = s1.appendMessage({ role: "user", content: "你好 ForkAgent" });
    s1.addLabel(u1.id, "起点");
    s1.appendMessage({ role: "assistant", content: "你好！有什么可以帮你？" });

    const candidates = s1.listCheckoutCandidates();
    expect(candidates[0]?.value).toBe("起点");
    expect(candidates.some((c) => c.value === u1.id)).toBe(true);

    const md = s1.exportBranchMarkdown();
    expect(md).toContain("# 会话生命周期测试");
    expect(md).toContain("你好 ForkAgent");
    expect(md).toContain("你好！有什么可以帮你？");

    const deleted = SessionTree.deleteSession(sessionsDir, s1.sessionId);
    expect(deleted?.sessionId).toBe(s1.sessionId);
    expect(existsSync(s1.filePath)).toBe(false);
  });

  test("setModelOverrides append-only 持久化并在 SessionTree.load 时精准还原与清除", () => {
    const s = SessionTree.create(sessionsDir, "/tmp/demo", "会话模型覆盖");
    expect(s.modelOverride).toBeUndefined();
    expect(s.fastModelOverride).toBeUndefined();

    s.setModelOverrides({ fastModel: "zhipu/glm-5.3-flash" });
    s.setModelOverrides({ model: "auto/deepseek-v4-pro" });
    expect(s.modelOverride).toBe("auto/deepseek-v4-pro");
    expect(s.fastModelOverride).toBe("zhipu/glm-5.3-flash");

    // 重新从磁盘加载后应还原大小脑覆盖
    const reloaded = SessionTree.load(s.filePath);
    expect(reloaded.modelOverride).toBe("auto/deepseek-v4-pro");
    expect(reloaded.fastModelOverride).toBe("zhipu/glm-5.3-flash");

    // 显式清除小脑覆盖（null）后，仅保留大脑覆盖
    reloaded.setModelOverrides({ fastModel: null });
    const reloaded2 = SessionTree.load(s.filePath);
    expect(reloaded2.modelOverride).toBe("auto/deepseek-v4-pro");
    expect(reloaded2.fastModelOverride).toBeUndefined();
  });

  test("checkout / clear / fork 的 HEAD 指针落盘持久化，重启恢复不丢失分叉位置", () => {
    const s = SessionTree.create(sessionsDir, "/tmp/demo", "HEAD 持久化");
    const n1 = s.appendMessage({ role: "user", content: "第一轮" });
    const n2 = s.appendMessage({ role: "assistant", content: "第一轮回复" });
    s.appendMessage({ role: "user", content: "第二轮" });

    // checkout 到历史节点 n2 后直接重载（不追加新消息），HEAD 应仍停在 n2
    s.checkout(n2.id);
    const afterCheckout = SessionTree.load(s.filePath);
    expect(afterCheckout.headId).toBe(n2.id);

    // /clear（checkout("root")）后重载，HEAD 应保持 null（空根）
    afterCheckout.checkout("root");
    const afterClear = SessionTree.load(s.filePath);
    expect(afterClear.headId).toBeNull();
    expect(afterClear.getActiveMessages("sys")).toHaveLength(1);

    // fork 到 n1 后重载，HEAD 应停在 n1
    afterClear.fork(n1.id, "branch-a");
    const afterFork = SessionTree.load(s.filePath);
    expect(afterFork.headId).toBe(n1.id);
  });
});
