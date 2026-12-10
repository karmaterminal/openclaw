import { expectDefined, stableStringify } from "@openclaw/normalization-core";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveAgentConfig } from "../../../agents/agent-scope-config.js";
import type { RuntimeContextFragment } from "../../../agents/internal-runtime-context.js";
import {
  captureRequesterOrigin,
  resolveRequesterPrincipalKey,
} from "../../../agents/requester-origin.js";
import { resolveRequesterConversationToolPolicy } from "../../../agents/requester-tool-policy.js";
import { readSandboxRuntimeStatusesForDelivery } from "../../../agents/sandbox/runtime-status.js";
import { resolveSenderToolPolicy } from "../../../agents/sender-tool-policy.js";
import { withPreparedSessionCapabilityRead } from "../../../agents/subagents/spawn/subagent-session-store.js";
import { readToolAllowlistIntersection } from "../../../agents/tool-policy.js";
import { normalizeChatType } from "../../../channels/chat-type.js";
import { combineChannelAdmissionEvidence } from "../../../channels/message-access/admission-evidence.js";
import { combineGatewayLocalUserIngress } from "../../../gateway/local-user-ingress.js";
import { channelRouteDedupeKey } from "../../../plugin-sdk/channel-route.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { normalizeMessageChannel } from "../../../utils/message-channel.js";
import { unbindCommandOwnerAuthority } from "../../command-owner-authority.js";
import { isSenderInOwnerAllowFromList } from "../../command-owner-facts.js";
import { replyCallbackCustody } from "../reply-callback-custody.js";
import {
  resolveReplyOperatorAuthorityKey,
  resolveReplyPersonalToolTargets,
  resolveReplyToolAuthorityContext,
} from "../reply-tool-authority.js";
import { isRoomAggregatePluginSurfaceAudited } from "./room-aggregate-plugin-gate.js";
import {
  FollowupRunDeferredError,
  isFollowupRunAborted,
  type FollowupRun,
  type InternalFollowupRun,
  type QueuedFollowupReplyBatch,
} from "./types.js";

export function hasPreparedCurrentTurnImages(run: InternalFollowupRun): boolean {
  return run.currentTurnImagesPrepared === true;
}

const queuedAdmissionOwnerState = resolveGlobalSingleton(
  Symbol.for("openclaw.queuedAdmissionOwnerState"),
  () => ({
    keys: new WeakMap<NonNullable<FollowupRun["turnAdoptionLifecycle"]>, string>(),
    nextId: 1,
  }),
);

function hasExclusiveTurnAdmission(
  lifecycle: FollowupRun["turnAdoptionLifecycle"],
): lifecycle is NonNullable<FollowupRun["turnAdoptionLifecycle"]> & {
  admission: "exclusive";
} {
  return lifecycle?.admission === "exclusive";
}

// Frond (karmaterminal, #1415): takes the run so room events can share collect identity.
function resolveTurnAdoptionLifecycleDeliveryKey(run: FollowupRun): string {
  const lifecycle = run.turnAdoptionLifecycle;
  if (!lifecycle) {
    return "";
  }
  const explicitOwnerKey = lifecycle.ownerKey ?? "";
  // Closed admission marker — never infer exclusive from onAbandoned presence.
  // Cancel-only owners share collect identity via ownerKey alone.
  // Frond (karmaterminal, #1415): so do exclusive room-event lifecycles. The collected
  // claim still adopts and settles each source lifecycle once. Accepted edge case: a
  // member losing ingress custody after a sibling committed refuses the turn without
  // replaying the committed siblings, which in a cross-sender aggregate belong to other
  // senders; ingress retries the lost member.
  if (!hasExclusiveTurnAdmission(lifecycle) || run.currentInboundEventKind === "room_event") {
    return explicitOwnerKey;
  }
  let admissionOwnerKey = queuedAdmissionOwnerState.keys.get(lifecycle);
  if (!admissionOwnerKey) {
    admissionOwnerKey = `admission:${queuedAdmissionOwnerState.nextId++}`;
    queuedAdmissionOwnerState.keys.set(lifecycle, admissionOwnerKey);
  }
  return JSON.stringify([explicitOwnerKey, admissionOwnerKey]);
}

