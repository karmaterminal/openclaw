# owning commits for queue.drain-restart (restart-drain abort listener in mailbox-cleanup)
## git log -S'followedRestartDrainSignal' -- src/sessions/session-controller.mailbox-cleanup.ts

## git log 7e596ee0..abd870c5 -- src/sessions/session-controller.mailbox-cleanup.ts src/auto-reply/reply/queue/lifecycle.ts src/auto-reply/reply/queue/state.ts (non-merge)
8d6be0e411 2026-11-13 scribe-dandelion-cult | fix(queue): wait out a full cap for the owner's room message without spending retries
fdcec8c5c3 2026-11-13 scribe-dandelion-cult | fix(queue): keep inbound dedupe claim through queue-cap drops
0f0f5fb080 2026-10-23 Emeric Dandelion Cult | fix: carry terminal queue drops across channel ingress
e158913e80 2026-10-23 Emeric Dandelion Cult | fix: stop queue-cap discards from replaying channel ingress
493d5bf21f 2026-10-22 gloss-dandelion-cult | fix(queue): release unadopted sources when a drained run returns
53cb34f058 2026-10-05 gloss-dandelion-cult | fix(reply): return the abandonment promise from the dedupe release wrapper
d1c4823226 2026-10-05 gloss-dandelion-cult | fix(reply): contain rejected terminal settlement in followup lifecycle
38e8d20474 2026-10-02 gloss-dandelion-cult | fix(reply): carry queued-turn cancellation through the reply terminal lifecycle

## mailbox-cleanup.ts hunk (7e596ee0..abd870c5)
diff --git a/src/sessions/session-controller.mailbox-cleanup.ts b/src/sessions/session-controller.mailbox-cleanup.ts
index a920df144f..afab73814b 100644
--- a/src/sessions/session-controller.mailbox-cleanup.ts
+++ b/src/sessions/session-controller.mailbox-cleanup.ts
@@ -1,5 +1,6 @@
-/** Captured mailbox batch cleanup and summary bookkeeping. */
+import { createAgentRunRestartAbortError } from "../agents/run-termination.js";
 import type { FollowupRun } from "../auto-reply/reply/queue/types.js";
+import { getGatewayRestartDrainSignal } from "../process/gateway-work-admission.js";
 import { defaultRuntime } from "../runtime.js";
 import { isCurrentSessionControllerTurnInput } from "./session-controller.context.js";
 import type {
@@ -8,9 +9,15 @@ import type {
 } from "./session-controller.contracts.js";
 import {
   abortSessionControllerInput,
+  completeSessionControllerSourceLifecycle,
   retireSessionControllerInput,
 } from "./session-controller.mailbox-source.js";
+import { runWithSessionControllerCleanup } from "./session-controller.owner-context.js";
+import { sessionControllers } from "./session-controller.state.js";
+
+let followedRestartDrainSignal: AbortSignal | undefined;
 
+/** Captured mailbox batch cleanup and summary bookkeeping. */
 /** Snapshots aggregate summary sources shared by selection and captured cleanup. */
 export function captureSessionControllerMailboxSummarySources(
   mailbox: SessionControllerMailbox,
@@ -168,3 +175,50 @@ export function clearSessionControllerMailbox(
   }
   return cleared;
 }
+
+/** Waiting inputs retire on restart; active producers remain with the shutdown drain owner. */
+export function bindSessionControllerMailboxRestartDrain(): void {
+  const signal = getGatewayRestartDrainSignal();
+  if (followedRestartDrainSignal === signal) {
+    return;
+  }
+  followedRestartDrainSignal = signal;
+  signal.addEventListener(
+    "abort",
+    () => {
+      // Capture owners before cleanup can mutate the registry or publish a successor.
+      const mailboxes = [...sessionControllers.values()].flatMap((owner) =>
+        owner.mailbox ? [owner.mailbox] : [],
+      );
+      // Restart may originate inside a turn; selection must not depend on its context.
+      runWithSessionControllerCleanup(() => {
+        for (const mailbox of mailboxes) {
+          const waiting = mailbox.entries.filter(
+            (input) => (!input.claim || input.claim.released) && input.phase !== "injecting",
+          );
+          clearSessionControllerMailbox(
+            mailbox,
+            completeRestartClearedSource,
+            waiting,
+            undefined,
+            createAgentRunRestartAbortError(),
+          );
+        }
+      });
+    },
+    { once: true },
+  );
+}
+
+// Use the existing source custody without submitting missing followup work.
+// Shutdown relinquishes waiting turns on purpose: cancellation, not abandonment.
+function completeRestartClearedSource(source: FollowupRun): void {
+  const input = source.controllerInput;
+  if (input) {
+    completeSessionControllerSourceLifecycle(
+      source,
+      source.controllerClaim?.custody ?? input.custody,
+      "cancelled",
+    );
+  }
+}
