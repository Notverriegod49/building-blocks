/** Only explicitly classified output defects may trigger another decision. */
export class InvalidDecision extends Error {
  constructor(message: string, readonly reason: "schema" | "reference" | "plan" | "batch" = "reference") {
    super(message);
  }
}

export class ForbiddenDecision extends Error {}
