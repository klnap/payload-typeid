import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

type AuditFinding = {
  id: string;
  package: string;
  severity: string;
  vulnerable_versions: string;
};

type ExceptionAdvisory = {
  id: string;
  package: string;
  severity: string;
  lockfileVersion: string;
  installedOrBundledVersions: string[];
  vulnerableRange: string;
  fixedVersions: string[];
  dependencyPaths: string[];
};

type SecurityException = {
  schemaVersion: number;
  package: string;
  sourceVersion: string;
  releaseVersion: string;
  approvedAt: string;
  expiresAt: string;
  maxValidityDays: number;
  authorizationRecord: string;
  policy: string;
  changeset: {
    path: string;
    sha256: string;
    package: string;
    bump: string;
    proposedVersion: string;
  };
  auditBaseline: {
    path: string;
    rawStderrPath: string;
    rawExitCodePath: string;
    command: string;
    exitCode: number;
    uniqueAdvisories: number;
    high: number;
    moderate: number;
    rawReportSha256: string;
    inventorySha256: string;
    lockSha256: string;
    compareAllFindingsExactly: boolean;
  };
  advisories: ExceptionAdvisory[];
};

type Inventory = {
  package: { name: string; version: string };
  scanner: { bunVersion: string };
  summary: { uniqueAdvisories: number; high: number; moderate: number };
  advisories: Array<{
    id: string;
    severity: string;
    affectedPackage: string;
    auditResolvedVersion: string;
    vulnerableRange: string;
    firstKnownFixedVersions: string[];
    dependencyPaths: string[];
    installedVersion?: string;
    observedBundledVersionInCurrentNodeModules?: string;
  }>;
};

