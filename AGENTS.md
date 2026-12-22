# Repository Guidance

Read and follow `.agents/AGENTS.md` for the project-specific task, JSDoc, Swagger and response-envelope rules.

## Public boundary

- Keep private scenario implementations, names, app identifiers and examples out of all tracked content, Git refs, commit messages and CI output. Use neutral fixtures.
- On a fresh clone, enable the local checks with `git config --local core.hooksPath .githooks`. Check unpublished history with `node scripts/check-public-boundary.mjs history` before pushing.
- Never print matched content. CI is a backstop, not a replacement for checking before publication.

## Text and line endings

- All repository text files must be UTF-8 without BOM and use LF line endings.
- Never introduce CRLF-only diffs. Respect the root `.editorconfig` and `.gitattributes`.
- Do not normalize or rewrite vendored code or nested repositories such as `pc/ws-scrcpy` only for line-ending changes.
- Before handoff, run `git diff --check` and inspect line-ending-only changes with `git diff --ignore-space-at-eol`.
- Do not change global Git settings as part of repository work.
