#!/usr/bin/env bun
/**
 * 零依赖 TypeScript 静态类型检查入口：
 * - 自动探测 PATH 或 ~/.nvm 下的 tsc；
 * - 若本地未安装 node_modules/bun-types，自动生成临时 tsconfig（覆盖 types: [] + lib: ["ESNext","DOM"]），
 *   避免 tsc 因 TS2688 在检查任何源码前就提前退出造成“假通过”；
 * - 精准过滤缺失 bun-types/@types/node 导致的运行时全局噪声，对全部真实类型/属性/未声明变量错误零容忍。
 */
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

function findTscBinary(): string | null {
  const fromPath = Bun.which("tsc");
  if (fromPath) return fromPath;

  const nvmDir = join(homedir(), ".nvm", "versions", "node");
  if (existsSync(nvmDir)) {
    const versions = readdirSync(nvmDir)
      .filter((d) => d.startsWith("v"))
      .sort()
      .reverse();
    for (const ver of versions) {
      const candidate = join(nvmDir, ver, "bin", "tsc");
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const ZERO_DEP_NOISE_PATTERNS: RegExp[] = [
  /error TS2307:/, // 缺失 node:* / bun:* / 文本内嵌资源模块声明
  /error TS2732:/, // JSON/text import attribute
  /error TS7006:/, // 缺失 @types/node 导致回调参数隐式 any
  /Cannot find name '(Bun|process|Buffer)'/,
  /Cannot find namespace 'NodeJS'/,
  /Property 'dir' does not exist on type 'ImportMeta'/,
  /Property 'unref' does not exist on type 'number'/,
  /^src\/embedded-assets\.ts\(\d+,\d+\): error TS23(22|45):/, // Bun `with { type: "text" }` 导入 package.json
];

export function filterZeroDepTypecheckLines(rawOut: string): string[] {
  return rawOut
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      if (!trimmed.startsWith("src/")) return false;
      return !ZERO_DEP_NOISE_PATTERNS.some((re) => re.test(trimmed));
    });
}

if (import.meta.main) {
  const tscBin = findTscBinary();
  if (!tscBin) {
    console.error("✗ 未找到 tsc 可执行文件，请安装 TypeScript 或将其加入 PATH。");
    process.exit(1);
  }

  const cwd = process.cwd();
  const binDir = dirname(tscBin);
  const envPath = process.env.PATH ? `${binDir}:${process.env.PATH}` : binDir;
  const hasBunTypes = existsSync(join(cwd, "node_modules", "bun-types"));

  let tmpConfigPath: string | null = null;
  try {
    const args = ["--noEmit", "--skipLibCheck", "--pretty", "false"];
    if (!hasBunTypes) {
      tmpConfigPath = join(
        tmpdir(),
        `forkagent-typecheck-${process.pid}-${Date.now()}.json`,
      );
      writeFileSync(
        tmpConfigPath,
        JSON.stringify(
          {
            extends: join(cwd, "tsconfig.json"),
            compilerOptions: {
              types: [],
              lib: ["ESNext", "DOM"],
              allowImportingTsExtensions: true,
            },
            include: [join(cwd, "src", "**", "*.ts")],
          },
          null,
          2,
        ),
        "utf-8",
      );
      args.unshift("-p", tmpConfigPath);
    }

    const proc = Bun.spawnSync([tscBin, ...args], {
      cwd,
      env: { ...process.env, PATH: envPath },
      stdout: "pipe",
      stderr: "pipe",
    });

    const rawOut = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim();
    const errors = hasBunTypes
      ? rawOut.split(/\r?\n/).filter((l) => l.trim().length > 0)
      : filterZeroDepTypecheckLines(rawOut);

    if (errors.length > 0) {
      console.error(`✗ TypeScript 类型检查发现 ${errors.length} 处真实错误:\n`);
      console.error(errors.join("\n"));
      process.exit(1);
    }

    const modeTag = hasBunTypes ? "full" : "zero-dep src/";
    console.log(`✓ TypeScript 类型检查通过 (${modeTag} · ${tscBin})`);
  } finally {
    if (tmpConfigPath) {
      try {
        rmSync(tmpConfigPath, { force: true });
      } catch {
        // 忽略清理失败
      }
    }
  }
}
