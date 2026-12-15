import { describe, expect, test } from "bun:test";
import { getConfigFingerprint, loadConfig } from "../src/config.ts";
import { parseYaml } from "../src/config/yaml.ts";

describe("parseYaml (零依赖手写解析器)", () => {
  test("解析嵌套对象、URL、注释、数字、布尔值、行内与块级列表", () => {
    const doc = `
# 主配置
llm:
  base_url: http://127.0.0.1:3425/v1  # 本地 Magpie 网关
  api_key: "magpie"
  model: auto/deepseek-v4.1-flash
  temperature: 0.2
  stream: true

agent:
  max_steps: 15
  tags: [coding, "cli #1", fast]
  tools:
    - read
    - write
    - edit
    - bash
`;

    expect(parseYaml(doc)).toEqual({
      llm: {
        base_url: "http://127.0.0.1:3425/v1",
        api_key: "magpie",
        model: "auto/deepseek-v4.1-flash",
        temperature: 0.2,
        stream: true,
      },
      agent: {
        max_steps: 15,
        tags: ["coding", "cli #1", "fast"],
        tools: ["read", "write", "edit", "bash"],
      },
    });
  });

  test("解析多行块标量 |（保留换行）与 >（折叠为空格）", () => {
    const doc = `
prompt_literal: |
  第一行
  第二行
    带缩进第三行

prompt_folded: >
  这一段会被
  折叠成一行

  第二段另起一行
`;

    expect(parseYaml(doc)).toEqual({
      prompt_literal: "第一行\n第二行\n  带缩进第三行",
      prompt_folded: "这一段会被 折叠成一行\n第二段另起一行",
    });
  });

  test("遇到 Tab 缩进时给出带行号的报错", () => {
    expect(() => parseYaml("llm:\n\tmodel: test")).toThrow("第 2 行");
  });

  test("loadConfig 能正确解析项目根目录的 forkagent.yml 公共策略配置", () => {
    const cfg = loadConfig({ cwd: process.cwd() });
    expect(cfg.configFiles.some((p) => p.endsWith("forkagent.yml"))).toBe(true);
    expect(cfg.maxSteps).toBe(50);
    expect(cfg.promptName).toBe("coding");
    expect(getConfigFingerprint(process.cwd())).toContain("forkagent.yml:");
  });

  test("支持块列表行尾注释、|- / >- 块标量与带引号键名", () => {
    const parsed = parseYaml(
      [
        "verify:",
        "  - bun test # 运行全部单测",
        '  - "echo # keep inside quotes" # 外部注释',
        "prompt: |-",
        "  第一行",
        "  第二行",
        "models:",
        '  "auto/glm-5.4": high',
      ].join("\n"),
    );
    expect(parsed.verify).toEqual(["bun test", "echo # keep inside quotes"]);
    expect(parsed.prompt).toBe("第一行\n第二行");
    expect((parsed.models as Record<string, unknown>)["auto/glm-5.4"]).toBe("high");
  });
});
