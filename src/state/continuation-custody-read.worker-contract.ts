export type ContinuationCustodyStoreRead = {
  openAdoptionSessions: Array<readonly [agentId: string, sessionKey: string]>;
  adoptedTurnRunIds: string[];
  liveInventoryTurnRunIds: string[];
};

export type ContinuationCustodyRelationCount = { relation: string; count: number };

/** The gated proof's complete read (design §16.2): open work and every classified relation. */
export type ContinuationCustodyProofRead = {
  openWork: ContinuationCustodyRelationCount[];
  rows: ContinuationCustodyRelationCount[];
};

export type ContinuationCustodyRosterRead = {
  agents: Array<{ agentId: string; location: string }>;
};

export type ContinuationCustodyReadOperations = {
  "continuationCustody.readStore": {
    input: { proof?: boolean };
    output: ContinuationCustodyStoreRead & Partial<ContinuationCustodyProofRead>;
  };
  "continuationCustody.readRoster": {
    input: { stateRoot: string };
    output: ContinuationCustodyRosterRead;
  };
};
