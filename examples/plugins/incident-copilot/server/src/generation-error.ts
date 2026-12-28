export class GenerationFailure extends Error {
  code: "timeout" | "rate_limited" | "provider_failed";
  constructor(code: "timeout" | "rate_limited" | "provider_failed") {
    super(code);
    this.code = code;
  }
}
