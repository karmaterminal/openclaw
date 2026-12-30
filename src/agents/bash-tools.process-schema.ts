import { Type } from "typebox";
import { defineToolOutputSchema } from "./schema/tool-output-schema.js";

const closed = { additionalProperties: false } as const;

const sessionProperties = {
  sessionId: Type.String(),
  name: Type.Optional(Type.String()),
};
const inputProperties = {
  stdinWritable: Type.Boolean(),
  waitingForInput: Type.Boolean(),
};
const cleanupProperties = {
  runId: Type.String(),
  ownerScopeId: Type.Optional(Type.String()),
  backend: Type.Optional(
    Type.Union([
      Type.Literal("linux-subreaper"),
      Type.Literal("process-group"),
      Type.Literal("windows-job"),
      Type.Literal("systemd-unit"),
      Type.Literal("launchd-job"),
    ]),
  ),
  finalizationFailed: Type.Optional(Type.Literal(true)),
};
const cleanupResult = {
  cleanup: Type.Optional(
    Type.Union([
      Type.Object(
        {
          ...cleanupProperties,
          status: Type.Union([Type.Literal("pending"), Type.Literal("unavailable")]),
        },
        closed,
      ),
      Type.Object(
        {
          ...cleanupProperties,
          status: Type.Literal("confirmed"),
          scope: Type.Union([Type.Literal("descendants"), Type.Literal("process-group")]),
        },
        closed,
      ),
      Type.Object(
        {
          ...cleanupProperties,
          status: Type.Literal("released"),
          survivors: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  pid: Type.Number(),
                  command: Type.Optional(Type.String()),
                  sessionId: Type.Optional(Type.String()),
                },
                closed,
              ),
            ),
          ),
        },
        closed,
      ),
      Type.Object(
        { ...cleanupProperties, status: Type.Literal("uncertain"), reason: Type.String() },
        closed,
      ),
    ]),
  ),
};
const exitProperties = {
  ...cleanupResult,
  exitCode: Type.Optional(Type.Number()),
  exitSignal: Type.Optional(Type.Union([Type.String(), Type.Number()])),
  exitReason: Type.Optional(Type.String()),
  timedOut: Type.Optional(Type.Boolean()),
  noOutputTimedOut: Type.Optional(Type.Boolean()),
  finalizationFailed: Type.Optional(Type.Literal(true)),
};
const terminalStatus = Type.Union([Type.Literal("completed"), Type.Literal("failed")]);
const sessionListProperties = {
  ...sessionProperties,
  startedAt: Type.Number(),
  runtimeMs: Type.Number(),
  cwd: Type.Optional(Type.String()),
  command: Type.String(),
  tail: Type.String(),
  truncated: Type.Boolean(),
};
const ProcessFailureSchema = Type.Object(
  { status: Type.Literal("failed"), error: Type.String() },
  closed,
);
const ProcessListOutputSchema = Type.Union([
  ProcessFailureSchema,
  Type.Object(
    {
      status: Type.Literal("completed"),
      sessions: Type.Array(
        Type.Union([
          Type.Object(
            {
              ...sessionListProperties,
              status: Type.Literal("running"),
              pid: Type.Optional(Type.Number()),
              followUp: Type.Optional(Type.String()),
              ...inputProperties,
              ...cleanupResult,
            },
            closed,
          ),
          Type.Object(
            {
              ...sessionListProperties,
              status: Type.Union([terminalStatus, Type.Literal("killed")]),
              endedAt: Type.Number(),
              ...exitProperties,
            },
            closed,
          ),
        ]),
      ),
    },
    closed,
  ),
]);
const pollProperties = { ...sessionProperties, output: Type.String(), aggregated: Type.String() };
const ProcessPollOutputSchema = Type.Union([
  ProcessFailureSchema,
  Type.Object(
    {
      status: Type.Literal("running"),
      ...pollProperties,
      ...inputProperties,
      retryInMs: Type.Optional(Type.Number()),
      ...cleanupResult,
    },
    closed,
  ),
  Type.Object({ status: terminalStatus, ...pollProperties, ...exitProperties }, closed),
]);
const logProperties = {
  ...sessionProperties,
  output: Type.String(),
  total: Type.Number(),
  totalLines: Type.Number(),
  totalChars: Type.Number(),
  truncated: Type.Boolean(),
};
const ProcessLogOutputSchema = Type.Union([
  ProcessFailureSchema,
  Type.Object(
    {
      ...logProperties,
      status: Type.Union([Type.Literal("running"), Type.Literal("completed")]),
      ...inputProperties,
      ...cleanupResult,
    },
    closed,
  ),
  Type.Object({ ...logProperties, status: terminalStatus, ...exitProperties }, closed),
]);
const ProcessInputOutputSchema = Type.Union([
  ProcessFailureSchema,
  Type.Object({ status: Type.Literal("running"), ...sessionProperties }, closed),
]);
const ProcessControlCompletedSchema = Type.Object(
  { status: Type.Literal("completed"), name: Type.Optional(Type.String()) },
  closed,
);
const ProcessKillOutputSchema = Type.Union([
  Type.Object({ status: Type.Literal("failed"), error: Type.String(), ...cleanupResult }, closed),
  Type.Object({ status: terminalStatus, ...sessionProperties, ...exitProperties }, closed),
  Type.Object(
    {
      status: Type.Literal("completed"),
      ...sessionProperties,
      cancellationRequested: Type.Literal(true),
      terminationConfirmed: Type.Literal(false),
      followUp: Type.Object({ action: Type.Literal("poll"), sessionId: Type.String() }, closed),
      ...cleanupResult,
    },
    closed,
  ),
]);
const ProcessControlOutputSchema = Type.Union([
  ProcessFailureSchema,
  ProcessControlCompletedSchema,
]);

export const ProcessToolOutputSchema = defineToolOutputSchema({
  inputProperty: "action",
  variants: {
    list: ProcessListOutputSchema,
    poll: ProcessPollOutputSchema,
    log: ProcessLogOutputSchema,
    write: ProcessInputOutputSchema,
    "send-keys": ProcessInputOutputSchema,
    submit: ProcessInputOutputSchema,
    paste: ProcessInputOutputSchema,
    kill: ProcessKillOutputSchema,
    clear: ProcessControlOutputSchema,
  },
});
