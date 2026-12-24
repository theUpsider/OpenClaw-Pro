export class InProcessGatewayDispatchUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InProcessGatewayDispatchUnavailableError";
  }
}

export function describeUndeliveredInProcessDispatch(
  error: InProcessGatewayDispatchUnavailableError,
) {
  return `${error.message} Nothing was delivered to the target session. Sending again cannot duplicate the message, but it will fail the same way until the Gateway binding for this turn is fixed.`;
}
