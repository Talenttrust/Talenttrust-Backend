# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

#### `createApp` Single `AppDeps` Object Signature

- **Breaking**: `createApp(deps: AppDeps = {})` now accepts a single `AppDeps` object instead of positional overloads (`storeOrOpts`, `fallbackChainReaderOrReceiptManager`, `optionsOrIndexer`).
- Added `eventStore`, `eventIndexer`, `corsOrigins`, `idempotencyStore`, and `idempotencyRequired` to `AppDeps` and removed the redundant `AppOptions` interface.
- Removed all `instanceof` and duck-typing overload resolution from `createApp` (including `resolveStoreAndLogger`).
- Updated all call sites in `src/index.ts`, `scripts/bench-list.ts`, and `tests/`.
  - **Migration**: Replace positional calls such as `createApp(store)`, `createApp(store, chainReader)`, `createApp(store, receiptManager)`, `createApp(store, txRelay)`, `createApp(store, chainReadClient)`, `createApp(store, corsOrigins)`, `createApp(undefined, eventStore, indexer)`, and `createApp(store, undefined, options)` with `createApp({ store, ... })` using named properties on `AppDeps`.

#### Developer Experience (feature/dev-setup)

- Cloned repository and created `feature/dev-setup` branch for local development and GitHub Codespaces workflow
- Branch ready for Codespace environment setup and onboarding improvements



### Added

#### Live chain status on `/api/v1/chain` (Issue #1571)

- `GET /api/v1/chain` now includes `onChain`: a cached snapshot read from the
  Soroban RPC (`version`, `is_paused`, `contract_count`, `get_admin`,
  `latestLedger`). Cached for 15s (`CHAIN_STATUS_TTL_MS`) with single-flight
  fetches; RPC failures degrade to the last good snapshot (`stale: true`) or
  `reachable: false`, and the endpoint still returns 200.
- `?refresh=true` bypasses the cache, rate-limited to once per 5s
  (`CHAIN_REFRESH_MIN_INTERVAL_MS`). Per-call RPC timeout is
  `RPC_TIMEOUT_MS` (default 4000ms).
- `createApp({ store, chainStatusReader })` dependency injection so tests exercise
  the endpoint without network I/O.

#### Transaction Poller Lease Fencing (Issue #1210)

- **Lease tokens on transactions**: `Transaction` rows now carry `lease_owner` and
  `lease_expires_at` (SQLite migration v14), so only the poller instance that
  currently owns a transaction may update it.
- **Fenced writes**: every poller write is a compare-and-swap
  (`setIfLeaseOwner`) that only applies while the caller still owns the lease.
  An old worker that completes late after losing its lease can no longer
  clobber the new owner's state.
- **Abandonment reporting**: polls abandoned because the lease was lost are
  logged (structured `warn`), counted (`abandonedPolls`), and reported through
  an optional `onPollAbandoned` callback for retry.
- **Clock-skew tolerance**: `leaseSkewMs` prevents leases from being stolen
  early by nodes with fast clocks.
- **Restart-safe recovery**: `recoverPendingTransactions()` resumes only
  transactions whose lease has expired or is unowned, skipping live foreign
  leases.
- **Coverage**: unit + integration tests for lease acquisition, expiry during
  RPC, old-worker late completion, process restart, and clock skew.

#### Deployment Automation Pipeline (Issue #45)

- **Environment Configuration Module** (`src/config/environment.ts`)
  - Environment-specific configuration management
  - Support for development, staging, and production environments
  - Environment variable validation
  - Stellar network configuration (testnet/mainnet)
  - CORS origin management

- **Deployment Validator** (`src/deployment/validator.ts`)
  - Pre-deployment validation checks
  - Configuration validation for all environments
  - Production-specific security validations
  - Health check capabilities
  - Deployment readiness verification

- **Environment Promoter** (`src/deployment/promoter.ts`)
  - Environment promotion management (dev → staging → prod)
  - Promotion path validation and enforcement
  - Rollback capabilities for staging and production
  - Audit logging for promotions and rollbacks
  - Promotion history tracking

- **GitHub Actions Deployment Workflow** (`.github/workflows/deploy.yml`)
  - Automated deployment pipeline
  - Branch-based environment detection
  - Manual deployment via workflow dispatch
  - Multi-stage deployment process:
    - Build and test with coverage enforcement
    - Security scanning (npm audit)
    - Deployment validation
    - Environment-specific deployment
    - Post-deployment health checks
  - Environment protection rules support

- **Comprehensive Test Suite**
  - 86 tests across 5 test files
  - Unit tests for all modules
  - Integration tests for end-to-end workflows
  - 88%+ overall test coverage
  - 97-100% coverage for deployment modules
  - Edge case and error scenario coverage

- **Documentation**
  - Deployment Guide (`docs/backend/deployment-guide.md`)
  - Security Documentation (`docs/backend/security.md`)
  - Environment Configuration Examples (`docs/backend/environment-examples.md`)
  - Quick Reference Guide (`docs/backend/quick-reference.md`)
  - Implementation Summary (`docs/backend/IMPLEMENTATION_SUMMARY.md`)
  - Updated README with deployment information

### Security

- **Threat Model** with 8 identified threats and mitigations:
  - Malicious dependency injection
  - Unauthorized deployment
  - Configuration exposure
  - Insecure CORS configuration
  - Deployment to wrong environment
  - Rollback to vulnerable version
  - Supply chain attack
  - Secrets leakage in logs

- **Production Safeguards**:
  - Stellar mainnet requirement validation
  - CORS wildcard and localhost rejection
  - Debug mode warnings
  - Port range validation
  - URL format validation
  - Promotion path enforcement

- **Security Scanning**:
  - Automated npm audit in CI/CD
  - Vulnerability reporting
  - Dependency security checks

### Changed

- Updated CI workflow to include deployment pipeline
- Enhanced README with deployment and CI/CD information
- Improved test coverage requirements (95% recommended)

## [0.1.0] - Initial Release

### Added

- Basic Express API server
- Health check endpoint
- Contracts API endpoint (placeholder)
- TypeScript configuration
- Jest test configuration
- Basic CI workflow
- Initial project structure

[Unreleased]: https://github.com/Talenttrust/Talenttrust-Backend/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Talenttrust/Talenttrust-Backend/releases/tag/v0.1.0