const root = resolve(import.meta.dir, "..");
const dayMs = 24 * 60 * 60 * 1000;
const highSeverity = "high";
const approvedHighAdvisoryIds = [
  "GHSA-25mm-r35j-6hgm",
  "GHSA-3wwj-8j6r-q339",
  "GHSA-4pf9-5fpx-xmr6",
  "GHSA-6wwr-g865-f46r",
  "GHSA-72fp-85cc-g945",
  "GHSA-7c32-79xj-j3jp",
  "GHSA-834v-8h66-3h79",
  "GHSA-98v3-7xjr-fg83",
  "GHSA-9hmx-4f52-v64x",
  "GHSA-c8p4-j97h-3vg8",
  "GHSA-ffhw-4r4q-5cwv",
  "GHSA-gvrf-jx37-rjv5",
  "GHSA-hqgx-p3r3-2cfg",
  "GHSA-jmj2-9c5q-vw73",
  "GHSA-mhqm-9wj8-w7r4",
  "GHSA-mpg7-vg3p-wc3m",
  "GHSA-ph3c-p786-j4rp",
  "GHSA-qv2w-fc3h-pm27",
  "GHSA-rgjp-p5j7-w36x",
  "GHSA-wpwg-r92p-fjjh",
  "GHSA-xm6h-2993-3ch9",
].sort();
const approvedHighAdvisoryIds14 = [
  "GHSA-25mm-r35j-6hgm",
  "GHSA-3wwj-8j6r-q339",
  "GHSA-4pf9-5fpx-xmr6",
  "GHSA-6wwr-g865-f46r",
  "GHSA-72fp-85cc-g945",
  "GHSA-7c32-79xj-j3jp",
  "GHSA-98v3-7xjr-fg83",
  "GHSA-9hmx-4f52-v64x",
  "GHSA-ffhw-4r4q-5cwv",
  "GHSA-gvrf-jx37-rjv5",
  "GHSA-hqgx-p3r3-2cfg",
  "GHSA-hrxw-jjj6-2g2j",
  "GHSA-jmj2-9c5q-vw73",
  "GHSA-mhqm-9wj8-w7r4",
  "GHSA-mpg7-vg3p-wc3m",
  "GHSA-ph3c-p786-j4rp",
  "GHSA-qv2w-fc3h-pm27",
  "GHSA-rgjp-p5j7-w36x",
  "GHSA-wpwg-r92p-fjjh",
  "GHSA-xm6h-2993-3ch9",
].sort();
const approvedPolicies = {
  "0.3.12": {
    sourceVersion: "0.3.11",
    approvedAt: "2026-12-02T21:38:07.900Z",
    expiresAt: "2026-12-16T21:38:07.900Z",
    authorizationRecord:
      "Maintainer authorization was provided in the release request dated 2026-12-02; merge is governed by repository branch protection.",
    changesetPath: ".changeset/quiet-rivers-typeid.md",
    changesetSha256: "82e86e859465e67f058b924c8ff79ab194c1f23fef4b2c999335ed3c3448b0e3",
    auditPath: "security/audit-results/0.3.12-bun-audit.json",
    rawStderrPath: "security/audit-results/0.3.12-bun-audit.stderr",
    rawExitCodePath: "security/audit-results/0.3.12-bun-audit.exit-code",
    inventoryPath: "artifacts/dependency-advisories-0.3.12.json",
    auditSha256: "cd03fcb8d4b854be4266b3e0917d9737131e089b98fd78297bd5307cd04ae773",
    inventorySha256: "26820ff0cc931cf3af052bb5f9f5e1aa6b99200ecdbfec2e13ae140f4a123de8",
    lockSha256: "f8c785b53ab501345535c21ac8bc3cc70d45b80eb3e23c4476bdf4bff67fae70",
    uniqueAdvisories: 26,
    high: 21,
    moderate: 5,
    happyDomVersion: "20.14.6",
    highAdvisoryIds: approvedHighAdvisoryIds,
    highCountsByPackage: { "happy-dom": 2, tar: 19 },
  },
  "0.3.13": {
    sourceVersion: "0.3.12",
    approvedAt: "2026-12-02T22:49:02.000Z",
    expiresAt: "2026-12-16T21:38:07.900Z",
    authorizationRecord:
      "The maintainer authorized a separate, release-specific exception for 0.3.13 in the release request dated 2026-12-02. It expires no later than 2026-12-16T21:38:07.900Z; merge remains subject to repository branch protection.",
    changesetPath: ".changeset/small-horses-read.md",
    changesetSha256: "18be14dbbbcd23e4a76e2a3a409f996bf89e9a8806cf935d03e0a99aba8e8038",
    auditPath: "security/audit-results/0.3.13-final-live.json",
    rawStderrPath: "security/audit-results/0.3.13-final-live.stderr",
    rawExitCodePath: "security/audit-results/0.3.13-final-live.exit-code",
    inventoryPath: "artifacts/dependency-advisories-0.3.13.json",
    auditSha256: "cd03fcb8d4b854be4266b3e0917d9737131e089b98fd78297bd5307cd04ae773",
    inventorySha256: "c6a25f8f367938dfbdae8031bed7b1d98fcdec7f3f0eff5ae086e016887d70f4",
    lockSha256: "f8c785b53ab501345535c21ac8bc3cc70d45b80eb3e23c4476bdf4bff67fae70",
    uniqueAdvisories: 26,
    high: 21,
    moderate: 5,
    happyDomVersion: "20.14.6",
    highAdvisoryIds: approvedHighAdvisoryIds,
    highCountsByPackage: { "happy-dom": 2, tar: 19 },
  },
  "0.3.14": {
    sourceVersion: "0.3.13",
    approvedAt: "2026-12-04T02:00:00.000Z",
    expiresAt: "2026-12-18T00:00:00.000Z",
    authorizationRecord:
      "The owner approved a scoped, temporary 0.3.14 exception on 2026-12-04 for the upstream-blocked tar and DOMPurify high advisories listed here, with the happy-dom remediation applied. It expires no later than 2026-12-18T00:00:00.000Z; merge remains subject to repository branch protection.",
    changesetPath: ".changeset/consolidate-readme-docs.md",
    changesetSha256: "ba24577aea56cab508f3575974959e4b8b2bd8b22b234b834849cb45f10c2ba4",
    auditPath: "security/audit-results/0.3.14-final-live.json",
    rawStderrPath: "security/audit-results/0.3.14-final-live.stderr",
    rawExitCodePath: "security/audit-results/0.3.14-final-live.exit-code",
    inventoryPath: "artifacts/dependency-advisories-0.3.14.json",
    auditSha256: "835140966055e217bbec02e2626422479d7962232ac3f76d52d2b0430061e093",
    inventorySha256: "2a221d3156d94ee4365dcfa563dbb0808ec6f30d1a7fd27f49f4fa38407b6401",
    lockSha256: "b90d60581224a2160177456232f277e03981e0b1439742c0df98bd95801b118a",
    uniqueAdvisories: 26,
    high: 20,
    moderate: 6,
    happyDomVersion: "21.0.4",
    highAdvisoryIds: approvedHighAdvisoryIds14,
    highCountsByPackage: { dompurify: 1, tar: 19 },
  },
  "0.3.15": {
    sourceVersion: "0.3.14",
    approvedAt: "2026-12-04T12:00:00.000Z",
    expiresAt: "2026-12-18T00:00:00.000Z",
    authorizationRecord:
      "The owner approved a scoped, temporary 0.3.15 exception on 2026-12-04 for the same upstream-blocked tar and DOMPurify high advisories as 0.3.14, carried by the README verification-status patch release. It expires no later than 2026-12-18T00:00:00.000Z; merge remains subject to repository branch protection.",
    changesetPath: ".changeset/quiet-readme-verification.md",
    changesetSha256: "2ec51c9b95db3c3a7b0890ad2643935dd2a789b85caa0232e2aae09e3ff715b3",
    auditPath: "security/audit-results/0.3.15-final-live.json",
    rawStderrPath: "security/audit-results/0.3.15-final-live.stderr",
    rawExitCodePath: "security/audit-results/0.3.15-final-live.exit-code",
    inventoryPath: "artifacts/dependency-advisories-0.3.15.json",
    auditSha256: "835140966055e217bbec02e2626422479d7962232ac3f76d52d2b0430061e093",
    inventorySha256: "cb57cc25170b7600971b8e454beb5dcbf4c88e45843cc638e43e82f2206e2abd",
    lockSha256: "b90d60581224a2160177456232f277e03981e0b1439742c0df98bd95801b118a",
    uniqueAdvisories: 26,
    high: 20,
    moderate: 6,
    happyDomVersion: "21.0.4",
    highAdvisoryIds: approvedHighAdvisoryIds14,
    highCountsByPackage: { dompurify: 1, tar: 19 },
  },
  "0.3.16": {
    sourceVersion: "0.3.15",
    approvedAt: "2026-12-04T13:18:06.000Z",
    expiresAt: "2026-12-18T00:00:00.000Z",
    authorizationRecord:
      "The owner approved transferring the scoped, temporary 0.3.15 exception to the 0.3.16 release on 2026-12-04, for the same upstream-blocked tar and DOMPurify high advisories, without extending its expiry or widening its scope. It expires no later than 2026-12-18T00:00:00.000Z; merge remains subject to repository branch protection.",
    changesetPath: ".changeset/steady-author-verification.md",
    changesetSha256: "826302891bc0b62992d1e12a8995b9133cbf2b1a4c8eede911cd757fe422ef12",
    auditPath: "security/audit-results/0.3.16-final-live.json",
    rawStderrPath: "security/audit-results/0.3.16-final-live.stderr",
    rawExitCodePath: "security/audit-results/0.3.16-final-live.exit-code",
    inventoryPath: "artifacts/dependency-advisories-0.3.16.json",
    auditSha256: "835140966055e217bbec02e2626422479d7962232ac3f76d52d2b0430061e093",
    inventorySha256: "15f1a4268edeb04322d8ac60330c15e23ca447dff1ca9d8c019727b80ca0eba7",
    lockSha256: "b90d60581224a2160177456232f277e03981e0b1439742c0df98bd95801b118a",
    uniqueAdvisories: 26,
    high: 20,
    moderate: 6,
    happyDomVersion: "21.0.4",
    highAdvisoryIds: approvedHighAdvisoryIds14,
    highCountsByPackage: { dompurify: 1, tar: 19 },
  },
} as const;
const ghsaPattern =
  /^GHSA-[23456789CFGHJMPQRVWX]{4}-[23456789CFGHJMPQRVWX]{4}-[23456789CFGHJMPQRVWX]{4}$/iu;

