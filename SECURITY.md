# Security policy

Report vulnerabilities through [GitHub's private vulnerability reporting](https://github.com/klnap/payload-typeid/security/advisories/new). Do not disclose an unpatched vulnerability through a public issue or discussion.

## Dependency policy

The published package has no runtime dependencies. `payload` is a peer dependency. CI runs `bun audit --audit-level=high` on the frozen lockfile and fails on any high or critical advisory. It also runs dependency review and CodeQL. There is no active security exception: the repository holds no mechanism that can waive a finding.

The records in [`security/`](security/) and [`artifacts/`](artifacts/) are the retired temporary exceptions for 0.3.12 through 0.3.16. They remain only as audit history. They authorize nothing, and a new exception requires a new, explicit maintainer decision.

## Example workspace

`example/payload` is a development playground and is not published. `dompurify` is overridden to 3.5.1 for the audit. `monaco-editor@0.58.0`, reached through Payload's admin UI, embeds its own copy of DOMPurify 3.4.17, which the override does not patch. Monaco does not set `SAFE_FOR_TEMPLATES`, the option the advisories concern. The playground is not meant for production use.

## Release toolchain

CI and release workflows use the npm that ships with the pinned Node.js version (24.22.3, npm 11.19.1) and log the Node.js, npm and bundled `tar` versions. Every current npm release, including 11.21.3 and 12.2.3, bundles `tar@7.5.22`, which falls in the range of several published `node-tar` advisories. No patched npm exists, and the repository neither patches nor replaces it.

These controls limit the exposure:

- npm extracts only archives that this repository produced: the tarball built in the same job and, for the post-publication check, the package published from it. Both are zero-dependency packages.
- Consumer installs use `--legacy-peer-deps` so npm does not fetch and extract remote peer packages, and `--ignore-scripts` so lifecycle scripts do not run.
- The publish job is separate from verification jobs and holds the OIDC identity. Packing reviewed source, the exact file allowlist, SHA-512 checks before publication, and registry integrity, signature and provenance checks afterward all remain.

The remaining risk is a crafted archive that reaches npm through the registry. Reassess when npm ships `tar` 8 or newer.
