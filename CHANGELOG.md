# Changelog

## [0.2.0](https://github.com/xtr-dev/payload-tx/compare/v0.1.1...v0.2.0) - 2026-12-11

### Breaking
- claimUpdate throws for a collection with drafts instead of reporting a claim that is later undone ([#10](https://github.com/xtr-dev/payload-tx/issues/10)) ([0a99d24](https://github.com/xtr-dev/payload-tx/commit/0a99d248d1a2bb14f32a35d286ef4817878943d2))

### Other
- queue must-happen work in the transaction, and a full worker example in the README ([#9](https://github.com/xtr-dev/payload-tx/issues/9)) ([6fe22b3](https://github.com/xtr-dev/payload-tx/commit/6fe22b31d98caf9cd44b3bfb2f89bbe1b9ea126a))
- reorder the README for a first reader and move reference detail out ([#8](https://github.com/xtr-dev/payload-tx/issues/8)) ([74105b0](https://github.com/xtr-dev/payload-tx/commit/74105b08895f7374ae6dfc084e15db097b46cbe5))
- introduce the README's example before using it ([#7](https://github.com/xtr-dev/payload-tx/issues/7)) ([375456e](https://github.com/xtr-dev/payload-tx/commit/375456e30547715efbc006418be9198289c809ae))
- second pass on the README after a fresh-reader review ([#6](https://github.com/xtr-dev/payload-tx/issues/6)) ([28dd179](https://github.com/xtr-dev/payload-tx/commit/28dd179d267cf183097538a82ee1411c830dde2d))
- rewrite the README around claimUpdate and after-commit work ([#5](https://github.com/xtr-dev/payload-tx/issues/5)) ([16a8383](https://github.com/xtr-dev/payload-tx/commit/16a8383c1c48f511b7c6ca9dff8441ce68d244b0))

## [0.1.1](https://github.com/xtr-dev/payload-tx/compare/v0.1.0...v0.1.1) - 2026-12-11

## [0.1.0] - 2026-12-11

### Breaking
- close review findings in the SQL helpers, claimUpdate and after-commit ([#2](https://github.com/xtr-dev/payload-tx/issues/2)) ([3e54a4d](https://github.com/xtr-dev/payload-tx/commit/3e54a4d0667350a5494584512b5b7a6ff50ec276))

### Features
- warn at startup when the database has no transactions ([#3](https://github.com/xtr-dev/payload-tx/issues/3)) ([039c019](https://github.com/xtr-dev/payload-tx/commit/039c019f519f25c37dece48520aa29bba9f3a550))
- transaction helpers, claimUpdate, after-commit callbacks and test setup ([#1](https://github.com/xtr-dev/payload-tx/issues/1)) ([9b5b297](https://github.com/xtr-dev/payload-tx/commit/9b5b297d61c036575a4fcfcfc5f9ac1ebd720044))

### Other
- start the package version at 0.0.0 so the first release can be 0.1.0 ([#4](https://github.com/xtr-dev/payload-tx/issues/4)) ([6ad380c](https://github.com/xtr-dev/payload-tx/commit/6ad380c3936d11fc9c461179f17b333b270c2707))
- add licence and gitignore ([ef96211](https://github.com/xtr-dev/payload-tx/commit/ef962115648498c117fe35dfe3834a53d2b1ce4e))