// Keep this key aligned with the fields that affect per-message authorization or
// exec-context propagation in collect-mode batching. Display-only sender fields
// stay out of the key so profile/name drift does not force conservative splits.
// Fields like authProfileId, elevatedLevel, ownerNumbers, and config are
// intentionally excluded because they are session-level or not consulted in
// per-message authorization checks.
export function resolveFollowupAuthorizationKey(run: FollowupRun): string {
  const execution = run.run;
  return JSON.stringify([
    resolveRequesterPrincipalKey({
      ...execution,
      messageChannel: run.originatingChannel,
      operatorAuthority: run.operatorAuthority,
    }),
    resolveReplyOperatorAuthorityKey(run.operatorAuthority),
    stableStringify(run.operatorAuthority?.participationCeiling ?? null),
    execution.senderId ?? "",
    execution.mcpRequesterProfileId ?? "",
    JSON.stringify(execution.channelContext ?? null),
    stableStringify(execution.conversationToolPolicy ?? null),
    execution.senderE164 ?? "",
    execution.senderIsOwner === true,
    Boolean(run.createChannelCronAuthority),
    Boolean(run.createPersonalCronEditor),
    execution.execOverrides?.host ?? "",
    execution.execOverrides?.security ?? "",
    execution.execOverrides?.ask ?? "",
    execution.execOverrides?.node ?? "",
    execution.execOverrides?.nodeCwd ?? "",
    execution.bashElevated?.enabled === true,
    execution.bashElevated?.allowed === true,
    execution.bashElevated?.defaultLevel ?? "",
    execution.approvalReviewerDeviceId ?? "",
  ]);
}

// Frond (karmaterminal, #1415): what a cross-sender room aggregate runs as. It keeps the room's
// route, session and conversation facts and drops every sender fact (principal, names, roles,
// linked human, channel sender context), with sender-scoped authority at the senderless baseline.
// Exec overrides stay: they are in the batch key, so every member carries the same ones.
export function resolveRoomAggregateExecution(execution: FollowupRun["run"]): FollowupRun["run"] {
  const origin = execution.requesterOrigin;
  const baseline: FollowupRun["run"] = {
    ...execution,
    requesterOrigin:
      origin &&
      captureRequesterOrigin({
        sessionKey: origin.sessionKey,
        messageProvider: origin.messageProvider,
        agentAccountId: origin.accountId,
        chatType: origin.chatType,
        conversationId: origin.conversationId,
        messageThreadId: origin.messageThreadId,
        groupId: origin.groupId,
        groupChannel: origin.groupChannel,
        groupSpace: origin.groupSpace,
      }),
    channelContext: execution.channelContext?.chat
      ? { chat: execution.channelContext.chat }
      : undefined,
    senderId: undefined,
    senderName: undefined,
    senderUsername: undefined,
    senderE164: undefined,
    senderIsBot: undefined,
    senderAccountVerified: undefined,
    memberRoleIds: undefined,
    gitContributorProfileId: undefined,
    senderIsOwner: false,
    traceAuthorized: false,
    ownerNumbers: [],
    operatorProfileId: undefined,
    conversationToolPolicy: undefined,
    runtimePluginToolGrant: undefined,
    bashElevated: execution.bashElevated && { ...execution.bashElevated, allowed: false },
    approvalReviewerDeviceId: undefined,
    gatewayUiCommandTarget: undefined,
  };
  // Object spread keeps an owner's command-owner check; the room has none.
  unbindCommandOwnerAuthority(baseline);
  return baseline;
}

// Frond (karmaterminal, #1415): toolsBySender resolves group and sender tool policy from the
// sender at run time. An unreadable policy keeps the member out of the aggregate.
function resolveSenderScopedToolPolicyKey(execution: FollowupRun["run"]): string | undefined {
  const requester = execution.requesterOrigin ?? execution;
  try {
    return stableStringify([
      resolveRequesterConversationToolPolicy({ ...execution, accountId: execution.agentAccountId }),
      resolveSenderToolPolicy({
        ...requester,
        config: execution.config,
        agentId: execution.agentId,
      }),
    ]);
  } catch {
    return undefined;
  }
}

