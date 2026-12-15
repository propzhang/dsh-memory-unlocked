## What changed

## Why

## Verification

- [ ] `node --test` passes locally
- [ ] A clean checkout passes `npm test` (e.g. `git archive HEAD` extracted to a temp directory)
- [ ] External validation scripts were run when applicable: host contracts, real-log replay and isolated mount (under `validation/memory-unlocked-0.3.0/`; local scripts, not shipped)
- [ ] Behaviour verified against a running DSH (version: …)
- [ ] `npm pack --dry-run` lists no `test/`, `validation/` or `.audit` files
- [ ] Release PRs only: `package.json` version matches the tag to publish, and the tag points at the reviewed commit
- [ ] README / `HISTORY_DESCRIPTION` updated when user-visible behaviour changed
- [ ] No credentials, local absolute paths, or session content in the diff
- [ ] Installed copy matches the reviewed source: a `link:`-installed profile still links to this working tree (nothing to copy; restart DSH after changes); a copied install was updated too

## Notes for reviewers
