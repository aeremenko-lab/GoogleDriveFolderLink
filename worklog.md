# Worklog

### 2026-11-27 — STAROSTA-T14

- Fixed the attachment picker jumping to the first row during background folder discovery. Cache refreshes preserve the highlighted folder by Drive ID and restore the scroll position. All 78 tests, lint, and the production build passed. Installed the hash-verified build in Universe2, reloaded it, and confirmed the plugin is enabled. Anton confirmed the picker works in Universe2.
- Updated PLAN.md with Anton's approved session caching: one credential load per connected session; silent Google access-token renewals; no repeated 1Password reads/writes for normal requests.
- Made the locking tradeoff explicit: locking 1Password does not clear the plugin's memory; Disconnect/unload/exit ends the credential session.
- Added offline op-call-count assertions and live Windows checks for renewal while 1Password is locked; prompt counts must be observed, not promised.
- Checked out `plan/two-wave-hardening` in the clone under `O_Obsidian` and indexed that checkout with CodeGraph. Task 1 implements 1Password-backed credential storage, session caching, migration, and Disconnect. Sol High approved the offline changes and the follow-up correction for the CLI’s required custom field ID. All 36 tests, lint, build, and the diff check pass.
- M1 passed in disposable Obsidian. The dummy refresh token was written, verified, and removed. Other item fields and the existing empty placeholder were preserved. After Anton canceled a desktop approval prompt, the bounded timeout preserved the settings and an approved retry succeeded. Vault settings contained only the allowed non-secret keys.
- Task 2 adds per-attempt OAuth state and S256 PKCE, checked loopback callbacks, and cancellation that preserves explicit Disconnect across late saves and unload. Sol High approved the offline gate. All 52 tests, lint, build, and the diff check pass.
- In the disposable vault, live Google consent, denial, listener teardown, window reload, account identity, and `Z_TEMP` search passed. Two real renewals and a `Z_TEMP` search while 1Password was locked made zero 1Password CLI calls or writes.
- Anton authorized Wave 2 from local commit `dbbe26f` while the live Shared Drive picker check stays open. The authorized account has no Shared Drives. Physical 1Password prompt counts for initial sign-in and reload remain unrecorded.

- Task 3 passed its offline gate. Current-root changes rebuild the enabled set and update the open attachment picker. Pending crawls and selections cannot write after invalidation. Sol High blocked a stale-selection YAML rewrite, then approved the fix on re-review with no backlog items. Lint, build, focused tests (6/6), full suite (58/58), and the diff check passed. Live integration was covered in M3.

- Task 4 passed after two re-reviews. Four initial or follow-up blockers were fixed: incorrect 1Password Retry status, duplicate credential loading during rotation, use of an old item after changing references, and an older renewal write that could overwrite Connect. Refresh distinguishes success, failure, and cancellation. Retry and Reconnect preserve credentials through the appropriate recovery path. Lint, build, focused tests (19/19), full suite (77/77), diff check, and CodeGraph sync passed. No backlog findings.
- M3 passed in the disposable smoke vault using verified `Z_TEMP` and `_INBOX` roots. The picker and attachment/open commands worked. Disabling both roots cleared results. Removal and Disconnect both discarded delayed real Drive replies. Chrome consent restored connection and crawled only `_INBOX`. A simulated offline error showed Retry without success, then Retry fetched the remaining root. The note body and properties survived, and cleanup restored the prior roots and removed the temporary note. Settings contained only allowlisted keys.
- Postponed the live Shared Drive check to a future release. Verify the picker and folder listing with an approved account that has a Shared Drive. Neither approved M3 root was a shared folder, and physical M2 1Password prompt counts remain unrecorded.

### 2026-11-25

- Forked upstream v1.0.4 (`87fb41c`) into `aeremenko-lab/GoogleDriveFolderLink`; cloned locally with origin/upstream remotes.
- Added a four-task PLAN.md in two waves: 1Password desktop CLI storage and OAuth binding first; cache correctness and recoverable errors second.
- Recorded Anton's choices: automatic 1Password desktop CLI writes; retain `drive.readonly` and the existing Shared Drive picker with explicit permission wording.
- Grounded checks in npm lint/build, assigned a small offline regression harness, and reserved live 1Password/Google checks for the orchestrator after offline review.
- Planning only: no source changes, dependency installation, live login, or credential reads/writes.
- Next: run `simple-subagent-loop` against PLAN.md when implementation is requested; begin with task 1 and enforce each review gate.
