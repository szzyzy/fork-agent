import { describe, expect, test } from "bun:test";
import { isReadOnlyBashCommand } from "../src/agent/permission.ts";

describe("Plan 只读模式 bash 白名单防绕过 (isReadOnlyBashCommand)", () => {
  test("放行合法的只读查询命令", () => {
    const allowed = [
      "ls -la",
      "git status --short",
      "git branch",
      "git branch -a",
      "git branch --show-current",
      "git branch --list feat/*",
      "git diff HEAD~1",
      "rg foo src/",
      "find src -name '*.ts'",
      "tree -L 2",
    ];
    for (const cmd of allowed) {
      expect(isReadOnlyBashCommand(cmd)).toBe(true);
    }
  });

  test("拦截带写/删/执行副作用的只读白名单绕过", () => {
    const blocked = [
      "git branch evil-new-branch",
      "git branch -f main HEAD~5",
      "git branch -D old",
      "git branch --set-upstream-to=origin/main",
      "git diff --output=leak.patch",
      "git log --output=leak.txt",
      "rg --pre=sh foo",
      "rg --pre sh foo",
      "tree -o out.txt",
      "find . -delete",
      "find . -exec rm {} +",
      "ls; rm -rf /tmp/x",
      "cat a.txt > b.txt",
    ];
    for (const cmd of blocked) {
      expect(isReadOnlyBashCommand(cmd)).toBe(false);
    }
  });
});
