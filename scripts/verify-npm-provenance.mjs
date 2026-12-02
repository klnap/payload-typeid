const SLSA_V1 = "https://slsa.dev/provenance/v1";

const fail = (message) => {
  throw new TypeError(`npm provenance verification failed: ${message}`);
};

/**
 * Validate the SLSA statement after `npm audit signatures` has verified its signature and trust chain.
 * The expected values bind the registry artifact to this repository's main-branch release workflow.
 */
export function verifyNpmProvenance(report, expected) {
  if (
    typeof expected?.name !== "string" ||
    typeof expected?.version !== "string" ||
    typeof expected?.repository !== "string" ||
    typeof expected?.ref !== "string" ||
    typeof expected?.workflowPath !== "string" ||
    !/^[a-f0-9]{128}$/i.test(expected?.tarballSha512 ?? "") ||
    !/^[a-f0-9]{40}$/i.test(expected?.sourceSha ?? "")
  ) {
    fail("expected release identity is incomplete or malformed");
  }
  if (!Array.isArray(report?.invalid) || report.invalid.length !== 0) {
    fail("npm reported invalid package signatures or attestations");
  }
  if (!Array.isArray(report?.missing) || report.missing.length !== 0) {
    fail("npm reported packages without verified signatures or attestations");
  }

  const packages = report.verified?.filter(
    (item) => item.name === expected.name && item.version === expected.version,
  );
  if (!Array.isArray(packages) || packages.length !== 1) {
    fail(`expected exactly one verified ${expected.name}@${expected.version}`);
  }

  const packageURL = `pkg:npm/${expected.name.startsWith("@") ? `%40${expected.name.slice(1)}` : expected.name}@${expected.version}`;
  const statements = packages[0].attestationBundles
    ?.filter((item) => item.predicateType === SLSA_V1)
    .map((item) => {
      try {
        return JSON.parse(Buffer.from(item.bundle.dsseEnvelope.payload, "base64").toString("utf8"));
      } catch {
        return fail("npm returned an unreadable SLSA provenance statement");
      }
    });
  if (!Array.isArray(statements) || statements.length === 0) {
    fail("npm returned no verified SLSA provenance statement");
  }

  const expectedDigest = expected.tarballSha512.toLowerCase();
  for (const statement of statements) {
    const subjects = statement.subject;
    if (
      !Array.isArray(subjects) ||
      subjects.length !== 1 ||
      subjects[0]?.name !== packageURL ||
      subjects[0]?.digest?.sha512?.toLowerCase() !== expectedDigest
    ) {
      continue;
    }

    const build = statement.predicate?.buildDefinition;
    const workflow = build?.externalParameters?.workflow;
    const source = build?.resolvedDependencies?.filter(
      (dependency) => dependency.uri === `git+${expected.repository}@${expected.ref}`,
    );
    if (
      workflow?.repository === expected.repository &&
      workflow.ref === expected.ref &&
      workflow.path === expected.workflowPath &&
      source?.length === 1 &&
      source[0]?.digest?.gitCommit === expected.sourceSha
    ) {
      return;
    }
  }

  fail(
    "no verified SLSA statement matches the expected package, artifact digest, repository, workflow, ref, and source commit",
  );
}
