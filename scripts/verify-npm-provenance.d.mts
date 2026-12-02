export interface ExpectedNpmProvenance {
  name: string;
  version: string;
  tarballSha512: string;
  repository: string;
  ref: string;
  workflowPath: string;
  sourceSha: string;
}

export function verifyNpmProvenance(report: unknown, expected: ExpectedNpmProvenance): void;
