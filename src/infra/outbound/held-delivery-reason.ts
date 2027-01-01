/** Recorded reasons can end in an adapter error, which may repeat the message or its recipient. */
export const HELD_DELIVERY_REASON_FALLBACK = "another cause; its text is kept in the store only";

const REASONS: readonly (readonly [recorded: string, label: string])[] = [
  [
    "uncertain platform send: channel answered not_sent",
    "the channel found no message under this delivery's ID, which does not prove that none arrived",
  ],
  [
    "uncertain platform send: reconciliation unresolved",
    "the channel could not say whether it arrived",
  ],
  [
    "uncertain platform send: channel reconciliation was inconclusive",
    "the channel could not say whether it arrived",
  ],
  [
    "uncertain platform send: channel reconciliation was not admitted",
    "the channel could not be asked whether it arrived",
  ],
  [
    "uncertain platform send: no conclusive channel receipt",
    "it may have arrived, and the channel gave no proof",
  ],
  [
    "uncertain platform send: delivery owner reports unknown",
    "its owner already recorded an unknown outcome",
  ],
  [
    "uncertain platform send: incomplete delivery evidence",
    "the channel did not confirm the complete delivery",
  ],
  [
    "uncertain platform send: reconciliation did not confirm the complete delivery",
    "the channel did not confirm the complete delivery",
  ],
  [
    "Reconciliation did not confirm the complete queued delivery",
    "the channel did not confirm the complete delivery",
  ],
  [
    "uncertain platform send: delivery interrupted before a conclusive receipt",
    "sending was interrupted before the channel confirmed it",
  ],
  [
    "uncertain platform send: interrupted settlement",
    "storing its unknown outcome was interrupted",
  ],
  [
    "uncertain platform send: preparation for a resend was interrupted",
    "an earlier send may have arrived, and preparing it again was interrupted",
  ],
  [
    "delivery preparation was interrupted before any send",
    "preparation was interrupted before any send",
  ],
];

/** Names a recorded hold reason without any text from a channel. */
export function describeHeldDeliveryReason(recorded: string | null | undefined): string {
  return (
    REASONS.find(([start]) => recorded?.startsWith(start))?.[1] ?? HELD_DELIVERY_REASON_FALLBACK
  );
}
