import { describe, expect, test } from "bun:test";
import { parseArgs } from "../src/cli/args.ts";

describe("parseArgs 声明式参数规格表解析", () => {
  test("解析常用布尔、键值对、可选端口、可选会话与枚举参数", () => {
    const a1 = parseArgs([
      "-m",
      "auto/glm-5.4",
      "--fast-model",
      "auto/deepseek-v4.1-flash",
      "--mode",
      "Plan",
      "--pattern",
      "REFLEXION",
      "-d",
      "-s",
      "20261213",
    ]);
    expect(a1.model).toBe("auto/glm-5.4");
    expect(a1.fastModel).toBe("auto/deepseek-v4.1-flash");
    expect(a1.mode).toBe("plan");
    expect(a1.pattern).toBe("reflexion");
    expect(a1.debugMode).toBe(true);
    expect(a1.sessionTarget).toBe("20261213");

    // -s 后紧跟其他 flag 时，视为交互式选择（sessionTarget = true）
    const a2 = parseArgs(["-s", "--debug"]);
    expect(a2.sessionTarget).toBe(true);
    expect(a2.debugMode).toBe(true);

    // --serve / --doc 支持可选数字端口
    const a3 = parseArgs(["--serve", "8080", "--token", "sec"]);
    expect(a3.serveMode).toBe(true);
    expect(a3.servePort).toBe(8080);
    expect(a3.serveToken).toBe("sec");

    const a4 = parseArgs(["--doc", "--no-open"]);
    expect(a4.docMode).toBe(true);
    expect(a4.docPort).toBeUndefined();
    expect(a4.noOpen).toBe(true);

    // --upgrade 默认 apply，支持 check / rollback + --stash
    expect(parseArgs(["--upgrade"]).upgradeAction).toBe("apply");
    expect(parseArgs(["--upgrade", "check"]).upgradeAction).toBe("check");
    expect(parseArgs(["--update", "rollback", "--stash"])).toMatchObject({
      upgradeAction: "rollback",
      upgradeStash: true,
    });

    // 非法 --mode 值自动忽略
    expect(parseArgs(["--mode", "invalid"]).mode).toBeUndefined();

    // --notheme / --no-theme 无皮肤安全模式
    expect(parseArgs(["--notheme"]).noTheme).toBe(true);
    expect(parseArgs(["--no-theme"]).noTheme).toBe(true);
    expect(parseArgs([]).noTheme).toBe(false);
  });
});