const readJSON = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

const stableStringify = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
};

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

export const normalizeAuditReport = (report: Record<string, unknown>): AuditFinding[] => {
  const findings: AuditFinding[] = [];
  for (const [packageName, entries] of Object.entries(report)) {
    if (!Array.isArray(entries))
      throw new Error("Security audit report has an invalid package entry");
    for (const entry of entries) {
      if (!entry || typeof entry !== "object")
        throw new Error("Security audit report has an invalid finding");
      const record = entry as Record<string, unknown>;
      const id = typeof record.url === "string" ? record.url.split("/").at(-1) : undefined;
      if (
        !id ||
        !ghsaPattern.test(id) ||
        typeof record.severity !== "string" ||
        typeof record.vulnerable_versions !== "string"
      ) {
        throw new Error(
          "Security audit finding is missing its advisory identity or affected range",
        );
      }
      findings.push({
        id,
        package: packageName,
        severity: record.severity,
        vulnerable_versions: record.vulnerable_versions,
      });
    }
  }
  return findings.sort((left, right) => left.id.localeCompare(right.id));
};

const expectedExceptionAdvisories = (inventory: Inventory): ExceptionAdvisory[] =>
  inventory.advisories
    .filter((advisory) => advisory.severity === highSeverity)
    .map((advisory) => ({
      id: advisory.id,
      package: advisory.affectedPackage,
      severity: advisory.severity,
      lockfileVersion: advisory.auditResolvedVersion,
      installedOrBundledVersions: [
        ...new Set(
          [
            advisory.installedVersion,
            advisory.observedBundledVersionInCurrentNodeModules,
            advisory.auditResolvedVersion,
          ].filter((version): version is string => Boolean(version)),
        ),
      ],
      vulnerableRange: advisory.vulnerableRange,
      fixedVersions: advisory.firstKnownFixedVersions,
      dependencyPaths: advisory.dependencyPaths,
    }))
    .sort((left, right) => left.id.localeCompare(right.id));

