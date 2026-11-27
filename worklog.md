# Worklog

### 2026-11-27 — STAROSTA-T14

- Updated PLAN.md with Anton's approved session caching: one credential load per connected session; silent Google access-token renewals; no repeated 1Password reads/writes for normal requests.
- Made the locking tradeoff explicit: locking 1Password does not clear the plugin's memory; Disconnect/unload/exit ends the credential session.
- Added offline op-call-count assertions and live Windows checks for renewal while 1Password is locked; prompt counts must be observed, not promised.
- Checked out `plan/two-wave-hardening` in the clone under `O_Obsidian` and indexed that checkout with CodeGraph. Task 1 implements 1Password-backed credential storage, session caching, migration, and Disconnect. Sol High approved the offline changes and the follow-up correction for the CLI’s required custom field ID. All 36 tests, lint, build, and the diff check pass.
- M1 passed in disposable Obsidian. The dummy refresh token was written, verified, and removed. Other item fields and the existing empty placeholder were preserved. After Anton canceled a desktop approval prompt, the bounded timeout preserved the settings and an approved retry succeeded. Vault settings contained only the allowed non-secret keys.
- Task 2 adds per-attempt OAuth state and S256 PKCE, checked loopback callbacks, and cancellation that preserves explicit Disconnect across late saves and unload. Sol High approved the offline gate. All 52 tests, lint, build, and the diff check pass.
- In the disposable vault, live Google consent, denial, listener teardown, window reload, account identity, and `Z_TEMP` search passed. Two real renewals and a `Z_TEMP` search while 1Password was locked made zero 1Password CLI calls or writes.
- Anton deferred the live Shared Drive picker check because no Shared Drive is available. M2 stays open before Wave 2. Physical 1Password prompt counts for initial sign-in and reload remain unrecorded.

### 2026-11-25

- Forked upstream v1.0.4 (`87fb41c`) into `aeremenko-lab/GoogleDriveFolderLink`; cloned locally with origin/upstream remotes.
- Added a four-task PLAN.md in two waves: 1Password desktop CLI storage and OAuth binding first; cache correctness and recoverable errors second.
- Recorded Anton's choices: automatic 1Password desktop CLI writes; retain `drive.readonly` and the existing Shared Drive picker with explicit permission wording.
- Grounded checks in npm lint/build, assigned a small offline regression harness, and reserved live 1Password/Google checks for the orchestrator after offline review.
- Planning only: no source changes, dependency installation, live login, or credential reads/writes.
- Next: run `simple-subagent-loop` against PLAN.md when implementation is requested; begin with task 1 and enforce each review gate.
