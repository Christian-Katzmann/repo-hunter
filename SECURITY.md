# Security Policy

Repo Hunter is a local-first public alpha. It starts local agent CLI processes, writes local run folders, and stores cross-run memory in SQLite. There is no hosted service or public multi-tenant backend to secure.

## What to Report

Please report issues that could cause:

- unintended command execution through run launch, topic handling, or shell scripts
- path traversal or writes outside the repository's generated data paths
- leakage of ignored local state such as `digest/runs/`, `digest/ideas/`, `digest/notepads/`, or `state/findings.db`
- bypasses of same-backend concurrency or budget guardrails
- corruption or unsafe migration of the local SQLite state

Low-quality scout output, stale search results, and model hallucinations are product failure modes rather than security vulnerabilities; see `docs/failure-modes.md`.

## Reporting

Use GitHub's private vulnerability reporting if it is available on the repository. If it is not available, open a minimal GitHub issue asking for a private contact path and do not include exploit details, secrets, or private run output in the issue body.

## Support Window

Security fixes target the default branch. This project does not currently maintain release branches.
