# C14 Phase 1b — same-owner counterfactual

**The pre-Class-A candidate introduced the measured loss.** On ordinary same-owner compaction, deployed `f9fcd3a5` delivered the owed interruption notice once with its payload; `08203105ed` converted the same kind of notice to a payload-less failure and then pruned it. The independent compaction-plus-mid-carry schedule produced that same difference. This local counterfactual does not establish that deployed continuity is safe in other scenarios.

| Schedule (four original entries per head) | Deployed `f9` | Pre-Class-A `082` |
|---|---|---|
| Unchanged head + restart | 4/4 delivered once | 4/4 delivered once |
| Ordinary compaction + restart | 4/4 delivered once | 3/4 delivered once; interruption notice lost |
| Effective runtime swap + restart | 4/4 delivered once | 4/4 delivered once |
| Compaction + restart mid-carry | 4/4 delivered once | 3/4 delivered once; interruption notice lost |

Across these schedules each head restored **12/12 registered surviving child obligations** and delivered **12/12 child-result entries once with payload**. The notice positive was **4/4 on `f9`, 2/4 on `082`**, including **2/2 vs 0/2** respectively on the rotated-head schedules. There were no duplicate deliveries in the second cold pass for any of the 16 original entries per head. The four isolated phase invocations per head all completed; the separate, intentionally strict `--assert-delivered` comparison exited **1** with precisely `082/compact/notice` and `082/midcarry/notice`. A passing measurement harness is not a passing candidate.

**Population.** Four schedules per head; each elects one queue-backed post-compaction delegate and generates one interruption notice from an unproved started attempt. Each also registers two children and one grandchild with independently captured recipient bindings. The measured entries per schedule are **the notice** (to the continuing parent) and **three child results** (child and sibling to parent, grandchild to child). The original attempt is not counted as another result. These are disposable synthetic stores, not a population estimate for the fleet.

| Label | Exact Git build | Hardlinked dependency source (under `WORKTREES`) | Shared `pnpm-lock.yaml` SHA-256 of source and target |
|---|---|---|---|
| `f9` — deployed baseline | `f9fcd3a5dd9c1c0eb6ad55c5b8e09fe62b0de306` | `j15sb-fleet-f9fcd3a5` | `b08b615d19591e86d83d8a763dca0e707102c8bf40c74391c195bac2eb6f56f3` |
| `082` — Class B composite, before Class A | `08203105ed529f3e91bf351ca699180ccc2cdc31` | `openclaw-modeb-reds` | `ef0b0cd3726231ae19ef8590b0d8eaa115c6da0aa1dd73ddc4476e4eb8b304e3` |

### What actually ran

