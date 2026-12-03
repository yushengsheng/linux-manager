# Changelog

## 1.0.0

### Fixed

- Bind every deployment and uninstall preview to an independent local ID and its reviewed inputs.
- Preserve incomplete security-plan outcomes and show completed stages and failure messages.
- Restore explicit SSH identity reconfirmation, lightweight connection status, and guarded orphan-task recovery.
- Restore read-only offline project snapshots and local client recovery without server profiles.
- Keep unreadable or corrupt profile archives intact and never overwrite credentials that were not successfully read.
- Report metadata-only saves explicitly when Keychain persistence is incomplete.
- Isolate account updates and password recovery by SSH endpoint, with cautious compatibility for older password records.
- Keep proxy authentication IDs out of ordinary project responses and reconcile busy state from lightweight status reads.
- Propagate non-interactive backend startup failures and protect existing home directories during account creation rollback.

### Changed

- Separate workspace state, connection controls, project-catalog loading, and task presentation without duplicating Python business rules.

### Added

- Add the local Linux manager workspace and adapt existing desktop workflows to Termix.
- Keep local profiles, Keychain credentials, deployment recovery and task limits in the original Python backend.
