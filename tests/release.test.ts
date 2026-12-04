import { describe, expect, test } from "bun:test";
import {
  auditSignatures,
  finalizeRelease,
  isTransientAuditFailure,
  verifyPublished,
} from "../scripts/release.mjs";

const sha512 = "ab".repeat(64);
const sourceSha = "c".repeat(40);
const repository = "https://github.com/klnap/payload-typeid";
const name = "@klnap/payload-typeid";
const version = "1.2.3";
const base = { name, version, sha512, sourceSha, repository };
const integrity = `sha512-${Buffer.from(sha512, "hex").toString("base64")}`;

const statement = () => ({
  predicateType: "https://slsa.dev/provenance/v1",
  subject: [{ name: `pkg:npm/%40klnap/payload-typeid@${version}`, digest: { sha512 } }],
  predicate: {
    buildDefinition: {
      resolvedDependencies: [
        { uri: `git+${repository}@refs/heads/main`, digest: { gitCommit: sourceSha } },
      ],
      externalParameters: {
        workflow: {
          repository,
          ref: "refs/heads/main",
          path: ".github/workflows/release.yml",
        },
      },
    },
  },
});

type Statement = ReturnType<typeof statement>;

/** Builds npm's verified-audit report; `edit` mutates the statement before it is encoded. */
const report = (edit: (s: Statement) => void = () => {}) => {
  const s = statement();
  edit(s);
  return {
    invalid: [],
    missing: [],
    verified: [
      {
        name,
        version,
        attestationBundles: [
          {
            predicateType: "https://slsa.dev/provenance/v1",
            bundle: {
              dsseEnvelope: {
                payload: Buffer.from(JSON.stringify(s)).toString("base64"),
              },
            },
          },
        ],
      },
    ],
  };
};

const deps = (over: { integrity?: string; latest?: string; audit?: unknown } = {}) => ({
  view: async (_spec: string, field: string) =>
    field === "dist.integrity"
      ? (over.integrity ?? integrity)
      : field === "dist-tags.latest"
        ? (over.latest ?? version)
        : undefined,
  audit: async () => over.audit ?? report(),
});

describe("verifyPublished", () => {
  test("accepts a matching publication", async () => {
    await verifyPublished(base, deps());
  });
  test("rejects integrity mismatch", async () => {
    await expect(verifyPublished(base, deps({ integrity: "sha512-bad" }))).rejects.toThrow(
      /integrity/,
    );
  });
  test("rejects a wrong latest tag", async () => {
    await expect(verifyPublished(base, deps({ latest: "1.2.2" }))).rejects.toThrow(/latest/);
  });
  test("rejects a provenance subject digest mismatch", async () => {
    const audit = report((s) => {
      s.subject = [
        {
          name: `pkg:npm/%40klnap/payload-typeid@${version}`,
          digest: { sha512: "00".repeat(64) },
        },
      ];
    });
    await expect(verifyPublished(base, deps({ audit }))).rejects.toThrow(/provenance/);
  });
  test("rejects an unexpected source commit", async () => {
    await expect(verifyPublished({ ...base, sourceSha: "d".repeat(40) }, deps())).rejects.toThrow(
      /provenance/,
    );
  });
  test("rejects an unexpected repository or workflow", async () => {
    await expect(
      verifyPublished({ ...base, repository: "https://github.com/evil/x" }, deps()),
    ).rejects.toThrow(/provenance/);
    const audit = report((s) => {
      s.predicate.buildDefinition.externalParameters.workflow.path = ".github/workflows/other.yml";
    });
    await expect(verifyPublished(base, deps({ audit }))).rejects.toThrow(/provenance/);
  });
  test("rejects a provenance built from a non-main ref", async () => {
    const audit = report((s) => {
      s.predicate.buildDefinition.externalParameters.workflow.ref = "refs/heads/other";
    });
    await expect(verifyPublished(base, deps({ audit }))).rejects.toThrow(/provenance/);
  });
  test("rejects invalid or missing signatures", async () => {
    const invalid = { ...report(), invalid: [{ name, version }] };
    await expect(verifyPublished(base, deps({ audit: invalid }))).rejects.toThrow(/invalid/);
    const missing = { ...report(), missing: [{ name, version }] };
    await expect(verifyPublished(base, deps({ audit: missing }))).rejects.toThrow(/without/);
  });
  test("rejects a package that npm did not verify", async () => {
    const absent = { ...report(), verified: [] };
    await expect(verifyPublished(base, deps({ audit: absent }))).rejects.toThrow(/exactly one/);
  });
});

