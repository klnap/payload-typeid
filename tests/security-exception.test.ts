import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { validateSecurityException } from "../scripts/security-exception.ts";

const root = resolve(import.meta.dir, "..");
const read = (path: string): string => readFileSync(resolve(root, path), "utf8");
const readOptional = (path: string): string | undefined => {
  try {
    return read(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
};

const exception = JSON.parse(read("security/exceptions/0.3.14.json"));
const inventory = JSON.parse(read("artifacts/dependency-advisories-0.3.14.json"));
const baselineRaw = read("security/audit-results/0.3.14-final-live.json");
const baseline = JSON.parse(baselineRaw);
const rawStderr = read("security/audit-results/0.3.14-final-live.stderr");
const rawExitCode = read("security/audit-results/0.3.14-final-live.exit-code");
const inventoryRaw = read("artifacts/dependency-advisories-0.3.14.json");
const lockRaw = read("bun.lock");
const packageManifest = JSON.parse(read("package.json"));
const changesetText = readOptional(exception.changeset.path);
const changelogText = read("CHANGELOG.md");
const versionedChangelog = "# Changelog\n\n## 0.3.14\n";
// Before Changesets consumes the patch Changeset the candidate is 0.3.13; afterwards it is 0.3.14.
const preReleaseState = changesetText !== undefined;
const now = new Date("2026-12-05T00:00:00.000Z");
const previousRelease = process.env.SECURITY_EXCEPTION_RELEASE;

const validate = (
  overrides: {
    now?: Date;
    currentRaw?: string;
    currentReport?: Record<string, unknown>;
    exception?: typeof exception;
    lockRaw?: string;
    packageManifest?: typeof packageManifest;
    changesetText?: string | null;
    changelogText?: string;
  } = {},
) =>
  validateSecurityException({
    now: overrides.now ?? now,
    packageManifest: overrides.packageManifest ?? {
      ...packageManifest,
      version: preReleaseState ? exception.sourceVersion : "0.3.14",
    },
    changesetText:
      overrides.changesetText === null ? undefined : (overrides.changesetText ?? changesetText),
    changelogText:
      overrides.changelogText ??
      (preReleaseState ? "# Changelog\n\n## 0.3.13\n" : versionedChangelog),
    exception: overrides.exception ?? exception,
    inventory,
    baselineRaw,
    currentRaw: overrides.currentRaw ?? baselineRaw,
    rawStderr,
    rawExitCode,
    inventoryRaw,
    lockRaw: overrides.lockRaw ?? lockRaw,
    currentReport: overrides.currentReport ?? baseline,
  });

afterEach(() => {
  if (previousRelease === undefined) delete process.env.SECURITY_EXCEPTION_RELEASE;
  else process.env.SECURITY_EXCEPTION_RELEASE = previousRelease;
});

describe("release-scoped security exception 0.3.14", () => {
  it("accepts only the exact approved high advisories of the fresh baseline", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    const ids = validate();
    expect(ids).toHaveLength(20);
    expect(ids).toContain("GHSA-hrxw-jjj6-2g2j");
    expect(ids).toContain("GHSA-25mm-r35j-6hgm");
    expect(ids).not.toContain("GHSA-834v-8h66-3h79");
    expect(ids).not.toContain("GHSA-c8p4-j97h-3vg8");
    expect(ids).not.toContain("GHSA-qm7q-q8h9-jg8q");
    expect(exception.expiresAt).toBe("2026-12-18T00:00:00.000Z");
  });

  it("accepts the versioned release after its approved Changeset is consumed", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    expect(
      validate({
        packageManifest: { ...packageManifest, version: "0.3.14" },
        changesetText: null,
        changelogText: versionedChangelog,
      }),
    ).toHaveLength(20);
  });

  it("accepts the pre-release state while the approved patch Changeset exists", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    if (changesetText === undefined) return;
    expect(
      validate({
        packageManifest: { ...packageManifest, version: "0.3.13" },
        changelogText: "# Changelog\n\n## 0.3.13\n",
      }),
    ).toHaveLength(20);
  });

  it("rejects the exception for any other candidate version", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    expect(() => validate({ packageManifest: { ...packageManifest, version: "0.3.15" } })).toThrow(
      "package or release scope does not match the candidate",
    );
  });

  it("rejects a versioned release without its changelog heading", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    expect(() =>
      validate({
        packageManifest: { ...packageManifest, version: "0.3.14" },
        changesetText: null,
        changelogText: "# Changelog\n\n## 0.3.13\n",
      }),
    ).toThrow("versioned release does not match the consumed Changeset");
  });

  it("fails closed at expiry", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    expect(() => validate({ now: new Date(exception.expiresAt) })).toThrow(
      "expired or has an invalid validity window",
    );
  });

  it("rejects edited approval metadata or an extended expiry", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    const changed = structuredClone(exception);
    changed.expiresAt = "2026-12-19T00:00:00.000Z";
    expect(() => validate({ exception: changed })).toThrow(
      "expired or has an invalid validity window",
    );
    changed.expiresAt = exception.expiresAt;
    changed.authorizationRecord += " Additional advisory.";
    expect(() => validate({ exception: changed })).toThrow("authorization record changed");
  });

  it("rejects an audit with a newly discovered advisory", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    const changed = structuredClone(baseline);
    changed.tar.push({
      url: "https://github.com/advisories/GHSA-2345-6789-2345",
      severity: "high",
      vulnerable_versions: "<1.0.0",
    });
    expect(() => validate({ currentReport: changed })).toThrow(
      "Current security findings differ from the approved complete audit baseline",
    );
  });

  it("rejects any changed raw audit report even when findings appear unchanged", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    expect(() => validate({ currentRaw: `${baselineRaw}\n` })).toThrow(
      "current raw audit differs from the retained approved baseline",
    );
  });

  it("rejects a changed affected package path or version record", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    const changed = structuredClone(exception);
    changed.advisories[0].dependencyPaths.push("unexpected > dependency");
    expect(() => validate({ exception: changed })).toThrow(
      "does not exactly match the approved high advisories and paths",
    );
  });

  it("rejects a changed locked version or dependency edge", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    expect(() => validate({ lockRaw: lockRaw.replace('"tar@7.5.23"', '"tar@7.5.24"') })).toThrow(
      "full dependency graph changed",
    );
    expect(() =>
      validate({ lockRaw: lockRaw.replace('"happy-dom": "^20.9.0"', '"happy-dom": "^21.0.4"') }),
    ).toThrow("full dependency graph changed");
  });

  it("rejects a newly introduced path elsewhere in the lockfile", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    const changedLock = lockRaw.replace(
      '"is-cidr": "^7.0.0"',
      '"is-cidr": "^7.0.0", "new-tar-path": "tar@7.5.23"',
    );
    expect(changedLock).not.toBe(lockRaw);
    expect(() => validate({ lockRaw: changedLock })).toThrow("full dependency graph changed");
  });

  it("rejects a missing baseline finding so remediation requires removing the exception", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    const changed = structuredClone(baseline);
    changed.dompurify.pop();
    expect(() => validate({ currentReport: changed })).toThrow(
      "Current security findings differ from the approved complete audit baseline",
    );
  });

  it("rejects use outside the explicitly approved release", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.13";
    expect(() => validate()).toThrow("not enabled for this workflow release");
  });

  it("fails closed on an unexpected critical advisory", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.14";
    const changed = structuredClone(baseline);
    changed.tar.push({
      url: "https://github.com/advisories/GHSA-2345-6789-2345",
      severity: "critical",
      vulnerable_versions: "*",
    });
    expect(() => validate({ currentReport: changed })).toThrow(
      "Current security findings differ from the approved complete audit baseline",
    );
  });
});