export const validateSecurityException = (args: {
  now: Date;
  packageManifest: { name: string; version: string; devDependencies?: Record<string, string> };
  changesetText?: string;
  changelogText: string;
  exception: SecurityException;
  inventory: Inventory;
  baselineRaw: string;
  currentRaw: string;
  rawStderr: string;
  rawExitCode: string;
  inventoryRaw: string;
  lockRaw: string;
  currentReport: Record<string, unknown>;
}): string[] => {
  const {
    now,
    packageManifest,
    changesetText,
    changelogText,
    exception,
    inventory,
    baselineRaw,
    currentRaw,
    rawStderr,
    rawExitCode,
    inventoryRaw,
    lockRaw,
  } = args;
  const policy = approvedPolicies[exception.releaseVersion as keyof typeof approvedPolicies];
  if (process.env.SECURITY_EXCEPTION_RELEASE !== exception.releaseVersion) {
    throw new Error("The security exception is not enabled for this workflow release");
  }
  if (
    exception.schemaVersion !== 1 ||
    exception.package !== "@klnap/payload-typeid" ||
    packageManifest.name !== exception.package ||
    ![exception.sourceVersion, exception.releaseVersion].includes(packageManifest.version) ||
    !policy ||
    exception.sourceVersion !== policy.sourceVersion
  ) {
    throw new Error("The exception package or release scope does not match the candidate");
  }

  const approvedAt = Date.parse(exception.approvedAt);
  const expiresAt = Date.parse(exception.expiresAt);
  if (
    !Number.isFinite(approvedAt) ||
    !Number.isFinite(expiresAt) ||
    approvedAt > now.getTime() ||
    expiresAt <= now.getTime() ||
    exception.maxValidityDays !== 14 ||
    expiresAt <= approvedAt ||
    expiresAt - approvedAt > exception.maxValidityDays * dayMs ||
    exception.approvedAt !== policy.approvedAt ||
    exception.expiresAt !== policy.expiresAt
  ) {
    throw new Error("The security exception is expired or has an invalid validity window");
  }
  if (exception.authorizationRecord !== policy.authorizationRecord) {
    throw new Error("The security exception authorization record changed");
  }

  const changeset = changesetText;
  if (packageManifest.version === exception.sourceVersion) {
    if (
      !changeset ||
      sha256(changeset) !== policy.changesetSha256 ||
      exception.changeset.sha256 !== policy.changesetSha256 ||
      exception.changeset.path !== policy.changesetPath ||
      exception.changeset.package !== exception.package ||
      exception.changeset.bump !== "patch" ||
      exception.changeset.proposedVersion !== exception.releaseVersion ||
      !changeset.includes(`"${exception.package}": patch`)
    ) {
      throw new Error("The approved patch Changeset is absent or has changed");
    }
  } else if (packageManifest.version === exception.releaseVersion) {
    if (changeset || !changelogText.includes(`## ${exception.releaseVersion}`)) {
      throw new Error("The versioned release does not match the consumed Changeset");
    }
  }

  if (packageManifest.devDependencies?.npm !== "12.2.3") {
    throw new Error("The audited npm CLI version changed; this exception no longer applies");
  }
  if (
    exception.auditBaseline.command !== "bun audit --json" ||
    exception.auditBaseline.exitCode !== 1 ||
    !exception.auditBaseline.compareAllFindingsExactly ||
    exception.auditBaseline.path !== policy.auditPath ||
    exception.auditBaseline.rawStderrPath !== policy.rawStderrPath ||
    exception.auditBaseline.rawExitCodePath !== policy.rawExitCodePath ||
    exception.auditBaseline.rawReportSha256 !== policy.auditSha256 ||
    exception.auditBaseline.inventorySha256 !== policy.inventorySha256 ||
    exception.auditBaseline.lockSha256 !== policy.lockSha256 ||
    sha256(baselineRaw) !== exception.auditBaseline.rawReportSha256 ||
    sha256(inventoryRaw) !== exception.auditBaseline.inventorySha256 ||
    rawStderr !== "" ||
    rawExitCode !== `${exception.auditBaseline.exitCode}\n`
  ) {
    throw new Error("The retained raw audit baseline is invalid or has changed");
  }
  if (sha256(currentRaw) !== exception.auditBaseline.rawReportSha256) {
    throw new Error("The current raw audit differs from the retained approved baseline");
  }
  if (sha256(lockRaw) !== exception.auditBaseline.lockSha256) {
    throw new Error("The full dependency graph changed; the scoped exception no longer applies");
  }

  const lock = Bun.JSONC.parse(lockRaw) as {
    workspaces: Record<
      string,
      { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
    >;
    packages: Record<string, [string, string, { dependencies?: Record<string, string> }]>;
  };
  const lockedVersion = (name: string): string | undefined => {
    const value = lock.packages[name]?.[0];
    const packageName = name.startsWith("npm/") ? name.slice("npm/".length) : name;
    const prefix = `${packageName}@`;
    return typeof value === "string" && value.startsWith(prefix)
      ? value.slice(prefix.length)
      : undefined;
  };
  const payloadWorkspace = lock.workspaces["example/payload"];
  if (
    lock.workspaces[""]?.devDependencies?.npm !== "12.2.3" ||
    lockedVersion("npm") !== "12.2.3" ||
    lock.packages.npm?.[2]?.dependencies?.tar !== "^7.5.22" ||
    lockedVersion("npm/tar") !== "7.5.23" ||
    lockedVersion("npm/libnpmdiff") !== "9.0.5" ||
    lock.packages["npm/libnpmdiff"]?.[2]?.dependencies?.tar !== "^7.5.1" ||
    lockedVersion("npm/node-gyp") !== "13.1.0" ||
    lock.packages["npm/node-gyp"]?.[2]?.dependencies?.tar !== "^7.5.7" ||
    lockedVersion("npm/pacote") !== "22.0.1" ||
    lock.packages["npm/pacote"]?.[2]?.dependencies?.tar !== "^7.4.3" ||
    payloadWorkspace?.dependencies?.["@payloadcms/richtext-lexical"] !== "3.94.2" ||
    lockedVersion("@payloadcms/richtext-lexical") !== "3.94.2" ||
    lock.packages["@payloadcms/richtext-lexical"]?.[2]?.dependencies?.["@lexical/headless"] !==
      "0.50.0" ||
    lockedVersion("@lexical/headless") !== "0.50.0" ||
    lock.packages["@lexical/headless"]?.[2]?.dependencies?.["happy-dom"] !== "^20.9.0" ||
    lockedVersion("happy-dom") !== policy.happyDomVersion
  ) {
    throw new Error("The locked dependency paths or versions differ from the approved exception");
  }

  const installedVersion = (name: string): string[] => {
    const encodedName = name.replace("/", "+");
    return readdirSync(resolve(root, "node_modules/.bun"))
      .filter((entry) => entry.startsWith(`${encodedName}@`))
      .map((entry) => {
        const path = resolve(
          root,
          "node_modules/.bun",
          entry,
          "node_modules",
          name,
          "package.json",
        );
        return readJSON<{ version: string }>(path).version;
      });
  };
  const installedNpm = installedVersion("npm");
  const installedTar = readJSON<{ version: string }>(
    resolve(root, "node_modules/npm/node_modules/tar/package.json"),
  ).version;
  const installedPackages = [
    ["npm", installedNpm, ["12.2.3"]],
    ["npm-bundled tar", [installedTar], ["7.5.22"]],
    ["happy-dom", installedVersion("happy-dom"), [policy.happyDomVersion]],
    ["@lexical/headless", installedVersion("@lexical/headless"), ["0.50.0"]],
    ["@payloadcms/richtext-lexical", installedVersion("@payloadcms/richtext-lexical"), ["3.94.2"]],
  ] as const;
  for (const [name, actual, expected] of installedPackages) {
    if (actual.length !== 1 || actual[0] !== expected[0]) {
      throw new Error(`Installed dependency path or version changed: ${name}`);
    }
  }

  const baselineFindings = normalizeAuditReport(JSON.parse(baselineRaw) as Record<string, unknown>);
  const currentFindings = normalizeAuditReport(args.currentReport);
  if (stableStringify(currentFindings) !== stableStringify(baselineFindings)) {
    throw new Error("Current security findings differ from the approved complete audit baseline");
  }

  const inventoryIds = inventory.advisories.map((item) => item.id).sort();
  const baselineIds = baselineFindings.map((item) => item.id).sort();
  if (
    inventory.summary.uniqueAdvisories !== policy.uniqueAdvisories ||
    inventory.summary.high !== policy.high ||
    inventory.summary.moderate !== policy.moderate ||
    inventory.package.name !== packageManifest.name ||
    inventory.package.version !== exception.sourceVersion ||
    stableStringify(inventoryIds) !== stableStringify(baselineIds)
  ) {
    throw new Error("The full audit report does not match the retained advisory inventory");
  }

  const inventoryFindings = inventory.advisories
    .map((advisory) => ({
      id: advisory.id,
      package: advisory.affectedPackage,
      severity: advisory.severity,
      vulnerable_versions: advisory.vulnerableRange,
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  if (stableStringify(inventoryFindings) !== stableStringify(currentFindings)) {
    throw new Error("Audit package, severity, or vulnerable-version data differs from inventory");
  }

  const expectedExceptions = expectedExceptionAdvisories(inventory);
  if (
    expectedExceptions.length !== policy.high ||
    stableStringify(
      [...exception.advisories].sort((left, right) => left.id.localeCompare(right.id)),
    ) !== stableStringify(expectedExceptions) ||
    exception.advisories.some((advisory) => advisory.severity !== highSeverity)
  ) {
    throw new Error("The exception does not exactly match the approved high advisories and paths");
  }

  const highIds = currentFindings
    .filter((finding) => finding.severity === highSeverity)
    .map((finding) => finding.id)
    .sort();
  const highCountsByPackage = currentFindings
    .filter((finding) => finding.severity === highSeverity)
    .reduce<Record<string, number>>((counts, finding) => {
      counts[finding.package] = (counts[finding.package] ?? 0) + 1;
      return counts;
    }, {});
  const moderateFindings = currentFindings.filter((finding) => finding.severity === "moderate");
  if (
    highIds.length !== policy.high ||
    stableStringify(highIds) !== stableStringify(policy.highAdvisoryIds) ||
    stableStringify(highIds) !==
      stableStringify(expectedExceptions.map((item) => item.id).sort()) ||
    stableStringify(highCountsByPackage) !== stableStringify(policy.highCountsByPackage)
  ) {
    throw new Error("The current high-severity findings are not exactly the approved advisory set");
  }
  if (
    currentFindings.length !== policy.uniqueAdvisories ||
    moderateFindings.length !== policy.moderate ||
    currentFindings.some((finding) => ![highSeverity, "moderate"].includes(finding.severity))
  ) {
    throw new Error(
      "The non-high baseline findings changed; only the approved high findings are excepted",
    );
  }

  return highIds;
};

const run = (): void => {
  const release = process.env.SECURITY_EXCEPTION_RELEASE;
  if (release === undefined) {
    const audit = spawnSync("bun", ["audit", "--audit-level=high"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    if (audit.error) throw audit.error;
    if (audit.stdout) process.stdout.write(audit.stdout);
    if (audit.stderr) process.stderr.write(audit.stderr);
    if (audit.status !== 0) throw new Error("The standard high-severity security audit failed");
    console.error(
      "The standard high-severity security audit passed; no release exception is active.",
    );
    return;
  }
  if (!Object.hasOwn(approvedPolicies, release)) {
    throw new Error(`No security exception is authorized for release ${release}`);
  }
  const exceptionPath = resolve(root, `security/exceptions/${release}.json`);
  if (!existsSync(exceptionPath)) {
    throw new Error(`The authorized security exception for ${release} is missing`);
  }

  const exception = readJSON<SecurityException>(exceptionPath);
  const policy = approvedPolicies[release as keyof typeof approvedPolicies];
  const inventoryPath = resolve(root, policy.inventoryPath);
  const inventory = readJSON<Inventory>(inventoryPath);
  const inventoryRaw = readFileSync(inventoryPath, "utf8");
  const packageManifest = readJSON<{
    name: string;
    version: string;
    devDependencies?: Record<string, string>;
  }>(resolve(root, "package.json"));
  const baselineRaw = readFileSync(resolve(root, exception.auditBaseline.path), "utf8");
  const rawStderr = readFileSync(resolve(root, exception.auditBaseline.rawStderrPath), "utf8");
  const rawExitCode = readFileSync(resolve(root, exception.auditBaseline.rawExitCodePath), "utf8");
  const lockRaw = readFileSync(resolve(root, "bun.lock"), "utf8");
  const changesetPath = resolve(root, exception.changeset.path);
  let changesetText: string | undefined;
  try {
    changesetText = readFileSync(changesetPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const child = spawnSync("bun", ["audit", "--json"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  const auditOutputPath = process.env.SECURITY_AUDIT_OUTPUT;
  if (auditOutputPath && child.stdout)
    writeFileSync(auditOutputPath, child.stdout, { mode: 0o600 });
  if (auditOutputPath && child.stderr) {
    writeFileSync(`${auditOutputPath}.stderr`, child.stderr, { mode: 0o600 });
  }
  if (child.status !== 1 || !child.stdout) {
    throw new Error(`bun audit returned unexpected status ${String(child.status)}`);
  }
  if (!auditOutputPath) process.stdout.write(child.stdout);
  if (child.stderr !== rawStderr) {
    throw new Error("Live audit stderr differs from the retained audit baseline");
  }

  const allowGhsa = validateSecurityException({
    now: new Date(),
    packageManifest,
    changesetText,
    changelogText: readFileSync(resolve(root, "CHANGELOG.md"), "utf8"),
    exception,
    inventory,
    baselineRaw,
    currentRaw: child.stdout,
    rawStderr,
    rawExitCode,
    inventoryRaw,
    lockRaw,
    currentReport: JSON.parse(child.stdout) as Record<string, unknown>,
  });

  const output = process.env.GITHUB_OUTPUT;
  if (output) writeFileSync(output, `allow-ghsas=${allowGhsa.join(", ")}\n`, { flag: "a" });
  console.error(
    `Security exception validated for ${allowGhsa.length} exact high-severity advisories; all other audit findings match the retained baseline.`,
  );
};

if (import.meta.main) {
  try {
    run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Security exception validation failed");
    process.exitCode = 1;
  }
}
