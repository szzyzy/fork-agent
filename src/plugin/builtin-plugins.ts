import {
  bashGuardHook,
  llmDlpGuardHook,
  secretRedactorHook,
  toolOutputSpillerHook,
  workspaceSnapshotHook,
} from "../agent/builtin-hooks.ts";
import { outboundDlpBrokerHook } from "../agent/outbound-dlp.ts";
import {
  createUntrustedIsolationHook,
  type UntrustedIsolationHookOptions,
} from "../agent/untrusted-hook.ts";
import { definePlugin, type ForkPlugin } from "./kernel.ts";

/**
 * 内置核心安全与上下文护栏插件（Dogfooding：以标准插件方式挂载，支持 /plugin off core-guardrails 运行时热卸载）
 */
export function createCoreGuardrailsPlugin(
  disabledHooks: string[] = [],
  untrustedOptions?: UntrustedIsolationHookOptions,
): ForkPlugin {
  const disabledSet = new Set(disabledHooks.map((n) => n.trim().toLowerCase()));

  return definePlugin({
    name: "core-guardrails",
    version: "0.4.0",
    description:
      "内置安全与上下文护栏包（bash-guard / outbound-dlp / llm-dlp-guard / secret-redactor / untrusted-data-isolation / tool-output-spiller / workspace-snapshot）",
    source: "builtin",
    setup(ctx) {
      for (const hook of [
        bashGuardHook,
        outboundDlpBrokerHook,
        llmDlpGuardHook,
        secretRedactorHook,
        createUntrustedIsolationHook(untrustedOptions),
        toolOutputSpillerHook,
        workspaceSnapshotHook,
      ]) {
        ctx.registerHook({
          ...hook,
          enabled: !disabledSet.has(hook.name.toLowerCase()),
        });
      }
    },
  });
}