// Frond (karmaterminal, #1415): with messages.groupChat.ambientOwnerAggregate on, an owner folds
// only as a bot account listed in ambientOwnerAggregatePeers, matched on its channel-verified
// sender id in the commands.ownerAllowFrom grammar. Each setting resolves like unmentionedInbound:
// a per-agent groupChat value wins when present. A human, or a sender the channel did not report
// as a bot, keeps its own turn even when listed, so the principal's request never folds.
function isAmbientOwnerPeer(execution: FollowupRun["run"]): boolean {
  const agentGroupChat = resolveAgentConfig(execution.config, execution.agentId)?.groupChat;
  const groupChat = execution.config.messages?.groupChat;
  const resolve = <K extends "ambientOwnerAggregate" | "ambientOwnerAggregatePeers">(key: K) =>
    agentGroupChat && Object.hasOwn(agentGroupChat, key) ? agentGroupChat[key] : groupChat?.[key];
  return (
    execution.senderIsBot === true &&
    resolve("ambientOwnerAggregate") === true &&
    isSenderInOwnerAllowFromList(
      execution.config,
      {
        channel: execution.messageProvider,
        accountId: execution.agentAccountId,
        senderId: execution.senderId,
        senderE164: execution.senderE164,
      },
      resolve("ambientOwnerAggregatePeers") ?? [],
    )
  );
}

// Frond (karmaterminal, #1415): a room event joins a cross-sender aggregate only when its own
// authority already equals the senderless baseline, so the aggregate never grants a member
// authority it lacks or lifts a member's restriction. It does lose sender-derived context
// (roles, requester-scoped connections); returns that baseline source. A spawned session stays
// out: there a senderless requester resolves its tool policy through the persisted child
// envelope instead of the current request. With the ambient owner mode on, unaddressed prose from
// a listed owner bot joins too and loses its owner facts the same way: the owner bit, the owner
// memory audience, and the trace grant the owner bit derives. Every other grant still keeps it out.
function resolveRoomAggregateSource(source: FollowupRun): FollowupRun | undefined {
  const execution = source.run;
  const ownerFacts =
    execution.senderIsOwner === true || source.memoryAudienceSenderIsOwner === true;
  const ambientOwner =
    ownerFacts && source.ambientRoomProse === true && isAmbientOwnerPeer(execution);
  if (
    source.currentInboundEventKind !== "room_event" ||
    source.operatorAuthority ||
    source.createChannelCronAuthority ||
    (ownerFacts && !ambientOwner) ||
    source.explicitSkillSelections?.length ||
    (execution.traceAuthorized === true && !(ambientOwner && execution.senderIsOwner === true)) ||
    execution.operatorProfileId ||
    execution.requesterOrigin?.operatorProfileId ||
    execution.conversationToolPolicy ||
    execution.runtimePluginToolGrant ||
    execution.approvalReviewerDeviceId ||
    execution.gatewayUiCommandTarget ||
    execution.spawnedBy ||
    execution.bashElevated?.allowed === true ||
    !isRoomAggregatePluginSurfaceAudited(execution)
  ) {
    return undefined;
  }
  const baseline = { ...source, run: resolveRoomAggregateExecution(execution) };
  const policy = resolveSenderScopedToolPolicyKey(execution);
  return policy !== undefined && policy === resolveSenderScopedToolPolicyKey(baseline.run)
    ? baseline
    : undefined;
}

function resolveRoomAggregateBatchKey(run: FollowupRun): string | undefined {
  const baseline = resolveRoomAggregateSource(run);
  return (
    baseline && JSON.stringify(["room-aggregate", resolveFollowupDeliveryStorageKey(baseline)])
  );
}

// Frond (karmaterminal, #1415): the batch identity. A room event with baseline authority keys by
// the room baseline so senders share one collect; everything else keeps its storage key.
export function resolveFollowupBatchKey(run: FollowupRun): string {
  return resolveRoomAggregateBatchKey(run) ?? resolveFollowupDeliveryStorageKey(run);
}

