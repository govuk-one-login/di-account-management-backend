import { vi, describe, test, expect, beforeEach } from "vitest";
import type { Context } from "aws-lambda";

vi.mock("../common/iad-circuit-breaker.js", () => ({
  isIadCircuitBreakerTripped: vi.fn(),
  tripIadCircuitBreaker: vi.fn(),
}));

import {
  isIadCircuitBreakerTripped,
  tripIadCircuitBreaker,
} from "../common/iad-circuit-breaker.js";
import { handler, validateTripEvent } from "../trip-iad-circuit-breaker.js";

const context = { awsRequestId: "request-123" } as Context;

describe("validateTripEvent", () => {
  test("returns the trimmed reason for a valid event", () => {
    expect(
      validateTripEvent({ reason: "  INC-1 suspicious deletions " })
    ).toEqual({ reason: "INC-1 suspicious deletions" });
  });

  test.each([
    ["undefined", undefined],
    ["null", null],
    ["empty object", {}],
    ["empty reason", { reason: "" }],
    ["whitespace reason", { reason: "   " }],
    ["non-string reason", { reason: 42 }],
    ["overlong reason", { reason: "a".repeat(501) }],
  ])("throws for %s", (_name, event) => {
    expect(() => validateTripEvent(event)).toThrow(/^Invalid event: /);
  });
});

describe("handler", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(tripIadCircuitBreaker).mockResolvedValue(undefined);
  });

  test("trips the breaker with manual metadata when not already tripped", async () => {
    vi.mocked(isIadCircuitBreakerTripped).mockResolvedValue(false);

    const result = await handler({ reason: "INC-1 out of hours" }, context);

    expect(result).toEqual({ status: "TRIPPED" });
    expect(tripIadCircuitBreaker).toHaveBeenCalledExactlyOnceWith({
      trigger: "manual",
      reason: "INC-1 out of hours",
      requestId: "request-123",
    });
  });

  test("does not write again when the breaker is already tripped", async () => {
    vi.mocked(isIadCircuitBreakerTripped).mockResolvedValue(true);

    const result = await handler({ reason: "INC-1" }, context);

    expect(result).toEqual({ status: "ALREADY_TRIPPED" });
    expect(tripIadCircuitBreaker).not.toHaveBeenCalled();
  });

  test("rejects an invalid event without touching the table", async () => {
    await expect(handler({}, context)).rejects.toThrow(/^Invalid event: /);

    expect(isIadCircuitBreakerTripped).not.toHaveBeenCalled();
    expect(tripIadCircuitBreaker).not.toHaveBeenCalled();
  });

  test("propagates failures reading the breaker state", async () => {
    vi.mocked(isIadCircuitBreakerTripped).mockRejectedValue(new Error("boom"));

    await expect(handler({ reason: "INC-1" }, context)).rejects.toThrow("boom");
    expect(tripIadCircuitBreaker).not.toHaveBeenCalled();
  });

  test("propagates failures writing the breaker so the invoker sees an error", async () => {
    vi.mocked(isIadCircuitBreakerTripped).mockResolvedValue(false);
    vi.mocked(tripIadCircuitBreaker).mockRejectedValue(
      new Error("write failed")
    );

    await expect(handler({ reason: "INC-1" }, context)).rejects.toThrow(
      "write failed"
    );
  });
});
