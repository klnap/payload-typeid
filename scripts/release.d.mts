export function isTransientAuditFailure(text: string): boolean;
export function auditSignatures(
  execAudit: () => Promise<{ ok: boolean; output: string }>,
  options?: { attempts?: number; sleep?: (ms: number) => Promise<void> },
): Promise<string>;
export function verifyProvenance(
  report: unknown,
  expected: {
    name: string;
    version: string;
    sha512: string;
    sourceSha: string;
    repository: string;
    workflowPath: string;
    ref?: string;
  },
): void;
export function verifyPublished(
  input: {
    name: string;
    version: string;
    sha512: string;
    sourceSha: string;
    repository: string;
    workflowPath?: string;
  },
  deps?: {
    view: (spec: string, field: string) => Promise<unknown>;
    audit: (name: string, version: string) => Promise<unknown>;
  },
): Promise<void>;
export function finalizeRelease(
  input: { tag: string; sourceSha: string },
  gh: {
    get: (path: string) => Promise<unknown>;
    post: (path: string, fields: Record<string, string>) => Promise<unknown>;
    createRelease: (tag: string) => Promise<void>;
  },
): Promise<string>;