// Frond (karmaterminal, #1415): whether a claim may run as the senderless room baseline: every
// member is aggregate-eligible under one room-aggregate key.
export function isRoomAggregateBatch(sources: readonly FollowupRun[]): boolean {
  const keys = new Set(sources.map(resolveRoomAggregateBatchKey));
  return keys.size === 1 && !keys.has(undefined);
}

export function resolveFollowupReplyDeliveryKey(run: InternalFollowupRun): string {
  return JSON.stringify([
    channelRouteDedupeKey({
      channel: run.originatingChannel,
      to: run.originatingTo,
      accountId: run.originatingAccountId,
      threadId: run.originatingThreadId,
    }),
    run.originatingDeliveryTo ?? "",
    resolveFollowupReplyAnchor(run) ?? "",
    run.originatingReplyToMode ?? "",
    normalizeChatType(run.originatingChatType) ?? "",
  ]);
}

/** Storage grouping is policy-independent; drain prepares current screen/theme authority. */
export function resolveFollowupDeliveryStorageKey(run: FollowupRun): string {
  const execution = run.run;
  const provenance = execution.inputProvenance;
  return JSON.stringify([
    resolveFollowupReplyDeliveryKey(run),
    hasPreparedCurrentTurnImages(run),
    // Approved sources skip the write hook; never carry unstaged input past it.
    Boolean(run.userTurnTranscriptRecorder?.getPendingInputMessage?.()),
    run.originatingChatId ?? "",
    resolveFollowupAuthorizationKey(run),
    // Frond (karmaterminal, #1415): the session permission mode an attempt narrowed this run's
    // shared exec overrides to. Kept out of the authorization key, which also hands a stalled
    // turn to its sender's queued request.
    execution.execOverrides?.mode ?? "",
    run.turnAdoptionLifecycle?.ownerKey ?? "",
    normalizeOptionalString(execution.runtimePolicySessionKey ?? execution.sessionKey) ?? "",
    execution.provider,
    execution.model,
    execution.messageProvider ?? "",
    JSON.stringify([...new Set(execution.clientCaps ?? [])].toSorted()),
    stableStringify(execution.toolBindings ?? null),
    execution.chatType ?? "",
    execution.agentAccountId ?? "",
    execution.conversationRoutePeerId ?? "",
    execution.groupId ?? "",
    execution.groupChannel ?? "",
    execution.groupSpace ?? "",
    JSON.stringify([...new Set(execution.memberRoleIds ?? [])].toSorted()),
    execution.spawnedBy ?? "",
    execution.traceAuthorized === true,
    execution.traceLevelOverride ?? "",
    execution.thinkLevel ?? "",
    execution.thinkLevelOverride ?? "",
    execution.fastMode ?? "",
    execution.fastModeOverride === true,
    execution.fastModeAutoOnSecondsOverride === true,
    execution.fastModeAutoOnSeconds ?? "",
    execution.verboseLevel ?? "",
    execution.verboseLevelOverride ?? "",
    execution.reasoningLevel ?? "",
    execution.elevatedLevel ?? "",
    provenance?.kind ?? "",
    provenance?.originSessionId ?? "",
    provenance?.sourceSessionKey ?? "",
    provenance?.sourceChannel ?? "",
    provenance?.sourceTool ?? "",
    stableStringify(execution.trustedInternalHandoff ?? null),
    stableStringify(execution.scheduledToolPolicy ?? null),
    stableStringify(execution.runtimePluginToolGrant ?? null),
    stableStringify(run.toolsAllow ?? null),
    stableStringify(
      run.toolsAllow ? (readToolAllowlistIntersection(run.toolsAllow) ?? null) : null,
    ),
    run.disableTools === true,
    execution.extraSystemPrompt ?? "",
    execution.extraSystemPromptStatic ?? "",
    execution.sourceReplyDeliveryMode ?? "",
    execution.taskSuggestionDeliveryMode ?? "",
    execution.silentReplyPromptMode ?? "",
    execution.enforceFinalTag === true,
    execution.skipProviderRuntimeHints === true,
    execution.silentExpected === true,
    run.currentInboundEventKind ?? "",
    execution.terminalReplyExpectation ?? "",
    execution.suppressNextUserMessagePersistence === true,
    execution.suppressTranscriptOnlyAssistantPersistence === true,
    execution.blockReplyBreak,
    // Frond (karmaterminal, #1415): room-event-aware admission identity.
    resolveTurnAdoptionLifecycleDeliveryKey(run),
  ]);
}

