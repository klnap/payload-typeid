import { expect, test } from "bun:test";
import { verifyNpmProvenance } from "../scripts/verify-npm-provenance.mjs";

const expected = {
  name: "@klnap/payload-typeid",
  version: "0.3.12",
  tarballSha512: "a".repeat(128),
  repository: "https://github.com/klnap/payload-typeid",
  ref: "refs/heads/main",
  workflowPath: ".github/workflows/release.yml",
  sourceSha: "b".repeat(40),
};

const statement = (overrides = {}) => ({
  subject: [
    {
      name: "pkg:npm/%40klnap/payload-typeid@0.3.12",
      digest: { sha512: expected.tarballSha512 },
    },
  ],
  predicate: {
    buildDefinition: {
      externalParameters: {
        workflow: {
          repository: expected.repository,
          ref: expected.ref,
          path: expected.workflowPath,
        },
      },
      resolvedDependencies: [
        {
          uri: `git+${expected.repository}@${expected.ref}`,
          digest: { gitCommit: expected.sourceSha },
        },
      ],
    },
  },
  ...overrides,
});

const report = (body: unknown = statement()) => ({
  invalid: [],
  missing: [],
  verified: [
    {
      name: expected.name,
      version: expected.version,
      attestationBundles: [
        {
          predicateType: "https://slsa.dev/provenance/v1",
          bundle: {
            dsseEnvelope: {
              payload: Buffer.from(JSON.stringify(body)).toString("base64"),
            },
          },
        },
      ],
    },
  ],
});

test("accepts npm-verified provenance only for the exact release artifact and source", () => {
  expect(() => verifyNpmProvenance(report(), expected)).not.toThrow();
});

test("rejects provenance for a different source repository, ref, workflow, commit, or artifact", () => {
  const mutations: Record<string, unknown>[] = [
    {
      predicate: {
        buildDefinition: {
          externalParameters: {
            workflow: {
              repository: "https://github.com/other/package",
              ref: expected.ref,
              path: expected.workflowPath,
            },
          },
          resolvedDependencies: [
            {
              uri: `git+${expected.repository}@${expected.ref}`,
              digest: { gitCommit: expected.sourceSha },
            },
          ],
        },
      },
    },
    {
      predicate: {
        buildDefinition: {
          externalParameters: {
            workflow: {
              repository: expected.repository,
              ref: "refs/heads/other",
              path: expected.workflowPath,
            },
          },
          resolvedDependencies: [
            {
              uri: `git+${expected.repository}@${expected.ref}`,
              digest: { gitCommit: expected.sourceSha },
            },
          ],
        },
      },
    },
    {
      predicate: {
        buildDefinition: {
          externalParameters: {
            workflow: {
              repository: expected.repository,
              ref: expected.ref,
              path: ".github/workflows/other.yml",
            },
          },
          resolvedDependencies: [
            {
              uri: `git+${expected.repository}@${expected.ref}`,
              digest: { gitCommit: expected.sourceSha },
            },
          ],
        },
      },
    },
    {
      predicate: {
        buildDefinition: {
          externalParameters: {
            workflow: {
              repository: expected.repository,
              ref: expected.ref,
              path: expected.workflowPath,
            },
          },
          resolvedDependencies: [
            {
              uri: `git+${expected.repository}@${expected.ref}`,
              digest: { gitCommit: "c".repeat(40) },
            },
          ],
        },
      },
    },
    {
      subject: [
        { name: "pkg:npm/%40klnap/payload-typeid@0.3.12", digest: { sha512: "d".repeat(128) } },
      ],
      predicate: statement().predicate,
    },
  ];

  for (const mutation of mutations) {
    expect(() => verifyNpmProvenance(report(mutation), expected)).toThrow(
      "no verified SLSA statement matches",
    );
  }
});

test("fails closed when npm reports an invalid or missing attestation", () => {
  expect(() => verifyNpmProvenance({ ...report(), invalid: ["bad"] }, expected)).toThrow(
    "invalid package signatures or attestations",
  );
  expect(() => verifyNpmProvenance({ ...report(), missing: ["missing"] }, expected)).toThrow(
    "without verified signatures or attestations",
  );
});
