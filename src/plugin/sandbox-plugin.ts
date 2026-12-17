import {
  getActiveExecBackend,
  getActiveShellSandboxConfig,
  LocalExecBackend,
  resolveExecBackend,
  setActiveExecBackend,
  setActiveShellSandboxConfig,
  type ExecBackend,
  type ExecBackendName,
  type ShellSandboxConfig,
} from "../tools/exec-backend.ts";
import { definePlugin, type ForkPlugin } from "./kernel.ts";

export interface SandboxPluginService {
  readonly backend: ExecBackend;
  readonly config: ShellSandboxConfig;
}

/**
 * 可选执行隔离沙箱插件（`sandbox-plugin`）：
 * 按可用性自动探测 `bun-sandbox`（零外部依赖优先）→ `docker` → 回落 `local`，
 * 挂载后将活动 `ExecBackend` 切换至已探测后端，卸载时自动恢复 `local`。
 */
export function createSandboxPlugin(
  options?: Partial<ShellSandboxConfig>,
): ForkPlugin {
  const config: ShellSandboxConfig = {
    backend: (options?.backend ?? "auto") as ExecBackendName,
    network: options?.network === true,
    allowedDomains: [...(options?.allowedDomains ?? [])],
    dockerImage: options?.dockerImage,
  };

  return definePlugin({
    name: "sandbox-plugin",
    version: "0.1.0",
    description: "Shell 执行隔离后端插件（auto / bun-sandbox / docker / local）",
    source: "builtin",
    setup(ctx) {
      const previous = getActiveExecBackend();
      const previousCfg = getActiveShellSandboxConfig();
      const resolved = resolveExecBackend(config.backend, {
        dockerImage: config.dockerImage,
      });
      setActiveExecBackend(resolved);
      setActiveShellSandboxConfig(config);
      ctx.provide<SandboxPluginService>("sandbox", {
        backend: resolved,
        config,
      });
      ctx.onDispose(() => {
        setActiveExecBackend(previous ?? new LocalExecBackend());
        setActiveShellSandboxConfig(previousCfg);
      });
    },
  });
}