export async function prepareNextDeliveryGroup(
  readItems: () => FollowupRun[],
  assertDrainCurrent: () => void,
): Promise<{ items: FollowupRun[]; assertCurrent: () => void }> {
  const items = readItems().slice();
  const assertCurrent = () => {
    assertDrainCurrent();
    for (const item of items) {
      if (isFollowupRunAborted(item)) {
        throw new FollowupRunDeferredError("Queued delivery source changed during preparation");
      }
    }
  };
  assertCurrent();
  if (items.length <= 1) {
    return { items, assertCurrent };
  }
  const first = items[0]!.run;
  const hasPersonalTools = (item: FollowupRun) =>
    Boolean(item.run.gatewayUiCommandTarget && !item.disableTools);
  // Identical captured sandbox inputs need no store read unless personal tools need a target.
  const needsSandboxRead = items.some((item) => {
    const { run } = item;
    return (
      hasPersonalTools(item) ||
      run.agentId !== first.agentId ||
      run.sessionKey !== first.sessionKey ||
      run.runtimePolicySessionKey !== first.runtimePolicySessionKey ||
      run.config.session !== first.config.session ||
      run.config.agents !== first.config.agents ||
      run.config.tools?.sandbox !== first.config.tools?.sandbox
    );
  });
  const statuses = needsSandboxRead
    ? await readSandboxRuntimeStatusesForDelivery(
        items.map(({ run }) => ({
          cfg: run.config,
          agentId: run.agentId,
          sessionKey: run.sessionKey,
          classificationSessionKey: run.runtimePolicySessionKey ?? run.sessionKey,
        })),
        { ...process.env },
        assertCurrent,
      )
    : undefined;
  return await withPreparedSessionCapabilityRead(() => {
    const group: FollowupRun[] = [];
    let firstKey: string | undefined;
    for (const [index, item] of items.entries()) {
      const status = statuses && expectDefined(statuses[index], "prepared sandbox status");
      const profile =
        status && hasPersonalTools(item)
          ? resolveReplyToolAuthorityContext(item, undefined, status).capabilityProfile
          : undefined;
      // Frond (karmaterminal, #1415): the same batch identity the mailbox selected by.
      const storageKey = resolveFollowupBatchKey(item);
      const personalTargets = profile ? resolveReplyPersonalToolTargets(item, profile) : undefined;
      const key = JSON.stringify([
        storageKey,
        status?.deliveryPolicyKey,
        personalTargets ? stableStringify(personalTargets.screenTarget ?? null) : undefined,
        personalTargets?.themeProfileId ?? "",
      ]);
      if (firstKey !== undefined && key !== firstKey) {
        break;
      }
      firstKey = key;
      group.push(item);
    }
    assertCurrent();
    return { items: group, assertCurrent };
  });
}

export function resolveFollowupSourceMessageId(run: FollowupRun): string | undefined {
  const origin = normalizeMessageChannel(run.originatingChannel);
  const kind = run.run.inputProvenance?.kind;
  return origin &&
    origin === normalizeMessageChannel(run.run.messageProvider) &&
    (kind === undefined || kind === "external_user")
    ? run.messageId
    : undefined;
}

export function resolveFollowupReplyAnchor(run: FollowupRun): string | undefined {
  if (run.originatingReplyToMode === "off") {
    return undefined;
  }
  const replyToId = normalizeOptionalString(run.originatingReplyToId);
  if (replyToId) {
    return replyToId;
  }
  if (run.originatingReplyThreading?.implicitCurrentMessage === "allow") {
    return resolveFollowupSourceMessageId(run);
  }
  if (normalizeMessageChannel(run.originatingChannel) !== "slack") {
    return undefined;
  }
  const threadId = run.originatingThreadId;
  const hasRoutedThread =
    typeof threadId === "number"
      ? Number.isFinite(threadId)
      : normalizeOptionalString(threadId) !== undefined;
  // Slack standalone turns have no parent reply id, but enabled reply policies
  // still need the message id so collect groups cannot cross independent roots.
  // A routed thread already owns that boundary and remains collectable across turns.
  return hasRoutedThread ? undefined : normalizeOptionalString(run.messageId);
}

