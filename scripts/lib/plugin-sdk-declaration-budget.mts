// Raised for OpenClaw ID membership, connected-app ingress principals, and decision/model
// catalog contracts (2026-11-09..13: 5,249,082 -> 5,315,563 bytes across ~1,500 commits);
// the cap exists to force a conscious decision on published declaration growth.
// Frond (karmaterminal): +41,000 for continuation's published declarations (cont-v9 measured on
// ronan: upstream 7e596ee06d 5,386,324 bytes, already 788 over its own window; candidate
// 5,425,614, delta 39,290), then +2,504 for the #1001-open sovereign-prompt contracts (2,463) and
// the continuation busySkipBackoff JSDoc correction (41): 151019db 5,425,609 -> abd870c5 5,428,113,
// keeping the 927-byte headroom under the window (🌫's diagnosis, 2026-12-03).
export const MAX_PUBLIC_PLUGIN_SDK_DECLARATION_BYTES = 5_363_504;
// Rolldown can repartition equivalent declaration chunks between clean builds; measured spread is
// about 29 KiB across hosts. Keep one 64 KiB scheduling window above the intentional size ratchet.
export const PLUGIN_SDK_DECLARATION_OUTPUT_VARIANCE_BYTES = 64 * 1024;

export function isPrivateQaPluginSdkBuild(env: NodeJS.ProcessEnv): boolean {
  return env.OPENCLAW_BUILD_PRIVATE_QA === "1";
}

export function evaluatePluginSdkDeclarationBudget({
  declarationBytes,
}: {
  declarationBytes: number;
}) {
  const ratchetBytes = MAX_PUBLIC_PLUGIN_SDK_DECLARATION_BYTES;
  const budgetBytes = ratchetBytes + PLUGIN_SDK_DECLARATION_OUTPUT_VARIANCE_BYTES;
  return {
    budgetBytes,
    ratchetBytes,
    shouldFail: declarationBytes > budgetBytes,
    varianceBytes: PLUGIN_SDK_DECLARATION_OUTPUT_VARIANCE_BYTES,
  };
}
