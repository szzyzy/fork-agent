import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  getForkAgentHome,
  getGlobalDataPath,
  getProjectDataDir,
  getProjectKey,
} from "../src/paths.ts";

const tempDirs: string[] = [];
const origHome = process.env.FORKAGENT_HOME;

afterEach(() => {
  if (origHome === undefined) {
    delete process.env.FORKAGENT_HOME;
  } else {
    process.env.FORKAGENT_HOME = origHome;
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("统一运行态路径解析内核 (src/paths.ts)", () => {
  test("所有项目运行态目录收口在 ~/.forkagent/projects/<项目名-hash>/，且支持 FORKAGENT_HOME 覆盖", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "fa-home-"));
    const projA = mkdtempSync(join(tmpdir(), "fa-projA-"));
    const projB = mkdtempSync(join(tmpdir(), "fa-projB-"));
    tempDirs.push(fakeHome, projA, projB);

    process.env.FORKAGENT_HOME = fakeHome;
    expect(getForkAgentHome()).toBe(resolve(fakeHome));
    expect(getGlobalDataPath("logs")).toBe(join(resolve(fakeHome), "logs"));

    const keyA = getProjectKey(projA);
    const keyB = getProjectKey(projB);
    expect(keyA).not.toBe(keyB);
    expect(keyA).toMatch(/-[0-9a-f]{8}$/);

    const sessA = getProjectDataDir(projA, "sessions");
    expect(sessA).toBe(join(resolve(fakeHome), "projects", keyA, "sessions"));
    // 不应在项目目录内创建 .forkagent
    expect(existsSync(join(projA, ".forkagent"))).toBe(false);
  });
});