function collectCurrentInboundContext(items: FollowupRun[]): FollowupRun["currentInboundContext"] {
  const contexts = items.flatMap((item, index) =>
    item.currentInboundContext ? [{ context: item.currentInboundContext, index }] : [],
  );
  if (items.length <= 1) {
    return contexts[0]?.context;
  }
  const renderField = (field: "text" | "resumableText", assessed = false) => {
    const blocks = contexts.flatMap(({ context, index }) => {
      const value = assessed
        ? (context.participationAssessed?.text ?? context.text)
        : context[field];
      return value ? [`Queued #${index + 1} context:\n${value}`] : [];
    });
    return blocks.length > 0 ? blocks.join("\n\n") : undefined;
  };
  const text = renderField("text");
  if (!text) {
    return undefined;
  }
  const resumableText = renderField("resumableText");
  const injectedGoalContexts = [
    ...new Set(contexts.flatMap(({ context }) => context.injectedGoalContexts ?? [])),
  ];
  return {
    text,
    ...(resumableText ? { resumableText } : {}),
    ...(contexts.some(({ context }) => context.participationAssessed)
      ? {
          participationAssessed: {
            text: renderField("text", true)!,
            fragments: contexts.flatMap(({ context, index }) => [
              { kind: "runtime-instruction" as const, text: `Queued #${index + 1} context:` },
              ...(context.participationAssessed?.fragments ??
                context.fragments ?? [{ kind: "conversation-data" as const, text: context.text }]),
            ]),
          },
        }
      : {}),
    fragments: contexts.flatMap(({ context, index }) => {
      const fragments: RuntimeContextFragment[] = [
        { kind: "runtime-instruction", text: `Queued #${index + 1} context:` },
      ];
      return fragments.concat(
        context.fragments ?? [{ kind: "conversation-data", text: context.text }],
      );
    }),
    promptJoiner: "\n\n",
    ...(injectedGoalContexts.length > 0 ? { injectedGoalContexts } : {}),
  };
}

function collectReplyDisposition(
  items: FollowupRun[],
): FollowupRun["queuedFollowupReplyDisposition"] {
  const primary = items.at(-1)?.queuedFollowupReplyDisposition;
  const terminalRecipients = items.slice(0, -1).flatMap((item) => {
    const disposition = item.queuedFollowupReplyDisposition;
    return disposition?.kind === "deliver" ? [disposition.deliver] : [];
  });
  if (terminalRecipients.length === 0) {
    return primary;
  }
  const deliver = primary?.kind === "deliver" ? primary.deliver : undefined;
  return {
    kind: "deliver",
    deliver: Object.assign(
      async (batch: QueuedFollowupReplyBatch) => {
        if (batch.completion.kind === "progress") {
          await deliver?.(batch);
          return;
        }
        // The content owner publishes once; every consumed source receives the outcome.
        const results = await Promise.allSettled([
          ...terminalRecipients.map(async (recipient) => recipient({ ...batch, payloads: [] })),
          Promise.resolve().then(() => deliver?.(batch)),
        ]);
        const failure = results.find((result) => result.status === "rejected");
        if (failure) {
          throw failure.reason;
        }
      },
      {
        ownsCompletion: deliver?.ownsCompletion,
        createSourceRetry: deliver?.createSourceRetry,
      },
    ),
  };
}

