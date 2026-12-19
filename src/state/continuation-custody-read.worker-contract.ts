export type ContinuationCustodyStoreRead = {
  openAdoptionSessions: Array<readonly [agentId: string, sessionKey: string]>;
  adoptedTurnRunIds: string[];
  liveInventoryTurnRunIds: string[];
};

export type ContinuationCustodyRosterRead = {
  agents: Array<{ agentId: string; location: string }>;
};

export type ContinuationCustodyReadOperations = {
  "continuationCustody.readStore": {
    input: Record<string, never>;
    output: ContinuationCustodyStoreRead;
  };
  "continuationCustody.readRoster": {
    input: { stateRoot: string };
    output: ContinuationCustodyRosterRead;
  };
};
