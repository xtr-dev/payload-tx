# Changelog

## [0.3.0](https://github.com/xtr-dev/payload-tx/compare/v0.2.2...v0.3.0) - 2026-12-14

### Breaking
- require Node.js ^22.23.5, ^24.22.3 or >=26.13.1 ([#29](https://github.com/xtr-dev/payload-tx/issues/29)) ([a15abc9](https://github.com/xtr-dev/payload-tx/commit/a15abc9c377705e19244c4d7132bdaf7befe018b))

### Other
- **deps-dev:** Bump mongodb-memory-server from 10.1.4 to 10.4.3 in the development group ([#34](https://github.com/xtr-dev/payload-tx/issues/34)) ([a631fee](https://github.com/xtr-dev/payload-tx/commit/a631fee334021ae86bf113a7c01b65575a556796))
- keep mongodb-memory-server on the oldest major the peer range allows ([#33](https://github.com/xtr-dev/payload-tx/issues/33)) ([9be5438](https://github.com/xtr-dev/payload-tx/commit/9be543883495b803ce53ca5e8f33d6eebfa4922a))
- **deps-dev:** Bump typescript from 5.7.3 to 5.9.3 in the development group across 1 directory ([#28](https://github.com/xtr-dev/payload-tx/issues/28)) ([8922485](https://github.com/xtr-dev/payload-tx/commit/8922485f803e1b758e180e8c8c24a27e005c00ee))
- **deps-dev:** move to vitest 5 and cross-env 10 ([#31](https://github.com/xtr-dev/payload-tx/issues/31)) ([dc5a9f5](https://github.com/xtr-dev/payload-tx/commit/dc5a9f583522f59568e89f08512b5af98ea2c9e1))
- **deps:** Bump the actions group across 1 directory with 4 updates ([#20](https://github.com/xtr-dev/payload-tx/issues/20)) ([7beddae](https://github.com/xtr-dev/payload-tx/commit/7beddaed828ec23d433beed9572edf702b1017aa))
- run CI on Node 22 and ignore majors that cannot land yet ([#27](https://github.com/xtr-dev/payload-tx/issues/27)) ([d4cd5ac](https://github.com/xtr-dev/payload-tx/commit/d4cd5ac554a07b98adab4532e6ae9a71dff4237f))
- **deps:** clear the audit findings on development dependencies ([#26](https://github.com/xtr-dev/payload-tx/issues/26)) ([3d1c701](https://github.com/xtr-dev/payload-tx/commit/3d1c7010f59c209fcf0d3869edf6bba1909de66f))
- limit the PR workflow's token permissions and add a Dependabot configuration ([#19](https://github.com/xtr-dev/payload-tx/issues/19)) ([69d6c14](https://github.com/xtr-dev/payload-tx/commit/69d6c14a3bb33057e819703ea8de236d2d18d37e))

## [0.2.2](https://github.com/xtr-dev/payload-tx/compare/v0.2.1...v0.2.2) - 2026-12-13

### Other
- fail the pack check when the tarball contains a declaration map ([#18](https://github.com/xtr-dev/payload-tx/issues/18)) ([43b6ab0](https://github.com/xtr-dev/payload-tx/commit/43b6ab0af938c14a3db35444c457c6e588dca74b))
- add knip and run it in CI ([#17](https://github.com/xtr-dev/payload-tx/issues/17)) ([4f57d95](https://github.com/xtr-dev/payload-tx/commit/4f57d9598c6c9c5664d62dc90cd61faa1ece12d6))
- fix the group claim and loose references in the README ([#16](https://github.com/xtr-dev/payload-tx/issues/16)) ([1b17713](https://github.com/xtr-dev/payload-tx/commit/1b17713e71d37999c822edeeb23a4bc151e54019))
- link the docs badge to plugins.xtr.dev ([#15](https://github.com/xtr-dev/payload-tx/issues/15)) ([2929cf9](https://github.com/xtr-dev/payload-tx/commit/2929cf95b665756ee4ee2b855abf15d7d1b05338))

## [0.2.1](https://github.com/xtr-dev/payload-tx/compare/v0.2.0...v0.2.1) - 2026-12-11

### Other
- name the package author xtr.dev ([#14](https://github.com/xtr-dev/payload-tx/issues/14)) ([11f501a](https://github.com/xtr-dev/payload-tx/commit/11f501ab3b389832e8ad9fadbd05610d280afe7d))
- add the MIT LICENSE file, copyright xtr.dev ([#13](https://github.com/xtr-dev/payload-tx/issues/13)) ([df05edb](https://github.com/xtr-dev/payload-tx/commit/df05edbb18ef1750c1c48de4453269c9ebda8c4e))
- title the README "Payload Transactions" ([#12](https://github.com/xtr-dev/payload-tx/issues/12)) ([23500c7](https://github.com/xtr-dev/payload-tx/commit/23500c7709edc280050e9b7d4d0371363dc02f20))
- add logo and badges to the README ([#11](https://github.com/xtr-dev/payload-tx/issues/11)) ([4e1a7d1](https://github.com/xtr-dev/payload-tx/commit/4e1a7d13e5b919bafa30f5cf8bce0bf5fffa707f))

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
