#!/usr/bin/env bun
/**
 * 零依赖 TypeScript 静态类型检查入口：
 * 自动探测 PATH 或 ~/.nvm 下的 tsc，检查 src/ 与 tests/ 的未声明变量与类型错误。
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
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

const tscBin = findTscBinary();
if (!tscBin) {
  console.error("✗ 未找到 tsc 可执行文件，请安装 TypeScript 或将其加入 PATH。");
  process.exit(1);
}

const binDir = dirname(tscBin);
const envPath = process.env.PATH ? `${binDir}:${process.env.PATH}` : binDir;

const proc = Bun.spawnSync(
  [tscBin, "--noEmit", "--skipLibCheck", "--pretty", "false"],
  {
    cwd: process.cwd(),
    env: { ...process.env, PATH: envPath },
    stdout: "pipe",
    stderr: "pipe",
  },
);

const rawOut = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim();
// 零依赖仓库可能未安装 node_modules/bun-types，过滤仅由缺失 bun-types 导致的 TS2688 噪声
const filteredLines = rawOut
  .split(/\r?\n/)
  .filter(
    (line) =>
      line.trim().length > 0 &&
      !line.includes("error TS2688: Cannot find type definition file for 'bun-types'") &&
      !line.includes("Entry point of type library 'bun-types'") &&
      !line.includes("The file is in the program because:"),
  );

if (filteredLines.length > 0) {
  console.error(filteredLines.join("\n"));
  process.exit(1);
}

console.log(`✓ TypeScript 类型检查通过 (${tscBin})`);
