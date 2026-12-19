export const continuationCustodyWriters = {
  W1: "add",
  W2: "mixed",
  W3: "add",
  W4: "mixed",
  W5: "remove",
  W6: "remove",
  W7: "remove",
  W8: "remove",
  W9: "remove",
  W10: "remove",
  W11: "neutral",
  W12: "neutral",
} as const;

export type ContinuationCustodyWriterId = keyof typeof continuationCustodyWriters;