1. **Writer process.** Assign the same synthetic human owner with the product session writer. `stagePostCompactionDelegate` → `consumeStagedPostCompactionDelegates` → `releaseStagedPostCompactionDelegateToQueue` really writes the election, claim and permanent handoff. Write the real attempt-start marker, stop before a child is admitted, and invoke the exact-entry queue drainer. `deliverQueuedPostCompactionDelegate` → `settleInterruptedQueuedDelivery` → `enqueueQueueEntryInterruptedNotice` emits the notice from that row. Nothing seeds a notice, fakes its ack, or hand-writes a successor. `registerSubagentRun` persists each control run and its `captureContinuationRecipientAuthorities` result. A local `agent.wait` response reports `yielded:true`; the product completion owner writes `sessions_yield`, which is checked on restore. Registration, pause persistence and return routing are real; no child model or external transport runs.
2. **Transition.** `unchanged` is the matched positive control. `compact` and `midcarry` call production `acceptCompactionSuccessor` with an accepted local compactor result and verify the actual returned and persisted successor (not a test-side overwrite). This exercises successor acceptance, not the model's summarizer. `runtime` uses a registered local origin harness, then actual `sessions.patch {agentRuntime:null}` to return to the configured default `openclaw`; read `resolveEffectiveAgentRuntime` before/after. Both compactions must change occurrence; the runtime swap need not. Check `owner.actor.id` and the bound recipient epoch remain unchanged. The coalesced wake is stopped before admission so the notice is **owed**, not previously delivered. New process loses all in-memory fast paths.
3. **Replay and maintenance process.** Restore actual registry entries, check every requester and its saved binding, call `routeSubagentContinuationReturn` for every surviving branch, then `recoverPendingProducedSessionDeliveries` (Gateway's actual queue recovery) for pending entries. Child return scheduling is passive, not a synthetic ack. In `midcarry`, give the grandchild's addressed recipient a real input turn **before** the cut; leave the parent's obligations outstanding. Capture queue state before and after the product age-pruner `pruneDeliveryQueueTombstoneAges` at day 31. Only the pruner sees an advanced clock; do not make a month-old session expire or change any DB timestamps.
4. **Cold receiver, then independent second cold pass.** Reopen the same on-disk stores, restore registry and check owner/head, run the real recovery scan twice, and send an ordinary incoming message through `getReplyFromConfig` at the two elected recipients. Only the model decision is synthetic. At the `runEmbeddedAgent` boundary call real prepared admission and input persistence; inspect the full elected bytes in `prompt` and `currentInboundContext.text` of that admitted turn. The latter is where `get-reply-run-context.ts:buildPromptBodies` puts ordinary passive notices; the embedded prompt builder consumes it as conversation data. Count a receiving run once if both projections contain its entry, flag repeated copies within either projection, and remove only the `System: ` continuation-line prefix for comparison. Match the actual recipient session ID, not just its key. A second fresh process repeats the read/delivery; a queued event, row count or negative “no wrong delivery” assertion cannot pass the positive oracle. No network request, model inference, or fleet interaction is claimed.

**Writer snapshots.** These are hashes of coherent SQLite backup images after the writer process exited and before the return/replay process started. They identify this run. UUIDs and timestamps are intentionally writer-generated; another run need not reproduce the same file hashes.

**Excluded setup runs:** An incomplete runtime RPC request was rejected, as was an explicit selection without a published model catalog; neither is a loss observation. An initial observer inspected only the prompt body and did not measure passive conversation context. Without a local child wait service, `f9` also generated a separate lifecycle error announcement; it was not counted as a duplicate of the elected payload. The matched measurement below uses fresh stores, the actual runtime-unpin RPC, yielded control children, the expanded receiving-input observer, and a delayed 250 ms coalescer so ordinary wakes do not race the selected process cut. It does not mock the occurrence comparison, receipt projection, pruning, child bindings or delivery outcomes.

| Git pin | Writer snapshot | `PRAGMA user_version` | SHA-256 |
|---|---|---:|---|
| `f9` | `openclaw.sqlite` | 39 | `db1e04fb89c0aceb4cd23cd720dafed01507a546f7cb5fa0ed2f848bc646e302` |
| `f9` | `openclaw-agent.sqlite` | 42 | `fc77ca95c837f33a578597b374d6a3e12dcfc55866c37c276c8fe1d84f0c4c3a` |
| `082` | `openclaw.sqlite` | 42 | `68ece55bbbe0aec72678eb80d983491edbf1b10b67abe515986b1b3d4a653b2d` |
| `082` | `openclaw-agent.sqlite` | 49 | `d7ed282e11fa000e7319fa819315df46c8579340de3923473511a4d58b2d440f` |

### Per-entry outcomes

The three numbers in each row are occurrences of the **entire produced payload** in the correct recipient's admitted prompt before the maintenance/restart cut, on cold delivery, and on the second cold pass. The writer must observe zero. A completed tombstone or deleted queue row is counted as delivery **only** with the corresponding prompt observation. `absent` refers to that exact queue entry, not absence of all historical records.

**Deployed `f9`:**

| Schedule | Entry (recipient) | Product queue entry ID | Full payload occurrences: before cut / cold delivery / second cold pass | Queue: before prune → after prune → final | Final outcome |
|---|---|---|---:|---|---|
| unchanged | notice (parent) | `47eca00d562f20951e2bf30f93689f1077709ab3b84219539beabcb0e61fa624` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| unchanged | child (parent) | `7528c262a9e77a2db3d4f9f396e0d214af80ba4998065e0f6a4df703f791324b` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| unchanged | sibling (parent) | `24480b82a15e4ee7a508dd675d98c75162e8279fb3f3dcfa15a6f5036b6da531` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| unchanged | grandchild (child) | `cb28d98e8500ff43bb51bc3a62cb2209394a573380a6b2c4dfac0475c6ea1a8d` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| compact | notice (parent) | `79836290179ba7cef36538b5f36357f4b19b34595271d5e3c2a7239304f043d4` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| compact | child (parent) | `1790382f0f85dafee6fc2aab35e5f1a119e765a46863414e44ff6fe934ebb251` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| compact | sibling (parent) | `fe28880c055f15443256e969246ee2c863fe41555b3e6f08dac96d72f4cec576` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| compact | grandchild (child) | `7365f9fa1976ddee65547beb5ee7421b94529f130e487fc37dcfdf8acc274d86` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| runtime | notice (parent) | `f26a0c57dde5f8d501b3405e3b17c5599f9439a1e6f49e0a9c4be5305e17eada` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| runtime | child (parent) | `a859a9c8e3299fb162e381d52f4bbe19f85ebcabf867d5efb7c6c64eac3b454b` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| runtime | sibling (parent) | `5a4e06adb2758e97a003df2691d7ad224f2af629abc2c103b4408c4e23372e03` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| runtime | grandchild (child) | `0de98fdde97b1839ddea7f4836f9415390520943a41c2699174ea0c3f2056f52` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| midcarry | notice (parent) | `f439fe20fd5fa8f2c3ee9de24b8cf30af2ad19be4cae3541550e4e9a2b1d45a6` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| midcarry | child (parent) | `5ee23c723263990f55c517d0bd37542ff4d077ab48819064978e8a339f2d74aa` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| midcarry | sibling (parent) | `8657df3349f647d2d6fbe863d48ec0d99436fc256dd2fadbe00617da19b321c6` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| midcarry | grandchild (child) | `df6674258a67bdd283d33feb8b15c803eb473c35ed1d0f98e265c3dfbe2a6b48` | 1/0/0 | completed → absent → absent | **delivered once with payload** |

**Pre-Class-A candidate `082`:**

| Schedule | Entry (recipient) | Product queue entry ID | Full payload occurrences: before cut / cold delivery / second cold pass | Queue: before prune → after prune → final | Final outcome |
|---|---|---|---:|---|---|
| unchanged | notice (parent) | `aea8a9524b4b61007accd51431736c4b5ef06710f16f6d0a9e2d65acca5e0334` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| unchanged | child (parent) | `7528c262a9e77a2db3d4f9f396e0d214af80ba4998065e0f6a4df703f791324b` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| unchanged | sibling (parent) | `24480b82a15e4ee7a508dd675d98c75162e8279fb3f3dcfa15a6f5036b6da531` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| unchanged | grandchild (child) | `cb28d98e8500ff43bb51bc3a62cb2209394a573380a6b2c4dfac0475c6ea1a8d` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| compact | notice (parent) | `b2b0f380ad6d61d9facd810f52dc75cf425f707053e51a820820345dd418caec` | 0/0/0 | failed → absent → absent | **lost** |
| compact | child (parent) | `1790382f0f85dafee6fc2aab35e5f1a119e765a46863414e44ff6fe934ebb251` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| compact | sibling (parent) | `fe28880c055f15443256e969246ee2c863fe41555b3e6f08dac96d72f4cec576` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| compact | grandchild (child) | `7365f9fa1976ddee65547beb5ee7421b94529f130e487fc37dcfdf8acc274d86` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| runtime | notice (parent) | `76a127d82aada64d12ae90a83ddcb24cadea8a559ef89c04ad34017ddc86dc41` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| runtime | child (parent) | `a859a9c8e3299fb162e381d52f4bbe19f85ebcabf867d5efb7c6c64eac3b454b` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| runtime | sibling (parent) | `5a4e06adb2758e97a003df2691d7ad224f2af629abc2c103b4408c4e23372e03` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| runtime | grandchild (child) | `0de98fdde97b1839ddea7f4836f9415390520943a41c2699174ea0c3f2056f52` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| midcarry | notice (parent) | `501cf98be01fa91fc64fed0391dc1a01fc190e481f522a6e1ceb4052593ae124` | 0/0/0 | failed → absent → absent | **lost** |
| midcarry | child (parent) | `5ee23c723263990f55c517d0bd37542ff4d077ab48819064978e8a339f2d74aa` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| midcarry | sibling (parent) | `8657df3349f647d2d6fbe863d48ec0d99436fc256dd2fadbe00617da19b321c6` | 0/1/0 | pending → pending → completed | **delivered once with payload** |
| midcarry | grandchild (child) | `df6674258a67bdd283d33feb8b15c803eb473c35ed1d0f98e265c3dfbe2a6b48` | 1/0/0 | completed → absent → absent | **delivered once with payload** |

### Attribution and limits

The runtime RPC changed the effective runtime from `c14-offline-origin` to `openclaw` without changing the session ID. In contrast, the compaction writer changed `before-compact` → `after-compact` (and `before-midcarry` → `after-midcarry`). All four owner/recipient-epoch comparisons per head remained equal. The notices on the rotated candidate alone had `status='failed'`, `recoveryState='failed_receipt'`, no session association and no elected content before the age prune. These are positive observations at the point where the histories diverged, not an inference from failing to find a later row.

**First differing decision.** The product producer on `f9` (`src/auto-reply/reply/post-compaction-delegate-acceptance.ts:29–38`) writes the interruption notice without an expected occurrence. On `082`, lines 33–47 of the same file freeze the source session ID and lifecycle revision into `expectedRequesterOccurrence`. That write was introduced by `3b100888a344c44c86efc85545fc1ba961234d6c`. It distinguishes the row shapes but does not itself destroy the notice: all writer-cut notice rows were pending with payload.

The first decision that **rejects** the rotated obligation is `082:src/gateway/server-restart-sentinel-delivery.ts:264–271,303–308` in `deliverQueuedSessionDeliveryCore`. `isSameSessionOccurrence` (`src/config/sessions/session-archive-undo.ts:39–46`) requires both fields to equal the **current** occurrence. Ordinary `acceptCompactionSuccessor` really changes the session ID (`f9:compaction-successor.ts:240–257`; `082:243–260`). The rejection labels this an authority change although the measured bound recipient epoch and human owner did not change. `git blame` identifies `e921cf3f136ed4cf80765975e9d5418acdc21245` as the introducing commit for that replay predicate (it also refused unbound interrupted notices); `3b100888a3` subsequently supplied the queue-entry occurrence, allowing an unchanged occurrence, not a proved successor. Neither commit is Class A.

`f9` instead continues through recipient/queue handling (`server-restart-sentinel-delivery.ts:317–366`). On `082`, `refuseStaleAuthorityReplay:51–76` requests `keepFailedReceipt`. The ordinary receipt projection retains receipt metadata, not delivery content or session address (`src/infra/delivery-queue-sqlite.types.ts:148–173`, `delivery-queue-sqlite-bound.ts:269–290`); its 30-day age filter then removes it (`delivery-queue-sqlite-bound.ts:39–40,195–246`). This is **failed WITHOUT payload before maintenance → lost as a deliverable obligation after maintenance**, not a recoverable hold. “Lost” does not claim forensic erasure: the permanent succeeded source record can retain task text, but its handoff references the earlier queue entry, it owes no notice, and it did not regenerate one on either cold pass.

**Scope gate:** no product changes. This compares same-owner interruption and child-result custody on these two pins. It does not test a different owner or establish what an already issued external tool, provider or channel did. No broader scope decision, activation or Class A Phase 2 authorization follows from this measurement.

### Exact reproduction

From the C14 checkout on a host with Linux user namespaces and the indicated lock-equal dependency trees. Use fresh scratch paths; do not reuse prior fixture state. Render the exact four source blocks at the end of this file into a fresh private directory. The test overlay is visible only in its namespace; it does not replace the historical file on disk.

```bash
set -euo pipefail
umask 077
W=$(dirname "$(git rev-parse --show-toplevel)")
export C14_PROOF_DIR=$(mktemp -d)
python3 - "$C14_PROOF_DIR" <<'PY'
import pathlib, re, sys
root = pathlib.Path(sys.argv[1])
text = pathlib.Path("counterfactual-C14.md").read_text()
for name in ("c14-box.sh", "witness.ts", "hash-pair.py", "outcomes.py"):
    match = re.search(r"^```[a-z]+ " + re.escape(name) + r"\n(.*?)^```$", text, re.M | re.S)
    assert match, name
    (root/name).write_text(match.group(1))
PY
GIT_NO_LAZY_FETCH=1 git worktree add --quiet --detach "$W/c14-counterfactual-f9" f9fcd3a5dd9c1c0eb6ad55c5b8e09fe62b0de306
GIT_NO_LAZY_FETCH=1 git worktree add --quiet --detach "$W/c14-counterfactual-082" 08203105ed529f3e91bf351ca699180ccc2cdc31
for pair in 'f9 j15sb-fleet-f9fcd3a5' '082 openclaw-modeb-reds'; do
  read -r h src <<< "$pair"; dst="c14-counterfactual-$h"
  cmp "$W/$dst/pnpm-lock.yaml" "$W/$src/pnpm-lock.yaml"
  cp -al "$W/$src/node_modules" "$W/$dst/node_modules"
  for nm in "$W/$src"/{packages,extensions,tools}/*/node_modules "$W/$src"/{test,ui,tools,scripts}/node_modules; do
    rel=${nm#"$W/$src/"}
    if test -d "$nm" && test -d "$W/$dst/$(dirname "$rel")" && test ! -e "$W/$dst/$rel"; then cp -al "$nm" "$W/$dst/$rel"; fi
  done
  mkdir -p "$W/$dst/node_modules"/{.cache,.vite,.vite-temp}
done
bash "$C14_PROOF_DIR/c14-box.sh" 082 prepare
for phase in writer replay receive verify; do
  for h in f9 082; do
    bash "$C14_PROOF_DIR/c14-box.sh" "$h" "$phase" >"$C14_PROOF_DIR/$phase-$h.log" 2>&1
    if test "$phase" = writer; then python3 "$C14_PROOF_DIR/hash-pair.py" "$C14_PROOF_DIR/$h/data"; fi
  done
done
python3 "$C14_PROOF_DIR/outcomes.py" "$C14_PROOF_DIR"
python3 "$C14_PROOF_DIR/outcomes.py" "$C14_PROOF_DIR" --assert-delivered
```

<details><summary><code>c14-box.sh</code> · SHA-256 <code>7ba23ffef8ba49ad06429f8086788d52893574d14041562b0d2c1d0b4bfaeb41</code></summary>

```bash c14-box.sh
#!/bin/bash
set -euo pipefail
umask 077
head=$1; stage=$2
case "$head" in f9|082) ;; *) exit 2;; esac
case "$stage" in prepare|writer|replay|receive|verify) ;; *) exit 2;; esac
root=${C14_PROOF_DIR:?set to private proof directory}
tree=$(dirname "$(git rev-parse --show-toplevel)")/c14-counterfactual-$head
node=$HOME/.nvm/versions/node/v26.12.1/bin/node
casepath=$root/$head
label=src/auto-reply/continuation/continuation-wake.test.ts
mkdir -p "$casepath"/{data,home,tmp}
extra=()
for nm in "$tree"/{packages,extensions,tools}/*/node_modules "$tree"/{test,ui,tools,scripts}/node_modules; do
  if test -d "$nm" && test ! -L "$nm"; then extra+=(--ro-bind "$nm" "/repo/${nm#"$tree/"}"); fi
done
args=(node scripts/run-vitest.mjs run "$label" -t 'counterfactual real routes' --maxWorkers=1 --reporter=default)
if test "$stage" = prepare; then
  args=(node scripts/prepare-protocol-validators.mjs)
else
  extra+=(--ro-bind "$root/witness.ts" "/repo/$label")
fi
exec bwrap --unshare-all --new-session --die-with-parent --clearenv \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group --ro-bind /etc/alternatives /etc/alternatives \
  --proc /proc --dev /dev --dir /rt --ro-bind "$node" /rt/node \
  --bind "$tree" /repo --ro-bind /dev/null /repo/.git --ro-bind "$tree/node_modules" /repo/node_modules \
  --tmpfs /repo/node_modules/.vite --tmpfs /repo/node_modules/.vite-temp --tmpfs /repo/node_modules/.cache \
  "${extra[@]}" --bind "$casepath/data" /case --bind "$casepath/home" /home/test \
  --bind "$casepath/tmp" /tmp --setenv HOME /home/test --setenv PATH /rt:/usr/bin \
  --setenv TMPDIR /tmp --setenv CI 1 --setenv OPENCLAW_VITEST_RUNTIME node --setenv OPENCLAW_VITEST_WORKER_CACHE 1 \
  --setenv OPENCLAW_VITEST_FS_MODULE_CACHE_PATH /tmp/vite-modules --setenv C14_PHASE "$stage" \
  --setenv GOMAXPROCS 2 --setenv RAYON_NUM_THREADS 2 --setenv COREPACK_ENABLE_NETWORK 0 \
  --chdir /repo "${args[@]}"
```

</details>

<details><summary><code>witness.ts</code> · SHA-256 <code>12009c57a08bf4c506cf14e45cd2ee642f5db5596f7fc69b426d0a2cf12ecc04</code></summary>

```ts witness.ts
import fs from "node:fs";
import { createHash } from "node:crypto";
import { it, expect, vi } from "vitest";
import { completionConfig, admitModelTurn } from "../../agents/bash-tools.lifecycle.test-support.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { acceptCompactionSuccessor } from "../../agents/embedded-agent-runner/compaction-successor.js";
import { createResetRetentionFixture, childKey } from "../../agents/subagents/registry/subagent-reset.continuation-retention.test-support.js";
import { restoreSubagentRunsFromDisk } from "../../agents/subagents/registry/subagent-registry-persistence.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import { registerSubagentRun } from "../../agents/subagents/registry/subagent-registry.js";
import { registerAgentHarness, getRegisteredAgentHarness } from "../../agents/harness/registry.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { captureContinuationRecipientAuthorities } from "./recipient-authority-binding.js";
import { routeSubagentContinuationReturn } from "../../agents/subagent-announce.continuation-return.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { assignSessionOwner, replaceSessionEntry, loadSessionEntry } from "../../config/sessions/session-accessor.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { captureSessionRecipientAuthority } from "../../config/sessions/session-sharing-store.async.js";
import { createChatAbortContext } from "../../gateway/server-methods/chat.abort.test-helpers.js";
import { sessionMutationHandlers } from "../../gateway/server-methods/sessions-mutations.js";
import { recoverPendingProducedSessionDeliveries } from "../../gateway/server-restart-sentinel.js";
import { pruneDeliveryQueueTombstoneAges } from "../../infra/delivery-queue-sqlite-bound.js";
import { loadPendingSessionDeliveries, loadPendingSessionDelivery, markSessionDeliveryAttemptStarted } from "../../infra/session-delivery-queue-storage.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { markUserTurnInputDispatched } from "../../sessions/user-turn-transcript-input-run.js";
import { getReplyFromConfig } from "../reply/get-reply.js";
import { stagePostCompactionDelegate, consumeStagedPostCompactionDelegates, releaseStagedPostCompactionDelegateToQueue } from "./delegate-store-post-compaction.js";
import { hydrateContinuationCustody } from "./custody/custody-store.js";
import { resetContinuationWakesForTest } from "./continuation-wake.js";

vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
vi.mock("../../gateway/call.js", async (load) => {
  const actual = (await load()) as typeof import("../../gateway/call.js");
  return { ...actual, callGateway: (request: Parameters<typeof actual.callGateway>[0]) =>
    request.method === "agent.wait"
      ? Promise.resolve({ status: "ok", yielded: true, endedAt: Date.now() })
      : actual.callGateway(request) };
});
const cases = ["unchanged", "compact", "runtime", "midcarry"];
const phase = process.env.C14_PHASE!;
const parent = (s: string) => `agent:main:c14-${s}`;
const run = (s: string, branch: string) => `c14-${s}-${branch}`;
const branches = ["child", "sibling", "grandchild"];
const recipient = (s: string, branch: string) => branch === "grandchild" ? childKey(run(s, "child")) : parent(s);
const owner = { type: "human" as const, id: "c14-owner" };
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
const log = { info() {}, warn() {}, error() {} };
const read = (file: string) => JSON.parse(fs.readFileSync(`/case/${file}.json`, "utf8"));
const save = (file: string, data: unknown) => fs.writeFileSync(`/case/${file}.json`, JSON.stringify(data, null, 2));
const text = (s: string, b: string) => `C14_${s}_${b}_PAYLOAD`;
const rows: Array<{ s: string; b: string; id: string; key: string; bytes: string }> = [];
const calls: Array<{ key: string; session: string; entries: string[] }> = [];

it("counterfactual real routes", async () => {
  const dir = "/case/state";
  const timer = globalThis.setTimeout;
  let delayedWakes = 0;
  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms, ...args) => {
    if (ms === 250 && (String(fn).includes("runPendingWake") || /\/continuation-wake\.(?:ts|js):\d+/.test(new Error().stack ?? ""))) {
      delayedWakes++;
      return timer(fn, 600000, ...args);
    }
    return timer(fn, ms, ...args);
  });
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync("/case/workspace", { recursive: true });
  Object.assign(process.env, { OPENCLAW_STATE_DIR: dir, OPENCLAW_CONFIG_PATH: `${dir}/openclaw.json`, OPENCLAW_TEST_FAST: "0" });
  delete process.env.OPENCLAW_AGENT_DIR;
  const cfg = completionConfig("/case/workspace");
  const model = cfg.agents!.defaults!.model!.primary;
  const [provider, modelId] = model.split("/");
  const catalog = [{ provider, id: modelId, name: "Local fixture model" }];
  cfg.agents!.defaults!.continuation = { enabled: true };
  fs.writeFileSync(`${dir}/openclaw.json`, JSON.stringify(cfg));
  setRuntimeConfigSnapshot(cfg);
  await captureRuntimeConfigAsyncReader()();
  await Promise.all([import("../dispatch.js"), import("../reply/get-reply-from-config.runtime.js").then(m => m.prewarmConfigDrivenReplyRuntime())]);
  registerAgentHarness({ id: "c14-offline-origin", label: "Local origin", supports: () => ({supported: true}), runAttempt: async () => { throw new Error("unexpected external attempt"); } });
  expect(getRegisteredAgentHarness("c14-offline-origin")).toBeDefined();
  const db = openOpenClawStateDatabase().db;
  const q = captureOpenClawStateWorkerContext();
  await hydrateContinuationCustody();
  const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId: "main" });
  const entry = (key: string) => loadSessionEntry({ storePath, sessionKey: key, readConsistency: "latest" })!;
  const fixture = createResetRetentionFixture(() => dir);
  const scope = (key: string) => ({ agentId: "main", storePath, sessionKey: key });
  const facts = async (key: string) => {
    const e = entry(key);
    return { sid: e.sessionId, rev: e.lifecycleRevision, owner: e.owner?.actor.id, runtime: e.agentRuntimeOverride ?? null, effective: resolveEffectiveAgentRuntime({cfg,agentId:"main",provider,modelId,sessionEntry:e,mode:"execution"}), epoch: (await captureSessionRecipientAuthority(scope(key))).epoch };
  };
  async function remember(s: string, b: string, r: any) {
    expect(r.kind).toBe("systemEvent");
    expect(r.text).toContain(text(s, b));
    rows.push({ s, b, id: r.id, key: r.sessionKey, bytes: r.text });
  }
  const snapshot = () => Object.fromEntries(rows.map(r => {
    const row = db.prepare("SELECT status,session_key,entry_json FROM delivery_queue_entries WHERE id=?").get(r.id) as any;
    return [r.id, { status: row?.status ?? "absent", session: row?.session_key ?? null, kind: row ? JSON.parse(row.entry_json)?.recoveryState ?? JSON.parse(row.entry_json)?.kind ?? null : null, payload: !!row?.entry_json?.includes(text(r.s, r.b)) }];
  }));
  vi.mocked(runEmbeddedAgent).mockImplementation(async p => {
    await admitModelTurn(p);
    p.userTurnTranscriptRecorder?.markSentToProvider?.();
    markUserTurnInputDispatched(p.userTurnTranscriptRecorder);
    await p.userTurnTranscriptRecorder?.waitForRuntimePersistence();
    const body = p.prompt.replaceAll("\nSystem: ", "\n");
    const inbound = (p.currentInboundContext?.text ?? "").replaceAll("\nSystem: ", "\n");
    calls.push({ key: p.sessionKey!, session: p.sessionId, entries: rows.flatMap(r => {
      const count = Math.max(body.split(r.bytes).length - 1, inbound.split(r.bytes).length - 1);
      return Array(count).fill(r.id);
    }) });
    return { payloads: [], meta: { durationMs: 1, terminalReply: { disposition: "silent" } } };
  });
  async function receive(key: string) {
    await getReplyFromConfig({ Body: "Check pending results.", SessionKey: key, Provider: "telegram", Surface: "telegram", OriginatingChannel: "telegram", OriginatingTo: "1000", AccountId: "default", ChatType: "direct", From: "telegram:c14-owner", SenderId: owner.id, CommandAuthorized: true });
  }
  const recover = () => recoverPendingProducedSessionDeliveries({ deps: {} as never, queueContext: q, maxEnqueuedAt: Date.now() + 1000, log });
  if (phase === "writer") {
    const transitions = {};
    for (const s of cases) {
      const key = parent(s);
      await replaceSessionEntry(scope(key), { sessionId: `before-${s}`, lifecycleRevision: "first", updatedAt: Date.now(), permissionMode: "full", ...(s === "runtime" ? { agentRuntimeOverride: "c14-offline-origin" } : {}) });
      assignSessionOwner(scope(key), { owner, assignedBy: owner });
      const before = await facts(key);
      expect(before.owner).toBe(owner.id);
      for (const b of branches) {
        const id = run(s,b), requester = recipient(s,b);
        await fixture.writeSession(childKey(id), id);
        await registerSubagentRun({runId:id,childSessionKey:childKey(id),childAgentId:"main",sessionEntry:{sessionId:id}, requesterSessionKey:requester,requesterAgentId:"main",requesterDisplayKey:requester,task:id,cleanup:"keep",expectsCompletionMessage:true,silentAnnounce:true,wakeOnReturn:false,continuationRecipientAuthorityBinding:await captureContinuationRecipientAuthorities([requester])});
        await vi.waitFor(() => expect(subagentRuns.get(id)?.pauseReason).toBe("sessions_yield"), {timeout: 5000});
      }
      const election = await stagePostCompactionDelegate(key, { task: text(s, "notice"), createdAt: Date.now() });
      const [claimed] = await consumeStagedPostCompactionDelegates(key);
      expect(claimed.flowId).toBe(election.recordId);
      const handoff = await releaseStagedPostCompactionDelegateToQueue({ sessionKey: key, delegate: claimed, sourceSessionId: before.sid, sourceLifecycleRevision: before.rev, sequence: 0 });
      expect(handoff.released).toBe(true);
      const qe = (await loadPendingSessionDelivery(handoff.entryId, q))!;
      await markSessionDeliveryAttemptStarted(qe, q);
      await fixture.drain(qe);
      // Take the requested cut before the coalesced wake admits a turn.
      resetContinuationWakesForTest();
      const notice = (await loadPendingSessionDeliveries(q)).filter(x => x.idempotencyKey === `continuation-spawn-interrupted:queue-entry:${qe.id}`);
      expect(notice).toHaveLength(1);
      await remember(s, "notice", notice[0]);
      if (s === "compact" || s === "midcarry") {
        const accepted = await acceptCompactionSuccessor({ currentTarget: { ...scope(key), sessionId: before.sid }, expectedEntry: { sessionId: before.sid, lifecycleRevision: before.rev, activeWriterRunId: undefined }, config: cfg, assertActive() {}, result: { ok: true, compacted: true, result: { sessionId: `after-${s}`, tokensBefore: 120, tokensAfter: 42 } } });
        expect(accepted.entry.sessionId).toBe(`after-${s}`);
      }
      if (s === "runtime") {
        const respond = vi.fn();
        expect(before.effective).toBe("c14-offline-origin");
        await sessionMutationHandlers["sessions.patch"]!({ params: { key, agentRuntime: null }, client: {connect:{ scopes:["operator.admin"] }}, req: {type:"req",id:"runtime",method:"sessions.patch"}, respond, context: createChatAbortContext({ getRuntimeConfig, broadcastToConnIds(){}, loadGatewayModelCatalog:async()=>catalog, loadGatewayModelCatalogSnapshot:async()=>({config:cfg,entries:catalog,routeVariants:catalog,agentId:"main",agentDir:`${dir}/agents/main/agent`,workspaceDir:"/case/workspace",catalogComplete:true}), getSessionEventSubscriberConnIds: () => new Set() }), isWebchatConnect: () => false } as never);
        expect(respond.mock.calls[0]?.[0], JSON.stringify(respond.mock.calls[0]?.[2])).toBe(true);
      }
      const after = await facts(key);
      expect(after.owner).toBe(before.owner);
      expect(after.epoch).toBe(before.epoch);
      if (s === "runtime") expect(after.effective).toBe("openclaw");
      transitions[s] = { before, after };
    }
    expect(calls).toHaveLength(0);
    expect(delayedWakes).toBeGreaterThan(0);
    save("rows", rows); save("writer", { transitions, queue: snapshot(), calls, delayedWakes });
    return;
  }
  rows.push(...read("rows"));
  const transitions = read("writer").transitions;
  await restoreSubagentRunsFromDisk({ runs: subagentRuns });
  for (const s of cases) {
    expect(await facts(parent(s))).toEqual(transitions[s].after);
    for (const b of branches) {
      const child = subagentRuns.get(run(s,b));
      expect(child?.requesterSessionKey).toBe(recipient(s,b));
      expect(child?.continuationRecipientAuthorityBinding).toBeDefined();
      expect(child?.pauseReason).toBe("sessions_yield");
    }
  }
  if (phase === "replay") {
    for (const s of cases) for (const b of branches) {
      const id = run(s,b);
      const child = subagentRuns.get(id)!;
      expect((await routeSubagentContinuationReturn({cfg,continuationEnabled:true,isContinuationChainDelegate:true,maxChainLength:10,task:id,taskLabel:id,triggerMessage:text(s,b),announceId:`return:${id}`,childSessionKey:child.childSessionKey,childAgentId:"main",childRunId:id,targetRequesterSessionKey:child.requesterSessionKey,targetRequesterAgentId:"main",continuationRecipientAuthorityBinding:child.continuationRecipientAuthorityBinding,silentAnnounce:true,wakeOnReturn:false})).handled).toBe(true);
      resetContinuationWakesForTest();
      const matches = await fixture.returnRows(id);
      expect(matches).toHaveLength(1); await remember(s,b,matches[0]);
    }
    const before = snapshot();
    if (cases.includes("midcarry")) await receive(recipient("midcarry","grandchild"));
    expect(calls.flatMap(c=>c.entries)).toEqual([rows.find(r=>r.s==="midcarry"&&r.b==="grandchild")!.id]);
    await recover();
    resetContinuationWakesForTest();
    const beforeMaintenance = snapshot();
    pruneDeliveryQueueTombstoneAges(db, Date.now() + 31 * 86400000);
    expect(calls).toHaveLength(1);
    save("rows", rows); save("replay", { before, beforeMaintenance, afterMaintenance: snapshot(), calls, delayedWakes });
    return;
  }
  if (phase === "receive" || phase === "verify") {
    await recover();
    await recover();
    resetContinuationWakesForTest();
    for (const s of cases) for (const k of [parent(s),recipient(s,"grandchild")]) await receive(k);
    save(phase, { calls, queue: snapshot(), payloadDigests: Object.fromEntries(rows.map(r => [r.id,digest(r.bytes)])) });
  }
}, 180000);
```

</details>

<details><summary><code>hash-pair.py</code> · SHA-256 <code>6497ca2589ad09cc374e4d1ac589f39bc0d3624193b894a6da5384d3ef91c58e</code></summary>

```python hash-pair.py
import hashlib
import json
import pathlib
import sqlite3
import sys

root = pathlib.Path(sys.argv[1]).resolve()
result = {}
for name in ("openclaw.sqlite", "openclaw-agent.sqlite"):
    [source] = root.glob("state/**/" + name)
    target = root / ("writer-" + name)
    assert not target.exists()
    with sqlite3.connect(source.as_uri() + "?mode=ro", uri=True) as db, sqlite3.connect(target) as copy:
        db.backup(copy)
        version = copy.execute("PRAGMA user_version").fetchone()[0]
    result[name] = {"sha256": hashlib.sha256(target.read_bytes()).hexdigest(), "version": version}
(root / "fixture-hashes.json").write_text(json.dumps(result, indent=2))
```

</details>

<details><summary><code>outcomes.py</code> · SHA-256 <code>afb292e295f692ca5fafc6dd5eac0b05d141e5436e71dffa92816939dba32675</code></summary>

```python outcomes.py
import json
import pathlib
import sys

root = pathlib.Path(sys.argv[1])
failed = []
for build in ("f9", "082"):
    data = root / build / "data"
    def read(name):
        return json.loads((data / (name + ".json")).read_text())
    rows = read("rows")
    assert len(rows) == len({r["id"] for r in rows}) == 16
    transitions = read("writer")["transitions"]
    stages = {name: read(name) for name in ("writer", "replay", "receive", "verify")}
    for r in sorted(rows, key=lambda x: (x["s"], x["b"])):
        sid = (transitions[r["s"]]["after"]["sid"] if r["b"] != "grandchild"
               else "c14-" + r["s"] + "-child")
        n = {}
        for stage, doc in stages.items():
            calls = [c for c in doc["calls"] for i in c["entries"] if i == r["id"]]
            assert all(c["key"] == r["key"] and c["session"] == sid for c in calls), (r["id"], calls)
            n[stage] = len(calls)
        total = sum(n.values())
        before = stages["replay"]["beforeMaintenance"][r["id"]]
        after = stages["replay"]["afterMaintenance"][r["id"]]
        final = stages["verify"]["queue"][r["id"]]
        assert total <= 1, (r["id"], "duplicate", n)
        if total == 1 and not final["payload"] and final["status"] in ("completed", "absent"):
            outcome = "delivered once with payload"
        elif final["status"] == "failed":
            outcome = "failed WITH payload" if final["payload"] else "failed WITHOUT payload"
        elif final["status"] == "absent" and total == 0 and before["status"] == "failed" and not before["payload"]:
            outcome = "lost"
        else:
            outcome = "inspect; not a delivered positive"
        if outcome != "delivered once with payload":
            failed.append((build, r["s"], r["b"]))
        print(build, r["s"], r["b"], r["id"], n["writer"], n["replay"], n["receive"], n["verify"],
              before["status"], int(before["payload"]), after["status"], int(after["payload"]),
              final["status"], outcome, sep="\t")
if "--assert-delivered" in sys.argv and failed:
    raise SystemExit("Full-delivery positive failed for: " + ", ".join("/".join(x) for x in failed))
```

</details>
