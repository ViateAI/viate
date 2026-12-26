# Changelog

## [2.2.0](https://github.com/ViateAI/viate/compare/v2.1.0...v2.2.0) (2026-12-26)


### Features

* **plugin-manager:** support installing and updating plugins from git repositories ([2218ea6](https://github.com/ViateAI/viate/commit/2218ea6e1249096fd9dea588413ea88b7694a639))
* **sdk,server,web:** bind channels by provider and plugin upstream identity ([244ab82](https://github.com/ViateAI/viate/commit/244ab82ac9e4fd76d29654fea78b53a0878ff82f))
* **server,web:** add cumulative USD budgets for portal API keys ([98bdbd4](https://github.com/ViateAI/viate/commit/98bdbd4bccdb69f3633952f9dedd7924e1a9b656))
* **server,web:** add openai-embedding endpoint, synced model overrides, and vector log redaction ([3d524e8](https://github.com/ViateAI/viate/commit/3d524e82a83b2e6f207d070e6ea22d1852aade52))
* **server:** persist web sessions in SQLite across restarts ([da83abd](https://github.com/ViateAI/viate/commit/da83abd50d425cb7fa8582e5627c5c926ff66fef))


### Bug Fixes

* **server,web:** fix in-place OAuth reauth polling and stop invalid quota refresh ([c41bfae](https://github.com/ViateAI/viate/commit/c41bfae643850b1fe1cb8b5766af63930a0efba2))

## [2.1.0](https://github.com/ViateAI/viate/compare/v2.0.0...v2.1.0) (2026-12-21)


### Features

* add a portal API playground ([72e7e31](https://github.com/ViateAI/viate/commit/72e7e31a75abca591f516d34e55d9a5fb7a9c0e6))
* cap in-flight requests per published connection ([924636c](https://github.com/ViateAI/viate/commit/924636c143da42682accfb5fd5e5fcf36e757167))
* derive default plugin advertised endpoints from capabilities ([bb3fb1a](https://github.com/ViateAI/viate/commit/bb3fb1a626e89b3da1cd9515bdbc09b906027431))
* filter admin requests by user and show ledger cost ([bff3077](https://github.com/ViateAI/viate/commit/bff3077e49a75e6391802350830be609bc5b1bd5))
* **models:** declare model input capabilities ([cfb7ac4](https://github.com/ViateAI/viate/commit/cfb7ac4b2dc3f97a299b0743501f000117482a8d))
* pass connection settings to provider plugins ([5786505](https://github.com/ViateAI/viate/commit/57865056837ab8501d4dbb61cd1207778b5c155c))
* **plugins:** hot swap provider plugins without a restart ([acadc2e](https://github.com/ViateAI/viate/commit/acadc2ebd97d549e7f411ff9c1263dff07e1a1c4))
* route model aliases to configured targets ([dc3c8b1](https://github.com/ViateAI/viate/commit/dc3c8b1381e6bf4ee1d292284b89f94361024f91))
* separate request payload log retention ([4bf6f4c](https://github.com/ViateAI/viate/commit/4bf6f4c9ba62d45ea910cc5c0ddccc120c07c982))
* **server:** expose model aliases as standalone models ([dd591d5](https://github.com/ViateAI/viate/commit/dd591d51d1f1f0dd8cf5dd068e4dd43d6a7224df))
* share Portal and Admin Web sign-in ([28186d3](https://github.com/ViateAI/viate/commit/28186d35c19acf1a6acaa475867f00438a32e5b9))
* support native Google Interactions passthrough ([d19ee32](https://github.com/ViateAI/viate/commit/d19ee32150926e8f79a8ea6446f6c5f021c23219))
* **web:** show transient toasts and compact long cards ([5d21ab4](https://github.com/ViateAI/viate/commit/5d21ab49362f06ce27bad53c8cb3c189ffefff5c))
* **web:** support multi-select bulk enable and disable for models ([f8129a0](https://github.com/ViateAI/viate/commit/f8129a0f8e0fed4ea301fdc1834dc58272d755d7))


### Bug Fixes

* allowlist session and Codex sticky routing headers ([f22bd4c](https://github.com/ViateAI/viate/commit/f22bd4cce15276bb6676cb237911536e17f9f347))
* **channels:** allow deleting in-use channels with impact counts and inline errors ([e0b252d](https://github.com/ViateAI/viate/commit/e0b252db4568e0affbdc21298f1e9ae94f04a886))
* discard stale admin request pages after a filter change ([956bc7c](https://github.com/ViateAI/viate/commit/956bc7ccfbfad9761dfda7fa3e349ac76d7ff2ec))
* drop the no-user filter on admin requests ([c79881e](https://github.com/ViateAI/viate/commit/c79881efa745d4c9c076c1880718181da95c3f98))
* record aborted attempts and log request wait phases ([3a0948c](https://github.com/ViateAI/viate/commit/3a0948c10770638d1f3993f2c99ab82445285dbc))
* return 429 when a user hits the in-flight cap ([3f97da0](https://github.com/ViateAI/viate/commit/3f97da09f962395418b6539efec8ff3df04226ca))
* **web:** fill the workspace on wide screens ([ac48c97](https://github.com/ViateAI/viate/commit/ac48c970646fe67353417f296fac3ca26bab909a))

## [2.0.0](https://github.com/ViateAI/viate/compare/v1.0.1...v2.0.0) (2026-11-23)


### ⚠ BREAKING CHANGES

* ProviderHandler.parseCredentials is removed from @viateai/sdk. Declare authMethods, or keep credentialsForm as the credentials fallback.

### Features

* accept a pasted OAuth loopback callback ([d085da0](https://github.com/ViateAI/viate/commit/d085da0bf44523ed4aba134f2b7d2c8e7bd7f5fa))
* add a skill for pricing subscription usage at API list rates ([ca8dd40](https://github.com/ViateAI/viate/commit/ca8dd402191c67693fcde446ce46dbcd506a44c3))
* add an OAuth server and service API for bot clients ([5f349e1](https://github.com/ViateAI/viate/commit/5f349e1ed54d404979536d694cd8b716d67bb051))
* add auth methods and remove parseCredentials ([ee417ea](https://github.com/ViateAI/viate/commit/ee417eaf0af8dba07989fa2fcf927594a52e0f5d))
* add OIDC id tokens and JWKS ([c768cc0](https://github.com/ViateAI/viate/commit/c768cc07f4dd6aef0af877435f65071e630cf1ec))
* bill context tiers and page catalog prices ([c77e0c3](https://github.com/ViateAI/viate/commit/c77e0c30b097b7d85e5b8b4458e3dd02755018d8))
* let a client key read its owner's balance ([ab3d889](https://github.com/ViateAI/viate/commit/ab3d889430b041f4b52d899e1b4f455aab59bb18))
* merge dev into main ([7a8195f](https://github.com/ViateAI/viate/commit/7a8195f5a4eccde68e4088cff99ee08beb860003))
* refresh stale balances without blocking the page ([8bb0d3c](https://github.com/ViateAI/viate/commit/8bb0d3cab774bfb55880a3f8117d7a9da0f0ef94))
* reserve estimated cost and bill omitted usage ([ba08fdc](https://github.com/ViateAI/viate/commit/ba08fdc5a13e7864ebfb7a202d6c975327502c13))
* top up USD balance through an EPay gateway ([c4acd3b](https://github.com/ViateAI/viate/commit/c4acd3bd73910336651c989b6c729a465a699c9b))


### Bug Fixes

* bind client keys to users and tighten gateway limits ([5684177](https://github.com/ViateAI/viate/commit/5684177673903640926bc7860965ed490f3dab45))
* keep an auto-refresh error until that connection succeeds ([3d04e81](https://github.com/ViateAI/viate/commit/3d04e81a73614f1ff7eaf987c8f7a7ba9d2d43bf))

## [1.0.1](https://github.com/ViateAI/viate/compare/v1.0.0...v1.0.1) (2026-11-04)


### Bug Fixes

* deploy the server image without refetching metadata ([8906cc4](https://github.com/ViateAI/viate/commit/8906cc4e04f2fb26b2417e9a8e4aa4447d9c510e))

## 1.0.0 (2026-11-04)


### Features

* add a framework-agnostic plugin logger ([ee71c90](https://github.com/ViateAI/viate/commit/ee71c90d1d080333bef5c92adc5311d36b31ff91))
* add async video generation routes ([c5169cc](https://github.com/ViateAI/viate/commit/c5169ccd0c1bc10aaa227720e47f29babde8756f))
* add audio transcription and speech routes ([82b10ca](https://github.com/ViateAI/viate/commit/82b10ca92e2eac7395a32df88ca365d101f9629c))
* add channels that price and limit models ([fea85b8](https://github.com/ViateAI/viate/commit/fea85b8ba0449afb3d572159c981238b07072298))
* add custom models missing from the upstream catalog ([c2fc76a](https://github.com/ViateAI/viate/commit/c2fc76a705067dc85eb58bdbfd813999d37add51))
* add customer accounts, token balances, and a portal ([bea471a](https://github.com/ViateAI/viate/commit/bea471a115d0161786a71a494db7abdc1dd12a84))
* add English and Chinese UI copy ([aa970e9](https://github.com/ViateAI/viate/commit/aa970e984bc77e0030abeb9bb236aef26d1c7ac9))
* add image routes and filtered request statistics ([547e931](https://github.com/ViateAI/viate/commit/547e9318b8b520cf5f8d057fcbcb718c0ea9f353))
* add provider limits and manual model prices ([d6dc4b1](https://github.com/ViateAI/viate/commit/d6dc4b13abb33be4d198a724215404a2a0ee2eb5))
* add request logging, usage accounting, compaction routing, and OAuth UI ([bb9655a](https://github.com/ViateAI/viate/commit/bb9655af16b4efeedd93221849e9d81f918aeff9))
* add the gateway workspace ([8b8a9d1](https://github.com/ViateAI/viate/commit/8b8a9d1aaef7a22bd966c04018f178c84146515c))
* advertise chat and Responses on GET /v1/models ([e89585e](https://github.com/ViateAI/viate/commit/e89585e6356fb1169edf27a8a0bf10929e88908a))
* charge requests in USD and let customers limit models ([64c2e13](https://github.com/ViateAI/viate/commit/64c2e13a49ad4e99a8c026a873290b27f314e820))
* limit channels to an exact model list ([f4be944](https://github.com/ViateAI/viate/commit/f4be9443926592c87b72096cf9db54ec71307fe8))
* load plugins against the host SDK ([5437fa4](https://github.com/ViateAI/viate/commit/5437fa407489434eafbad8c22477bfe5626171c2))
* show each channel ratio on the portal ([7d65b36](https://github.com/ViateAI/viate/commit/7d65b3640843597fcf21e6e363f61dab5207d619))
* show granted models and call examples on the portal ([a105091](https://github.com/ViateAI/viate/commit/a105091e5dddf20eacc8be266e9967d2bcad14e8))
* show upstream subscription usage per connection ([62b49d8](https://github.com/ViateAI/viate/commit/62b49d8f4f8469d84b92721060472e1da99d62c0))
* split the portal into keys, activity, and account ([037a44e](https://github.com/ViateAI/viate/commit/037a44e787d0790cd421846acb6320085bc0749e))
* store endpoint types on each custom model ([dd57402](https://github.com/ViateAI/viate/commit/dd57402078b3f400eaae3bdf79bb2250dbcb4392))


### Bug Fixes

* accept a leading -- in viate commands ([5b9cf69](https://github.com/ViateAI/viate/commit/5b9cf698f4e16a0fddce10dfe3f8d31469571abe))
* bill cache-read tokens at the cache-read price ([b052860](https://github.com/ViateAI/viate/commit/b052860df11f5325def16bbe04558309dda37a74))
* build the SDK before typecheck and test ([8795aef](https://github.com/ViateAI/viate/commit/8795aeff1dedf72abc0ee0eab2b09a789175dc5f))
* keep SSE frames when redacting logged payloads ([0254044](https://github.com/ViateAI/viate/commit/0254044a580d95370b99c3c22f7d17089d3402bc))
* keep the admin model catalog usable for large inventories ([84b7489](https://github.com/ViateAI/viate/commit/84b7489e0d86b39d1efcb6739bc892fccdab107a))
* log the model id sent upstream ([4abde2e](https://github.com/ViateAI/viate/commit/4abde2e19a654cdbf21265a7e0f8682bc7432514))
* read Responses usage from nested response.completed frames ([d8061ee](https://github.com/ViateAI/viate/commit/d8061ee056c2df34cb452326b54ecca57b34d6c9))
* retry upstream 401 and 403 during failover ([a850de0](https://github.com/ViateAI/viate/commit/a850de037042a0ba447b00af92880ecd62eda9b9))
