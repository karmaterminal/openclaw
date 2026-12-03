# owning commits for agent-runner-steer-adoption.question-recovery (onAbandoned wiring: releaseBeforeTurnAdoptionRetry / cancelled settlement)
## git log -S'releaseBeforeTurnAdoptionRetry' (whole tree, non-merge)
cd8a6e26fe 2026-10-23 test(reply): drop the helper-only pre-retry release case
53cb34f058 2026-10-05 fix(reply): return the abandonment promise from the dedupe release wrapper
38e8d20474 2026-10-02 fix(reply): carry queued-turn cancellation through the reply terminal lifecycle

## git log 7e596ee0..abd870c5 -- src/auto-reply/reply/queue/enqueue.ts src/auto-reply/reply/queue/lifecycle.ts src/sessions/session-controller.mailbox-source.ts (non-merge)
462a63025a 2026-11-13 scribe-dandelion-cult | fix(queue): protect only the accounts named for owner queue protection
e51951aa99 2026-11-13 scribe-dandelion-cult | docs(queue): say whose room message the backpressure path keeps
c7ac22aa95 2026-11-13 scribe-dandelion-cult | fix(queue): protect the owner's room message only on channel-verified account provenance
8d6be0e411 2026-11-13 scribe-dandelion-cult | fix(queue): wait out a full cap for the owner's room message without spending retries
ae1554cedf 2026-11-13 scribe-dandelion-cult | fix(queue): protect the human owner's room message at overflow
fdcec8c5c3 2026-11-13 scribe-dandelion-cult | fix(queue): keep inbound dedupe claim through queue-cap drops
0f0f5fb080 2026-10-23 Emeric Dandelion Cult | fix: carry terminal queue drops across channel ingress
e158913e80 2026-10-23 Emeric Dandelion Cult | fix: stop queue-cap discards from replaying channel ingress
493d5bf21f 2026-10-22 gloss-dandelion-cult | fix(queue): release unadopted sources when a drained run returns
53cb34f058 2026-10-05 gloss-dandelion-cult | fix(reply): return the abandonment promise from the dedupe release wrapper
d1c4823226 2026-10-05 gloss-dandelion-cult | fix(reply): contain rejected terminal settlement in followup lifecycle
38e8d20474 2026-10-02 gloss-dandelion-cult | fix(reply): carry queued-turn cancellation through the reply terminal lifecycle

## enqueue.ts + mailbox-source.ts hunks (7e596ee0..abd870c5)
diff --git a/src/auto-reply/reply/queue/enqueue.ts b/src/auto-reply/reply/queue/enqueue.ts
index 56f48f6570..7ad618195b 100644
--- a/src/auto-reply/reply/queue/enqueue.ts
+++ b/src/auto-reply/reply/queue/enqueue.ts
@@ -18,6 +18,7 @@ import {
   findSessionControllerSourceMailbox,
 } from "../../../sessions/session-controller.mailbox.js";
 import { applyQueueDropPolicy, countPendingQueueItems } from "../../../utils/queue-helpers.js";
+import { isSenderInOwnerAllowFromList } from "../../command-owner-facts.js";
 import { preserveAmbientOverflowContext, preview } from "./ambient-context.js";
 import { resolveFollowupAuthorizationKey } from "./delivery-context.js";
 import { dropAbortedFollowups, rememberFollowupDrainCallback } from "./drain.js";
