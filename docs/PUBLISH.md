# Publishing runbook

Three independent targets: GitHub (source), npm (the installable bundle), the plugin market (the Discover listing).

## 0. Prerequisites

- A GitHub account and a repo name (this tree assumes `Glacier2019/dsh-drift-guard`).
- `git`, and either `gh` (GitHub CLI) or a personal access token / SSH key.
- For npm: an npm account, `npm login`.

## 1. GitHub

```sh
cd dsh-drift-guard-release
git init -b main
git add -A
git commit -m "dsh-drift-guard 1.0.0: drift detection with confirmed re-anchoring"
git remote add origin git@github.com:Glacier2019/dsh-drift-guard.git
git push -u origin main
```

Then:

```sh
git tag -a v1.0.0 -m "v1.0.0"
git push origin v1.0.0
```

The tag matters twice: GitHub Releases start from it, and the market generator lists a Git package's versions **only** from `vX.Y.Z` / `<name>@X.Y.Z` tags plus the default branch.

Before the first push, check that nothing private is staged:

```sh
git status --short
git ls-files | grep -Ei 'storages|probe|output|\.env' || echo "clean"
```

## 2. npm

The manifest is already publishable: `name` is `dsh-drift-guard`, `private` is absent, `license` is MIT, `files` limits the tarball, and `dsh.bundle.patch` is set — the last two are exactly what the market requires.

```sh
npm publish --access public
npm view dsh-drift-guard version
```

Scoped alternative (`@your-scope/dsh-drift-guard`) needs `--access public`, and the package name in `market/plugins.txt` must match.

## 3. Plugin market index

A market is just a JSON file served over HTTPS. This repo ships the generator input:

```sh
# market/plugins.txt
dsh-drift-guard
https://github.com/Glacier2019/dsh-drift-guard
```

Generate the index from a DSH checkout:

```sh
pnpm --filter @deepseek-ai/dsh-plugin-market-generator start \
  --input market/plugins.txt \
  --output market/site/index.json \
  --title "Drift guard" \
  --description "Drift detection for long agent sessions"
```

Host `market/site/` over HTTPS (GitHub Pages works: enable Pages for the repo and point it at `/market/site`), then add that `index.json` URL as an index source in **Discover**.

What the generator lists from this package: every non-deprecated, non-private version that declares `dsh.bundle`; display title/description from `locale/en.json` (`meta.title`, `meta.description`); icon from `icon.svg`; `author`, `homepage`, `repository`, `keywords` from the manifest; `engines.dsh` from `engines.dsh`.

## 4. Release checklist

- [ ] `npm run check && npm test && npm run panel` all green
- [ ] `docs/observed.json` matches the files (`node scripts/observe.mjs` is the local generator; not shipped)
- [ ] `LICENSE` present, `package.json` has `license: MIT`, repo has the MIT badge
- [ ] no `private: true`, no credentials, no `output/`
- [ ] tag pushed, npm version published, index regenerated after the tag
- [ ] install verified from the market on a clean profile
