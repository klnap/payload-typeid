import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { validateSecurityException } from "../scripts/security-exception.ts";

const root = resolve(import.meta.dir, "..");
const exception = JSON.parse(
  readFileSync(resolve(root, "security/exceptions/0.3.12.json"), "utf8"),
);
const exception13 = JSON.parse(
  readFileSync(resolve(root, "security/exceptions/0.3.13.json"), "utf8"),
);
const inventory = JSON.parse(
  readFileSync(resolve(root, "artifacts/dependency-advisories-0.3.12.json"), "utf8"),
);
const baselineRaw = readFileSync(
  resolve(root, "security/audit-results/0.3.12-bun-audit.json"),
  "utf8",
);
const rawStderr = readFileSync(
  resolve(root, "security/audit-results/0.3.12-bun-audit.stderr"),
  "utf8",
);
const rawExitCode = readFileSync(
  resolve(root, "security/audit-results/0.3.12-bun-audit.exit-code"),
  "utf8",
);
const inventoryRaw = readFileSync(
  resolve(root, "artifacts/dependency-advisories-0.3.12.json"),
  "utf8",
);
const lockRaw = readFileSync(resolve(root, "bun.lock"), "utf8");
const baseline = JSON.parse(baselineRaw);
const packageManifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const changesetPath = resolve(root, ".changeset/quiet-rivers-typeid.md");
let changesetText: string | undefined;
try {
  changesetText = readFileSync(changesetPath, "utf8");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
const changelogText = readFileSync(resolve(root, "CHANGELOG.md"), "utf8");
const inventory13 = JSON.parse(
  readFileSync(resolve(root, "artifacts/dependency-advisories-0.3.13.json"), "utf8"),
);
const baselineRaw13 = readFileSync(
  resolve(root, "security/audit-results/0.3.13-final-live.json"),
  "utf8",
);
const rawStderr13 = readFileSync(
  resolve(root, "security/audit-results/0.3.13-final-live.stderr"),
  "utf8",
);
const rawExitCode13 = readFileSync(
  resolve(root, "security/audit-results/0.3.13-final-live.exit-code"),
  "utf8",
);
const inventoryRaw13 = readFileSync(
  resolve(root, "artifacts/dependency-advisories-0.3.13.json"),
  "utf8",
);
let changeset13: string | undefined;
try {
  changeset13 = readFileSync(resolve(root, exception13.changeset.path), "utf8");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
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
    now: overrides.now ?? new Date("2026-12-02T21:40:00.000Z"),
    packageManifest: overrides.packageManifest ?? { ...packageManifest, version: "0.3.12" },
    changesetText:
      overrides.changesetText === null ? undefined : (overrides.changesetText ?? changesetText),
    changelogText: overrides.changelogText ?? changelogText,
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

const validate13 = (
  overrides: {
    now?: Date;
    currentRaw?: string;
    currentReport?: Record<string, unknown>;
    exception?: typeof exception13;
    lockRaw?: string;
    packageManifest?: typeof packageManifest;
    changesetText?: string | null;
    changelogText?: string;
  } = {},
) =>
  validateSecurityException({
    now: overrides.now ?? new Date("2026-12-02T22:50:00.000Z"),
    packageManifest: overrides.packageManifest ?? packageManifest,
    changesetText:
      overrides.changesetText === null ? undefined : (overrides.changesetText ?? changeset13),
    changelogText: overrides.changelogText ?? changelogText,
    exception: overrides.exception ?? exception13,
    inventory: inventory13,
    baselineRaw: baselineRaw13,
    currentRaw: overrides.currentRaw ?? baselineRaw13,
    rawStderr: rawStderr13,
    rawExitCode: rawExitCode13,
    inventoryRaw: inventoryRaw13,
    lockRaw: overrides.lockRaw ?? lockRaw,
    currentReport: overrides.currentReport ?? baseline,
  });

afterEach(() => {
  if (previousRelease === undefined) delete process.env.SECURITY_EXCEPTION_RELEASE;
  else process.env.SECURITY_EXCEPTION_RELEASE = previousRelease;
});

describe("release-scoped security exception", () => {
  it("accepts only the exact high-severity baseline advisories", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.12";
    expect(validate()).toHaveLength(21);
    expect(validate()).toContain("GHSA-xm6h-2993-3ch9");
    expect(validate()).toContain("GHSA-9hmx-4f52-v64x");
    expect(validate()).not.toContain("GHSA-p96f-8xj2-g85p");
    expect(exception.expiresAt).toBe("2026-12-16T21:38:07.900Z");
  });

  it("accepts the versioned release after its approved Changeset is consumed", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.12";
    expect(
      validate({
        packageManifest: { ...packageManifest, version: "0.3.12" },
        changesetText: null,
        changelogText: "# Changelog\n\n## 0.3.12\n",
      }),
    ).toHaveLength(21);
  });

  it("rejects the temporary exception for any other candidate version", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.12";
    expect(() => validate({ packageManifest: { ...packageManifest, version: "0.3.13" } })).toThrow(
      "package or release scope does not match the candidate",
    );
  });

  it("rejects a versioned release without its changelog heading", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.12";
    expect(() =>
      validate({
        packageManifest: { ...packageManifest, version: "0.3.12" },
        changesetText: null,
        changelogText: "# Changelog\n\n## 0.3.11\n",
      }),
    ).toThrow("versioned release does not match the consumed Changeset");
  });

  it("fails closed after the fourteen-day approval window", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.12";
    expect(() => validate({ now: new Date(exception.expiresAt) })).toThrow(
      "expired or has an invalid validity window",
    );
  });

  it("rejects edited approval metadata or an extended expiry", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.12";
    const changed = structuredClone(exception);
    changed.expiresAt = "2026-12-17T21:38:07.900Z";
    expect(() => validate({ exception: changed })).toThrow(
      "expired or has an invalid validity window",
    );
    changed.expiresAt = exception.expiresAt;
    changed.authorizationRecord += " Additional advisory.";
    expect(() => validate({ exception: changed })).toThrow("authorization record changed");
  });

  it("rejects an audit with a newly discovered advisory", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.12";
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
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.12";
    expect(() => validate({ currentRaw: `${baselineRaw}\n` })).toThrow(
      "current raw audit differs from the retained approved baseline",
    );
  });

  it("rejects a changed affected package path or version record", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.12";
    const changed = structuredClone(exception);
    changed.advisories[0].dependencyPaths.push("unexpected > dependency");
    expect(() => validate({ exception: changed })).toThrow(
      "does not exactly match the 21 approved high advisories and paths",
    );
  });

  it("rejects a changed locked version or dependency edge", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.12";
    expect(() => validate({ lockRaw: lockRaw.replace('"tar@7.5.23"', '"tar@7.5.24"') })).toThrow(
      "full dependency graph changed",
    );
    expect(() =>
      validate({ lockRaw: lockRaw.replace('"happy-dom": "^20.9.0"', '"happy-dom": "^21.0.4"') }),
    ).toThrow("full dependency graph changed");
  });

  it("rejects a newly introduced path elsewhere in the lockfile", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.12";
    const changedLock = lockRaw.replace(
      '"is-cidr": "^7.0.0"',
      '"is-cidr": "^7.0.0", "new-tar-path": "tar@7.5.23"',
    );
    expect(changedLock).not.toBe(lockRaw);
    expect(() => validate({ lockRaw: changedLock })).toThrow("full dependency graph changed");
  });

  it("rejects a missing baseline finding so remediation requires removing the exception", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.12";
    const changed = structuredClone(baseline);
    changed["happy-dom"].pop();
    expect(() => validate({ currentReport: changed })).toThrow(
      "Current security findings differ from the approved complete audit baseline",
    );
  });

  it("rejects use outside the explicitly approved release", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.13";
    expect(() => validate()).toThrow("not enabled for this workflow release");
  });

  it("accepts the separate 0.3.13 exception only for its exact audit and Changeset", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.13";
    expect(validate13()).toHaveLength(21);
    expect(exception13.sourceVersion).toBe("0.3.12");
    expect(exception13.expiresAt).toBe("2026-12-16T21:38:07.900Z");
  });

  it("accepts versioned 0.3.13 after Changesets consumes the patch Changeset", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.13";
    expect(
      validate13({
        packageManifest: { ...packageManifest, version: "0.3.13" },
        changesetText: null,
        changelogText: "# Changelog\n\n## 0.3.13\n",
      }),
    ).toHaveLength(21);
  });

  it("fails closed on expiry or an unexpected critical advisory for 0.3.13", () => {
    process.env.SECURITY_EXCEPTION_RELEASE = "0.3.13";
    expect(() => validate13({ now: new Date(exception13.expiresAt) })).toThrow(
      "expired or has an invalid validity window",
    );
    const changed = structuredClone(baseline);
    changed.tar.push({
      url: "https://github.com/advisories/GHSA-2345-6789-2345",
      severity: "critical",
      vulnerable_versions: "*",
    });
    expect(() => validate13({ currentReport: changed })).toThrow(
      "Current security findings differ from the approved complete audit baseline",
    );
  });
});
