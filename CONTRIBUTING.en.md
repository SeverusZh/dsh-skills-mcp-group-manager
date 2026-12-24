# Contributing · Skills & MCPs Group Manager

Thank you for your interest in contributing to this project!

> A DeepSeek Harness plugin that groups Skills, filters the model skill catalog, toggles MCP servers independently, and manages everything from a left panel.

---

## Before you start

- **Environment**: Node.js **>= 18** for the plugin itself; running DSH 0.4.0-alpha.1 host probes and real loading requires a host-supported Node `^24.22.3 || >=26.13.1` (26.13.1 recommended)
- **Package manager**: **npm** (the repo ships a `package-lock.json`) — do not mix in another package manager (it changes dependency resolution and the lockfile).
- **Clone and install**:

  ```bash
  git clone https://github.com/SeverusZh/dsh-skills-mcp-group-manager.git
  cd dsh-skills-mcp-group-manager
  npm ci
  ```

## Local development

### Common commands

| Command | Purpose |
| --- | --- |
| `npm test` | Tests (`node --test`, 16 files) |

### Layout

- `lib/` — plugin source *and* shipped artifacts (**no separate `src/`, and no build step**)
- `lib/index.js` — host-half entry
- `lib/client.js`, `lib/state.js`, `lib/store.js` — client half
- `tests/` — tests
- `cordis.patch.yml` — DSH plugin manifest

## Testing expectations

Logic changes in either the host half or the client half should ship with tests.

- Run everything locally before opening a PR, and paste the real output in the description.
- **Real-host probe prerequisite**: use a host-supported Node version (DSH 0.4.0-alpha.1 requires `^24.22.3 || >=26.13.1`; 26.13.1 recommended) and install the target DSH. Probes default to `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai`; point `DSH_PKG_ROOT=/path/to/@deepseek-ai` at another installation's scoped package directory (containing `cordis`, `dsh-skill`, `dsh-tools`, and the other probed packages). Missing dependencies or import errors for the specified host fail the probe; only probes with an explicit version condition (such as the legacy workspace registry) may skip.

## Notes for this repo

- **There is no build step in this repo**: `lib/` is both the source and the shipped artifact — edit `lib/` directly.
- Verify the host half and the client half separately — they load independently, and a healthy host half does not imply a healthy client half.

---

## DSH version compatibility

This plugin runs on top of DeepSeek Harness (DSH). **Compatibility is decided by the
peer declarations in `package.json`** — not by promises in documentation.

### How the gate works

At startup DSH inspects the plugin's `peerDependencies`: entries under the
`@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` prefixes are checked with
**`semver.satisfies(..., { includePrerelease: true })`**. If any entry does not
match the running host, DSH **skips the entire plugin** (the log line tells the
operator they may grant an exact-version exemption with `dsh plugin allow-version`).

> Note: `@deepseek-ai/cordis` is **not** part of this check (the prefix does not
> match), so do not use it to express DSH compatibility.

### How to write the range

Use an **open-ended `>=<lowest verified version>`** (currently `>=0.2.3-alpha.3`)
rather than `^0.x`:

- `^0.2.3-alpha.3` only covers `0.2.x` in semver, so every host minor bump (e.g.
  0.3.0, 0.4.0) re-opens the gate;
- `>=0.2.3-alpha.3` covers later versions **provided they were actually verified**,
  so the range does not need editing on every host release.

Widening this range is a **public commitment** and must be backed by real testing.

### The `dsh.compatibility.dshReleases` matrix

`dsh.compatibility.dshReleases` in `package.json` declares compatibility
**per version** (marketplaces/registries read it). Rules:

- **List only versions you actually tested**, marked `compatible`;
- Do **not** list untested versions, and never mark them `compatible` — leave
  them out rather than overstate;
- After upgrading the host, run the commands above first, then add the entry.

## Commits and branches

- **Write commit messages in Chinese**, stating what changed and why; one commit, one purpose.
- **Branches**: use `dev-<DSH version>` for migration/development work (e.g.
  `dev-0.2.1.alpha.2`); **releases go through `main`**.
- Do not force-sync `main` and `dev-*` into each other — they carry different
  responsibilities, and one trailing the other is a normal state.

## Release process for maintainers

1. **Verify on the `dev-<DSH version>` branch**, then publish an **npm beta**:
   ```bash
   npm publish --tag beta   # never touches latest
   ```
2. **`latest` follows DSH's rc releases only**:
   - adaptations for DSH's **alpha / next** lines ship as **beta only** and do
     not go to `latest`;
   - once the corresponding DSH release reaches **rc**, publish formally.
   > Rationale: the alpha/next interfaces are still moving; binding `latest` to
   > them would leave ordinary users stuck behind the compatibility gate.
3. A **formal release** (to `latest`) requires: a `package.json` version bump, a
   matching `CHANGELOG.md` section, a git tag, a GitHub Release, and
   `npm publish` (default `latest`).
4. **A beta commit only bumps `package.json` and adds no CHANGELOG section**
   (those are written for formal releases).
5. Adaptations for DSH alpha/next lines (such as `0.5.6-beta.0` for DSH
   `0.4.0-alpha.1`) are verified on the `dev-<DSH version>` branch and published
   with `npm publish --tag beta` as described above; the existing tag-triggered
   release workflow stays unchanged, and no additional release channel is added.

## Opening a PR

- One PR, one purpose. Keep the scope small.
- Explain the **why** in the description (motive / symptom / root cause); let the
  diff speak for the implementation.
- **Attach reproducible evidence**: which commands you ran and what they actually
  printed. "Tests pass" alone is not evidence.
- PRs that touch `peerDependencies` or the compatibility matrix must include the
  host-version test results.
- CI must be green (where CI exists).

## License

This project is released under the **MIT** license. By contributing you agree to
publish your changes under the same license.

