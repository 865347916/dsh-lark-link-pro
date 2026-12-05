import { Context } from "@deepseek-ai/cordis";
//#region src/index.d.ts
declare const name = "dsh-lark-link-pro";
declare const inject: string[];
interface LarkLinkConfig {
  enabled?: boolean;
  groupPolicy?: "open" | "mention" | "keywords" | "reply";
  denyList?: string[];
  /** GH #14: inbound request replay switches (see FeishuConfig.replay). */
  replay?: {
    auto?: boolean;
    retentionMinutes?: number;
    maxAttempts?: number;
  };
}
/** Bridge state directory (<DSH_HOME>/lark-link-pro, overridable). */
declare function stateDir(): string;
declare function apply(ctx: Context, rawConfig: unknown): void;
//#endregion
export { LarkLinkConfig, apply, inject, name, stateDir };