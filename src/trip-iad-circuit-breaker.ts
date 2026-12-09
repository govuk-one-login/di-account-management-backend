import { Logger } from "@aws-lambda-powertools/logger";
import type { Context } from "aws-lambda";
import * as v from "valibot";
import {
  isIadCircuitBreakerTripped,
  tripIadCircuitBreaker,
} from "./common/iad-circuit-breaker.js";

const logger = new Logger({ serviceName: "trip-iad-circuit-breaker" });

const MAX_REASON_LENGTH = 500;

/**
 * Event sent when a human manually invokes this function to stop inactive
 * account deletions. The invoker's identity is not part of the payload: it is
 * recorded by CloudTrail against the `lambda:InvokeFunction` call.
 */
const tripEventSchema = v.object({
  reason: v.pipe(
    v.string("reason must be a string"),
    v.trim(),
    v.minLength(1, "reason must not be empty"),
    v.maxLength(
      MAX_REASON_LENGTH,
      `reason must be at most ${MAX_REASON_LENGTH} characters`
    )
  ),
});

export type TripIadCircuitBreakerEvent = v.InferInput<typeof tripEventSchema>;

export interface TripIadCircuitBreakerResult {
  status: "TRIPPED" | "ALREADY_TRIPPED";
}

export const validateTripEvent = (
  event: unknown
): v.InferOutput<typeof tripEventSchema> => {
  const result = v.safeParse(tripEventSchema, event);
  if (!result.success) {
    const issues = result.issues.map((issue) => issue.message).join("; ");
    throw new Error(`Invalid event: ${issues}`);
  }
  return result.output;
};

export const handler = async (
  event: unknown,
  context: Context
): Promise<TripIadCircuitBreakerResult> => {
  logger.addContext(context);

  const { reason } = validateTripEvent(event);

  if (await isIadCircuitBreakerTripped()) {
    logger.info("IAD circuit breaker is already tripped, nothing to do");
    return { status: "ALREADY_TRIPPED" };
  }

  await tripIadCircuitBreaker({
    trigger: "manual",
    reason,
    requestId: context.awsRequestId,
  });

  logger.warn("IAD circuit breaker manually tripped", {
    isCritical: "1",
    reason,
  });

  return { status: "TRIPPED" };
};
