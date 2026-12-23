/**
 * The local Gateway instance needed for an in-process dispatch could not be
 * resolved. Thrown before any dispatch effect, so nothing reached the target.
 */
export class InProcessGatewayDispatchUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InProcessGatewayDispatchUnavailableError";
  }
}

/** Tool-facing text: what failed, that nothing was delivered, and whether a retry is safe. */
export function describeUndeliveredInProcessDispatch(
  error: InProcessGatewayDispatchUnavailableError,
) {
  return `${error.message} Nothing was delivered to the target session. Sending again cannot duplicate the message, but it will fail the same way until the Gateway binding for this turn is fixed.`;
}
