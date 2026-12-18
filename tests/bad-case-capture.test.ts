import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProjectDataDir } from "../src/paths.ts";
import { computeSlashCompletions } from "../src/cli/commands.ts";
import {
  captureBadCaseFromSession,
  listCapturedBadCases,
  parseEvalCaptureArgs,
  sanitizeBadCaseText,
} from "../src/eval/bad-case-capture.ts";

describe("P2 Bad-Case 一键脱敏沉淀 Eval (/eval capture)", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-eval-capture-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("sanitizeBadCaseText 自动脱敏 API Key、Bearer Token 与用户主目录路径", () => {
    const dirty =
      "使用 sk-1234567890abcdef123456 和 Bearer eyJhbGciOiJIUzI1NiJ9.abcdef 访问 /Users/alice/secret/app.ts";
    const clean = sanitizeBadCaseText(dirty);
    expect(clean).not.toContain("sk-1234567890");
    expect(clean).not.toContain("eyJhbGci");
    expect(clean).not.toContain("/Users/alice");
    expect(clean).toContain("<REDACTED_KEY>");
    expect(clean).toContain("Bearer <REDACTED_TOKEN>");
    expect(clean).toContain("~/secret/app.ts");
  });

  test("parseEvalCaptureArgs 正确解析 task / routing 与多选项参数", () => {
    const p1 = parseEvalCaptureArgs(
      '--type routing --tier simple --readonly --save-repo 问候误入慢道',
    );
    expect(p1).toEqual({
      type: "routing",
      tier: "simple",
      readonly: true,
      verifyCmds: [],
      saveRepo: true,
      note: "问候误入慢道",
    });

    const p2 = parseEvalCaptureArgs(
      '--verify "bun test" --verify "bun run typecheck" 修复回归',
    );
    expect(p2.type).toBe("task");
    expect(p2.verifyCmds).toEqual(["bun test", "bun run typecheck"]);
    expect(p2.note).toBe("修复回归");
  });

  test("captureBadCaseFromSession 分别导出 task 与 routing 回归样本并可列出", () => {
    const messages = [
      {
        role: "user" as const,
        content: "帮我查一下 /Users/bob/proj 为什么报错 sk-abcdef12345678901234",
      },
      { role: "assistant" as const, content: "正在排查..." },
    ];

    const taskRes = captureBadCaseFromSession({
      cwd: workDir,
      messages,
      parsed: parseEvalCaptureArgs('--verify "bun test" 复现解析异常'),
      nowMs: Date.parse("2026-12-14T10:00:00.000Z"),
    });
    expect(taskRes.type).toBe("task");
    const taskJson = JSON.parse(readFileSync(taskRes.filePath, "utf-8"));
    expect(taskJson.goal).toContain("~/proj");
    expect(taskJson.goal).toContain("<REDACTED_KEY>");
    expect(taskJson.verifyCmds).toEqual(["bun test"]);

    const routeRes = captureBadCaseFromSession({
      cwd: workDir,
      messages,
      parsed: parseEvalCaptureArgs("--type routing --tier simple --readonly"),
      nowMs: Date.parse("2026-12-14T10:01:00.000Z"),
    });
    expect(routeRes.type).toBe("routing");
    const routeList = JSON.parse(readFileSync(routeRes.filePath, "utf-8"));
    expect(routeList).toHaveLength(1);
    expect(routeList[0].category).toBe("simple_readonly");

    const listed = listCapturedBadCases(getProjectDataDir(workDir, "eval-captured"));
    expect(listed).toHaveLength(2);
  });

  test("/eval 命令与子命令补全正常", () => {
    const ctx = {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
    };
    expect(computeSlashCompletions("/ev", ctx).completions).toEqual(["/eval "]);
    expect(computeSlashCompletions("/eval ca", ctx).completions).toEqual(["capture "]);
    expect(computeSlashCompletions("/eval capture --t", ctx).completions).toContain("--type ");
  });

  test("sanitizeBadCaseText 脱敏 Google Key、GitHub PAT、URL 凭据、私钥与 Windows 路径，且跳过 compaction 边界消息", () => {
    const raw =
      "Key AIzaSyDummyGoogleApiKey1234567890abcdef and github_pat_11ABCDEFGH0123456789_xyz at https://alice:s3cr3t@git.example.com/repo in C:\\Users\\alice\\proj";
    const cleaned = sanitizeBadCaseText(raw);
    expect(cleaned).not.toContain("AIzaSyDummy");
    expect(cleaned).not.toContain("github_pat_");
    expect(cleaned).not.toContain("s3cr3t");
    expect(cleaned).not.toContain("C:\\Users\\alice");
    expect(cleaned).toContain("<REDACTED_GOOGLE_KEY>");
    expect(cleaned).toContain("<REDACTED_TOKEN>");
    expect(cleaned).toContain("https://<REDACTED_CRED>@git.example.com/repo");

    const res = captureBadCaseFromSession({
      cwd: workDir,
      messages: [
        { role: "user", content: "真正的用户提问：修复解析器" },
        { role: "user", content: "<context_compaction count=\"5\">摘要内容</context_compaction>" },
      ],
      parsed: parseEvalCaptureArgs("--type routing --tier complex"),
      nowMs: Date.parse("2026-12-15T12:00:00.000Z"),
    });
    expect(res.sanitizedQuery).toBe("真正的用户提问：修复解析器");
  });
});
