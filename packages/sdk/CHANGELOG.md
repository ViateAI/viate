# Changelog

## [2.2.0](https://github.com/ViateAI/viate/compare/sdk-v2.1.0...sdk-v2.2.0) (2026-12-26)


### Features

* **sdk,server,web:** bind channels by provider and plugin upstream identity ([244ab82](https://github.com/ViateAI/viate/commit/244ab82ac9e4fd76d29654fea78b53a0878ff82f))

## [2.1.0](https://github.com/ViateAI/viate/compare/sdk-v2.0.0...sdk-v2.1.0) (2026-12-21)


### Features

* **models:** declare model input capabilities ([cfb7ac4](https://github.com/ViateAI/viate/commit/cfb7ac4b2dc3f97a299b0743501f000117482a8d))
* pass connection settings to provider plugins ([5786505](https://github.com/ViateAI/viate/commit/57865056837ab8501d4dbb61cd1207778b5c155c))
* support native Google Interactions passthrough ([d19ee32](https://github.com/ViateAI/viate/commit/d19ee32150926e8f79a8ea6446f6c5f021c23219))


### Bug Fixes

* allowlist session and Codex sticky routing headers ([f22bd4c](https://github.com/ViateAI/viate/commit/f22bd4cce15276bb6676cb237911536e17f9f347))

## [2.0.0](https://github.com/ViateAI/viate/compare/sdk-v1.0.1...sdk-v2.0.0) (2026-11-23)


### ⚠ BREAKING CHANGES

* ProviderHandler.parseCredentials is removed from @viateai/sdk. Declare authMethods, or keep credentialsForm as the credentials fallback.

### Features

* add auth methods and remove parseCredentials ([ee417ea](https://github.com/ViateAI/viate/commit/ee417eaf0af8dba07989fa2fcf927594a52e0f5d))
* forward upstream Retry-After to clients ([93f4285](https://github.com/ViateAI/viate/commit/93f428565d7ad61b30a8a5e2acb90d3a8fe668b9))
* merge dev into main ([7a8195f](https://github.com/ViateAI/viate/commit/7a8195f5a4eccde68e4088cff99ee08beb860003))
