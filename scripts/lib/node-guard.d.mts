/** node-guard.mjs 的类型声明：单测与 tsc 需要它，运行时用的是同名 .mjs（不能是 .ts，见 .mjs 顶部注释）。 */

export const MIN_NODE_MAJOR: number;
export const MIN_FLAG_VERSION: string;

export type SupportInput = {
  features?: { typescript?: string | false };
  version?: string;
  execArgv?: readonly string[];
  nodeOptions?: string;
  /** 当前脚本路径（用于把指引里的示例命令写成真实脚本名）。 */
  script?: string;
};

export type SupportState = {
  ok: boolean;
  mode: string | false;
  version: string;
  reason: string;
  guidance: string;
};

export function checkTypeScriptSupport(input?: SupportInput): SupportState;

export function requireTypeScriptSupport(input?: SupportInput): SupportState;
