import { describe, expect, it } from "vitest";
import {
  authorizeOperatorScopesForMethod,
  resolveLeastPrivilegeOperatorScopesForMethod,
} from "./method-scopes.js";

describe("held message gateway method scopes", () => {
  it.each(["channels.held.close", "channels.held.resend", "channels.held.delete"])(
    "requires operator.admin for %s",
    (method) => {
      expect(resolveLeastPrivilegeOperatorScopesForMethod(method)).toEqual(["operator.admin"]);
      for (const scope of ["operator.read", "operator.write", "operator.sessions.write"]) {
        expect(authorizeOperatorScopesForMethod(method, [scope])).toEqual({
          allowed: false,
          missingScope: "operator.admin",
        });
      }
      expect(authorizeOperatorScopesForMethod(method, ["operator.admin"])).toEqual({
        allowed: true,
      });
    },
  );
});
