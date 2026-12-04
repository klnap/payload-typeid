#!/usr/bin/env node
// Post-publication verification and idempotent release finalization.
// Commands: verify | finalize. Never publishes, never overwrites or deletes tags or releases.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const REGISTRY = "https://registry.npmjs.org/";
const SLSA_PREDICATE = "https://slsa.dev/provenance/v1";

const unwrap = (value) => (Array.isArray(value) && value.length === 1 ? value[0] : value);

const npmView = async (spec, field) => {
  const { stdout } = await run("npm", ["view", spec, field, "--json", `--registry=${REGISTRY}`]);
  return stdout.trim() ? unwrap(JSON.parse(stdout)) : undefined;
};

const TRANSIENT =
  /FETCH_ERROR|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|\bE5\d\d\b|\b5\d\d\s+(Bad Gateway|Service Unavailable|Gateway Time-?out)|invalid json response body/i;
const REAL_FAILURE =
  /invalid (signature|attestation)|missing (signature|attestation)|integrity|provenance|verification failed/i;

export const isTransientAuditFailure = (text) => TRANSIENT.test(text) && !REAL_FAILURE.test(text);

/** Runs one `npm audit signatures` attempt. Retries only transient registry failures, at most `attempts` times. */
export async function auditSignatures(
  execAudit,
  { attempts = 3, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {},
) {
  for (let attempt = 1; ; attempt += 1) {
    const result = await execAudit();
    if (result.ok) return result.output;
    if (attempt >= attempts || !isTransientAuditFailure(result.output)) {
      throw new Error(`npm audit signatures failed (attempt ${attempt}):\n${result.output}`);
    }
    await sleep(attempt * 15_000);
  }
}

// Keeps only the package itself so a third-party registry error cannot affect this check.
function pruneToPackage(nodeModules, name) {
  const [scope, bare] = name.startsWith("@") ? name.split("/") : [undefined, name];
  for (const entry of readdirSync(nodeModules)) {
    if (entry !== (scope ?? bare) && entry !== ".package-lock.json") {
      rmSync(path.join(nodeModules, entry), { recursive: true, force: true });
    }
  }
  if (scope) {
    for (const entry of readdirSync(path.join(nodeModules, scope))) {
      if (entry !== bare)
        rmSync(path.join(nodeModules, scope, entry), { recursive: true, force: true });
    }
  }
}

/** Installs only the published package and returns npm's signature report for it. */
async function auditOwnPackage(name, version) {
  const spec = `${name}@${version}`;
  const dir = mkdtempSync(path.join(process.env.RUNNER_TEMP ?? tmpdir(), "own-audit-"));
  try {
    await run("npm", ["init", "-y"], { cwd: dir });
    await run(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--legacy-peer-deps",
        `--registry=${REGISTRY}`,
        spec,
      ],
      { cwd: dir },
    );
    pruneToPackage(path.join(dir, "node_modules"), name);
    rmSync(path.join(dir, "package-lock.json"), { force: true });
    const output = await auditSignatures(async () => {
      try {
        const { stdout } = await run(
          "npm",
          ["audit", "signatures", "--json", "--include-attestations", `--registry=${REGISTRY}`],
          { cwd: dir, maxBuffer: 16 * 1024 * 1024 },
        );
        return { ok: true, output: stdout };
      } catch (error) {
        return { ok: false, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
      }
    });
    return JSON.parse(output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Accepts only a SLSA statement that npm verified for this exact tarball, source commit,
 * repository, workflow and ref. Any invalid or missing signature or attestation fails.
 */
export function verifyProvenance(
  report,
  { name, version, sha512, sourceSha, repository, workflowPath, ref = "refs/heads/main" },
) {
  const spec = `${name}@${version}`;
  if (!Array.isArray(report?.invalid) || report.invalid.length !== 0) {
    throw new Error("npm reported invalid signatures or attestations.");
  }
  if (!Array.isArray(report?.missing) || report.missing.length !== 0) {
    throw new Error("npm reported packages without verified signatures or attestations.");
  }
  const matches = (report.verified ?? []).filter((p) => p.name === name && p.version === version);
  if (matches.length !== 1) throw new Error(`npm did not verify exactly one ${spec}.`);

  const statements = (matches[0].attestationBundles ?? [])
    .filter((b) => b.predicateType === SLSA_PREDICATE)
    .map((b) => JSON.parse(Buffer.from(b.bundle.dsseEnvelope.payload, "base64").toString("utf8")));
  const packageUrl = `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;
  const bound = statements.some((statement) => {
    const subject = statement.subject ?? [];
    if (
      subject.length !== 1 ||
      subject[0].name !== packageUrl ||
      subject[0].digest?.sha512?.toLowerCase() !== sha512.toLowerCase()
    ) {
      return false;
    }
    const build = statement.predicate?.buildDefinition;
    const workflow = build?.externalParameters?.workflow;
    const sources = (build?.resolvedDependencies ?? []).filter(
      (d) => d.uri === `git+${repository}@${ref}`,
    );
    return (
      workflow?.repository === repository &&
      workflow.ref === ref &&
      workflow.path === workflowPath &&
      sources.length === 1 &&
      sources[0].digest?.gitCommit === sourceSha
    );
  });
  if (!bound) {
    throw new Error(
      `No verified SLSA provenance for ${spec} matches this tarball, source commit, repository, and workflow.`,
    );
  }
}

/** Own-artifact verification: registry integrity, latest dist-tag, then signed provenance. Throws on any mismatch. */
export async function verifyPublished(
  { name, version, sha512, sourceSha, repository, workflowPath = ".github/workflows/release.yml" },
  deps = { view: npmView, audit: auditOwnPackage },
) {
  const spec = `${name}@${version}`;
  const integrity = await deps.view(spec, "dist.integrity");
  const expected = `sha512-${Buffer.from(sha512, "hex").toString("base64")}`;
  if (!String(integrity).split(/\s+/).includes(expected)) {
    throw new Error(`npm integrity for ${spec} does not match the packed tarball SHA-512.`);
  }
  const latest = await deps.view(name, "dist-tags.latest");
  if (latest !== version)
    throw new Error(`The latest dist-tag points to ${latest}, not ${version}.`);
  verifyProvenance(await deps.audit(name, version), {
    name,
    version,
    sha512,
    sourceSha,
    repository,
    workflowPath,
  });
}

// Only a published, immutable release is accepted as finished metadata.
const usable = (tag, release) => {
  if (!release || release.draft || release.prerelease || release.immutable !== true) {
    throw new Error(`GitHub Release ${tag} is missing, a draft, a prerelease, or not immutable.`);
  }
};

/** Creates only the missing tag and Release. Conflicts throw before any write; nothing is overwritten or deleted. */
export async function finalizeRelease({ tag, sourceSha }, gh) {
  const ref = await gh.get(`git/ref/tags/${tag}`);
  if (ref) {
    let target = ref.object;
    if (target.type === "tag") target = (await gh.get(`git/tags/${target.sha}`)).object;
    if (target.type !== "commit" || target.sha !== sourceSha) {
      throw new Error(
        `Tag ${tag} points to a different commit than ${sourceSha}; nothing changed.`,
      );
    }
  }
  const release = await gh.get(`releases/tags/${tag}`);
  if (release) usable(tag, release);
  if (ref && release) return "already finalized";

  if (!ref) await gh.post("git/refs", { ref: `refs/tags/${tag}`, sha: sourceSha });
  if (!release) {
    await gh.createRelease(tag);
    usable(tag, await gh.get(`releases/tags/${tag}`));
  }
  return `created ${[!ref && "tag", !release && "release"].filter(Boolean).join(" and ")}`;
}

const ghCli = (repo) => ({
  async get(path) {
    try {
      const { stdout } = await run("gh", ["api", `repos/${repo}/${path}`]);
      return JSON.parse(stdout);
    } catch (error) {
      if (/HTTP 404/.test(`${error.stderr ?? ""}`)) return null;
      throw error;
    }
  },
  async post(path, fields) {
    const args = Object.entries(fields).flatMap(([k, v]) => ["-f", `${k}=${v}`]);
    const { stdout } = await run("gh", ["api", "-X", "POST", `repos/${repo}/${path}`, ...args]);
    return JSON.parse(stdout);
  },
  async createRelease(tag) {
    await run("gh", ["release", "create", tag, "--repo", repo, "--verify-tag", "--generate-notes"]);
  },
});

async function main() {
  const [command] = process.argv.slice(2);
  if (command !== "verify" && command !== "finalize") {
    throw new Error("Usage: release.mjs verify|finalize");
  }
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const required = (key) => {
    const value = process.env[key];
    if (!value) throw new Error(`${key} is required.`);
    return value;
  };
  const repo = required("GITHUB_REPOSITORY");
  const version = process.env.RELEASE_VERSION || pkg.version;
  if (version !== pkg.version) {
    throw new Error(`RELEASE_VERSION ${version} does not match package.json ${pkg.version}.`);
  }
  const sourceSha = required("RELEASE_SOURCE_SHA");
  if (!/^[a-f0-9]{40}$/.test(sourceSha))
    throw new Error("RELEASE_SOURCE_SHA must be a full commit SHA.");
  const sha512 = required("RELEASE_TARBALL_SHA512");
  if (!/^[a-f0-9]{128}$/.test(sha512)) {
    throw new Error("RELEASE_TARBALL_SHA512 must be 128 lowercase hex characters.");
  }

  await verifyPublished({
    name: pkg.name,
    version,
    sha512,
    sourceSha,
    repository: `https://github.com/${repo}`,
  });
  console.log(
    `Verified ${pkg.name}@${version}: integrity, latest tag, SLSA provenance, and registry signature.`,
  );
  if (command === "finalize") {
    console.log(await finalizeRelease({ tag: `v${version}`, sourceSha }, ghCli(repo)));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