type Ref = { object: { type: string; sha: string } } | null;
const fakeGh = (state: { ref?: Ref; annotated?: unknown; release?: unknown }) => {
  const writes: string[] = [];
  return {
    writes,
    get: async (path: string) => {
      if (path.startsWith("git/ref/")) return state.ref ?? null;
      if (path.startsWith("git/tags/")) return state.annotated;
      return state.release ?? null;
    },
    post: async (path: string) => {
      writes.push(path);
      if (path === "git/refs") state.ref = { object: { type: "commit", sha: sourceSha } };
      return {};
    },
    createRelease: async () => {
      writes.push("release");
      state.release = { draft: false, prerelease: false, immutable: true };
    },
  };
};
const ids = { tag: "v1.2.3", sourceSha };
const immutable = { draft: false, prerelease: false, immutable: true };

describe("finalizeRelease", () => {
  test("creates a missing tag and release", async () => {
    const gh = fakeGh({});
    expect(await finalizeRelease(ids, gh)).toBe("created tag and release");
    expect(gh.writes).toEqual(["git/refs", "release"]);
  });
  test("creates only the missing release", async () => {
    const gh = fakeGh({ ref: { object: { type: "commit", sha: sourceSha } } });
    expect(await finalizeRelease(ids, gh)).toBe("created release");
    expect(gh.writes).toEqual(["release"]);
  });
  test("is a no-op when already finalized", async () => {
    const gh = fakeGh({
      ref: { object: { type: "commit", sha: sourceSha } },
      release: immutable,
    });
    expect(await finalizeRelease(ids, gh)).toBe("already finalized");
    expect(gh.writes).toEqual([]);
  });
  test("accepts an annotated tag that resolves to the source commit", async () => {
    const gh = fakeGh({
      ref: { object: { type: "tag", sha: "f".repeat(40) } },
      annotated: { object: { type: "commit", sha: sourceSha } },
      release: immutable,
    });
    expect(await finalizeRelease(ids, gh)).toBe("already finalized");
    expect(gh.writes).toEqual([]);
  });
  test("fails without writes on a conflicting tag", async () => {
    const gh = fakeGh({ ref: { object: { type: "commit", sha: "e".repeat(40) } } });
    await expect(finalizeRelease(ids, gh)).rejects.toThrow(/different commit/);
    expect(gh.writes).toEqual([]);
  });
  test("fails without writes on a draft release", async () => {
    const gh = fakeGh({
      ref: { object: { type: "commit", sha: sourceSha } },
      release: { ...immutable, draft: true },
    });
    await expect(finalizeRelease(ids, gh)).rejects.toThrow(/draft/);
    expect(gh.writes).toEqual([]);
  });
  test("fails without writes on a mutable release", async () => {
    const gh = fakeGh({
      ref: { object: { type: "commit", sha: sourceSha } },
      release: { ...immutable, immutable: false },
    });
    await expect(finalizeRelease(ids, gh)).rejects.toThrow(/immutable/);
    expect(gh.writes).toEqual([]);
  });
});

describe("auditSignatures", () => {
  const noSleep = async () => {};
  test("retries a transient registry failure", async () => {
    const results = [
      { ok: false, output: "npm error code FETCH_ERROR ... invalid json response body" },
      { ok: true, output: "{}" },
    ];
    let i = 0;
    expect(
      await auditSignatures(
        async () => results[i++] ?? { ok: false, output: "unexpected extra attempt" },
        { sleep: noSleep },
      ),
    ).toBe("{}");
  });
  test("does not retry an invalid signature", async () => {
    let calls = 0;
    await expect(
      auditSignatures(
        async () => {
          calls++;
          return { ok: false, output: "1 package has an invalid registry signature" };
        },
        { sleep: noSleep },
      ),
    ).rejects.toThrow(/invalid/);
    expect(calls).toBe(1);
  });
  test("fails closed when a transient pattern accompanies a real failure", () => {
    expect(isTransientAuditFailure("FETCH_ERROR and invalid signature")).toBe(false);
  });
  test("stops after the attempt budget", async () => {
    let calls = 0;
    await expect(
      auditSignatures(
        async () => {
          calls++;
          return { ok: false, output: "ECONNRESET" };
        },
        { attempts: 3, sleep: noSleep },
      ),
    ).rejects.toThrow(/attempt 3/);
    expect(calls).toBe(3);
  });
});
