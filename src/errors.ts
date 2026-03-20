export class MissingDependencyError extends Error {
  constructor(tool: string) {
    super(`${tool} is required but was not found in PATH`);
    this.name = "MissingDependencyError";
  }
}

export class PipelineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PipelineError";
  }
}
