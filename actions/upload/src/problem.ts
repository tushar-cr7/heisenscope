export class ActionProblem extends Error {
  constructor(readonly code: string, readonly skipped = false) {
    super(code);
    this.name = "ActionProblem";
  }
}