export function collectRuntimeMetadata(items: InternalFollowupRun[], abortSignal?: AbortSignal) {
  const currentTurnSource = items.find(
    (item) =>
      item.currentInboundEventKind === "room_event" ||
      item.currentInboundAudio === true ||
      Boolean(item.currentInboundContext),
  );
  // Delivery-key equality proves every source has the same turn authority.
  // Preserve the exact carrier (including hidden intersections); never derive it from identity evidence.
  const authoritySource = items.at(-1);
  const terminalObservers = items.flatMap((item) =>
    item.runObservers?.onAgentRunTerminalOutcome
      ? [item.runObservers.onAgentRunTerminalOutcome]
      : [],
  );
  const groupParticipation =
    items.length > 0 && items.every((item) => item.groupParticipation)
      ? items.at(-1)?.groupParticipation
      : undefined;
  const deliveryCorrelations = items.flatMap((item) => item.deliveryCorrelations ?? []);
  const callbackCustodies = items.flatMap((item) => {
    const custody = item[replyCallbackCustody];
    return custody ? [custody] : [];
  });
  const explicitSkillSelections = [
    ...new Map(
      items
        .flatMap((item) => item.explicitSkillSelections ?? [])
        .map((selection) => [selection.path, selection] as const),
    ).values(),
  ];
  return {
    groupParticipation,
    sourceTurnId: authoritySource?.sourceTurnId,
    createChannelCronAuthority: authoritySource?.createChannelCronAuthority,
    createPersonalCronEditor: authoritySource?.createPersonalCronEditor,
    readAdmissionConfig: authoritySource?.readAdmissionConfig,
    operatorAuthority: authoritySource?.operatorAuthority,
    personalBootstrapEligible:
      items.length > 0 && items.every((item) => item.personalBootstrapEligible === true)
        ? true
        : undefined,
    currentInboundEventKind: currentTurnSource?.currentInboundEventKind,
    currentInboundAudio: currentTurnSource?.currentInboundAudio,
    currentInboundContext: collectCurrentInboundContext(items),
    explicitSkillSelections:
      explicitSkillSelections.length > 0 ? explicitSkillSelections : undefined,
    channelAdmissionEvidence: combineChannelAdmissionEvidence(
      items.map((item) => item.channelAdmissionEvidence),
    ),
    gatewayLocalUserIngress: combineGatewayLocalUserIngress(
      items.map((item) => item.gatewayLocalUserIngress),
    ),
    toolsAllow: authoritySource?.toolsAllow,
    disableTools: authoritySource?.disableTools,
    abortSignal,
    queueAbortSignal: items.find((item) => item.queueAbortSignal)?.queueAbortSignal,
    deliveryCorrelations: deliveryCorrelations.length > 0 ? deliveryCorrelations : undefined,
    [replyCallbackCustody]:
      callbackCustodies.length > 0
        ? {
            retain: () => {
              using holds = new DisposableStack();
              for (const custody of callbackCustodies) {
                holds.defer(custody.retain());
              }
              const retained = holds.move();
              return () => retained.dispose();
            },
          }
        : undefined,
    turnAdoptionLifecycle: items.length === 1 ? items[0]?.turnAdoptionLifecycle : undefined,
    replyOperationRunStates: items.flatMap((item) => item.replyOperationRunStates ?? []),
    queuedFollowupReplyDisposition: collectReplyDisposition(items),
    runObservers:
      terminalObservers.length === 0
        ? authoritySource?.runObservers
        : {
            ...authoritySource?.runObservers,
            onAgentRunTerminalOutcome: (
              outcome: Parameters<(typeof terminalObservers)[number]>[0],
            ) => {
              const failures: unknown[] = [];
              for (const observer of terminalObservers) {
                try {
                  observer(outcome);
                } catch (error) {
                  failures.push(error);
                }
              }
              if (failures.length > 0) {
                throw failures[0];
              }
            },
          },
  };
}

export function getFollowupOriginRouting(source: InternalFollowupRun) {
  return {
    originatingChannel: source.originatingChannel,
    originatingTo: source.originatingTo,
    originatingDeliveryTo: source.originatingDeliveryTo,
    originatingAccountId: source.originatingAccountId,
    originatingThreadId: source.originatingThreadId,
    originatingChatId: source.originatingChatId,
    originatingReplyToId: source.originatingReplyToId,
    originatingReplyToMode: source.originatingReplyToMode,
    originatingReplyThreading: source.originatingReplyThreading,
    originatingChatType: source.originatingChatType,
  };
}
