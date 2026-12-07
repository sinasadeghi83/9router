export class AntigravityInlineDataError extends Error {}

export class ResponsesRequestValidationError extends Error {
  constructor(param, message) {
    super(param ? `${param}: ${message}` : message);
    this.param = param;
  }
}