@@ -25,6 +26,7 @@ import {
   admitFollowupRunLifecycle,
   completeFollowupRunLifecycle,
   markFollowupRunEnqueued,
+  releaseBeforeTurnAdoptionRetry,
 } from "./lifecycle.js";
 import { followupSourceRunners, getExistingFollowupQueue, getFollowupQueue } from "./state.js";
 import {
@@ -84,7 +86,7 @@ export function enqueueFollowupRun(
     run.disableCollectBatching = true;
     run.protectFromQueueOverflow = true;
   }
-  if (options.position === "front") {
+  if (options.position === "front" || isConfiguredOwnerAccountRoomEvent(run)) {
     run.protectFromQueueOverflow = true;
   }
   // Peek before getFollowupQueue: rejecting a redelivery after the original
@@ -202,19 +204,16 @@ export function enqueueFollowupRun(
       });
       const lifecycle = run.turnAdoptionLifecycle;
       if (lifecycle) {
-        const onAbandoned = lifecycle.onAbandoned;
-        lifecycle.onAbandoned = () => {
+        const releaseRecentSource = () => {
           if (mailbox.recentSources.get(recentMessageIdKey)?.inputInstance === inputInstance) {
             mailbox.recentSources.delete(recentMessageIdKey);
           }
-          return onAbandoned?.();
         };
+        releaseBeforeTurnAdoptionRetry(lifecycle, releaseRecentSource);
         const onDropped = lifecycle.onDropped;
         if (onDropped) {
           lifecycle.onDropped = (reason) => {
-            if (mailbox.recentSources.get(recentMessageIdKey)?.inputInstance === inputInstance) {
-              mailbox.recentSources.delete(recentMessageIdKey);
-            }
+            releaseRecentSource();
             return onDropped(reason);
           };
         }
@@ -266,6 +265,15 @@ function settleFollowupQueueRefusal(
   queue: ReturnType<typeof getFollowupQueue>,
   run: FollowupRun,
 ): void {
+  // Frond (karmaterminal, #1564): the configured owner's room message, posted from the owner's own
+  // account, is never lost to capacity. Under every policy, drop:new included, its refusal is
+  // retryable backpressure that spends no retry budget; the ingress owner paces the retry. Requests
+  // and other senders keep their accounting.
+  if (isConfiguredOwnerAccountRoomEvent(run)) {
+    run.onQueueDisposition?.("queue-cap");
+    completeFollowupRunLifecycle(run, "backpressure");
+    return;
+  }
   let protectedPendingCount = 0;
   for (const item of queue.items) {
     if (!queue.inFlight.has(item) && item.protectFromQueueOverflow === true) {
@@ -286,6 +294,47 @@ function settleFollowupQueueRefusal(
   );
 }
 
+// Frond (karmaterminal, #1564): channels whose plugins set account provenance (senderAccountVerified)
+// from verified platform account metadata. Every other channel is unsupported, so its owner's room
+// message stays ambient: Feishu and Mattermost, whose bot flags were not reviewed as provenance, and
+// the channels with no such signal, among them iMessage, IRC, LINE, Microsoft Teams, Signal, SMS and
+// WhatsApp. A plugin outside this set gains nothing by setting the fact.
+const OWNER_ACCOUNT_PROVENANCE_CHANNELS: ReadonlySet<string> = new Set([
+  "discord",
+  "slack",
+  "telegram",
+]);
+
+// Frond (karmaterminal, #1564): queue policy for this cut, not a criterion for whose words count. The
+// configured owner's unaddressed room message, posted from the owner's own account, is not ambient
+// chatter. The owner's accounts are the sender ids in messages.groupChat.ownerQueueProtectionAccounts,
+// which is unset (nobody protected) by default and never derived from command authority:
+// commands.ownerAllowFrom, the owner bit, operator.admin scope and operator profiles grant nothing
+// here. The channel must also have verified that the account itself posted it, not a bot or app
+// account, webhook, relay or proxy speaking for it; absent or ambiguous provenance is not protected.
+// Agent and Gateway traffic stays bounded by ordinary ambient discard and the cap on purpose: Gateway
+// error storms have flooded rooms. A designated agent lane would need its own authenticated,
+// storm-safe contract (loop and rate limits, a circuit breaker); it is not part of this policy.
+function isConfiguredOwnerAccountRoomEvent(run: FollowupRun): boolean {
+  const execution = run.run;
+  return (
+    run.currentInboundEventKind === "room_event" &&
+    execution.senderAccountVerified === true &&
+    OWNER_ACCOUNT_PROVENANCE_CHANNELS.has(execution.messageProvider ?? "") &&
+    isSenderInOwnerAllowFromList(
+      execution.config,
+      {
+        channel: execution.messageProvider,
+        accountId: execution.agentAccountId,
+        senderId: execution.senderId,
+        senderE164: execution.senderE164,
+      },
+      // Always a list: the matcher reads commands.ownerAllowFrom when given none.
+      execution.config.messages?.groupChat?.ownerQueueProtectionAccounts ?? [],
+    )
+  );
+}
+
 function isDiscardableRoomEvent(run: FollowupRun): boolean {
   return (
     run.currentInboundEventKind === "room_event" &&
diff --git a/src/sessions/session-controller.mailbox-source.ts b/src/sessions/session-controller.mailbox-source.ts
index c49e306fc2..f48d4ec631 100644
--- a/src/sessions/session-controller.mailbox-source.ts
+++ b/src/sessions/session-controller.mailbox-source.ts
@@ -410,7 +410,8 @@ export function abortSessionControllerInput(
           !input.custody.adopted &&
           !input.custody.completed
         ) {
-          void notifySessionControllerSourceAbandonment(input.source, input.custody);
+          // A committed abort ends ownership by intent: cancellation, not abandonment.
+          void notifySessionControllerSourceAbandonment(input.source, input.custody, "cancelled");
         }
       }
     }
@@ -535,7 +536,10 @@ export function holdSessionControllerSourceWithdrawal(
 function notifySessionControllerSourceAbandonment(
   run: Pick<FollowupRun, "turnAdoptionLifecycle">,
   state: SessionControllerSourceCustody,
-  dropReason?: FollowupQueueDisposition,
+  disposition?:
+    | "cancelled"
+    | "backpressure"
+    | { kind: "dropped"; reason: FollowupQueueDisposition },
 ): void | Promise<void> {
   const prior = state.abandonment;
   if (prior) {
@@ -547,10 +551,17 @@ function notifySessionControllerSourceAbandonment(
   const notification: NonNullable<SessionControllerSourceCustody["abandonment"]> = {};
   state.abandonment = notification;
   try {
+    const lifecycle = run.turnAdoptionLifecycle;
+    // A queue-policy drop is terminal. Cancellation and backpressure reopen the
+    // source without spending retry budget; genuine abandonment spends an attempt.
     const completion =
-      dropReason && run.turnAdoptionLifecycle?.onDropped
-        ? run.turnAdoptionLifecycle.onDropped(dropReason)
-        : run.turnAdoptionLifecycle?.onAbandoned?.();
+      typeof disposition === "object" && lifecycle?.onDropped
+        ? lifecycle.onDropped(disposition.reason)
+        : (disposition === "cancelled" || lifecycle?.abortSignal?.aborted) && lifecycle?.onCancelled
+          ? lifecycle.onCancelled()
+          : disposition === "backpressure" && lifecycle?.onBackpressure
+            ? lifecycle.onBackpressure()
+            : lifecycle?.onAbandoned?.();
     if (completion) {
       notification.completion = Promise.resolve(completion);
       void notification.completion.catch(() => {});
@@ -566,7 +577,11 @@ function notifySessionControllerSourceAbandonment(
 export function completeSessionControllerSourceLifecycle(
   run: Pick<FollowupRun, "turnAdoptionLifecycle" | "controllerInput" | "controllerClaim">,
   state: SessionControllerSourceCustody,
-  disposition?: "consumed" | { kind: "dropped"; reason: FollowupQueueDisposition },
+  disposition?:
+    | "consumed"
+    | "cancelled"
+    | "backpressure"
+    | { kind: "dropped"; reason: FollowupQueueDisposition },
 ): void {
   if (state.completed) {
     return;
@@ -591,11 +606,7 @@ export function completeSessionControllerSourceLifecycle(
     try {
       abandonment =
         disposition !== "consumed" && !state.adopted
-          ? notifySessionControllerSourceAbandonment(
-              run,
-              state,
-              typeof disposition === "object" ? disposition.reason : undefined,
-            )
+          ? notifySessionControllerSourceAbandonment(run, state, disposition)
           : undefined;
     } catch (error) {
       return afterFailure(error);
