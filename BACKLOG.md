# Backlog

Backlog, [PR Roadmap](docs/planning/PR-ROADMAP.md) ile birlikte okunmalıdır.

## Foundation

- [x] FH-00 Planning foundation ve doküman sözleşmesi
- [x] FH-01A Platform bootstrap — issue #15 / PR #17
- [x] FH-01B umbrella — issue #16
  - [x] FH-01B1 Provisional V2 compatibility, authority disabled — issue #18 / PR #21
  - [x] FH-01B2 Accepted V2 reconciliation + compatibility promotion — issue #19 / PR #237
- [x] FH-02 Telemetry event emitter / durable event history — issue #22 / PR #23
- [x] FH-03 SQLite run/event/artifact metadata store — issue #24 / PR #25
- [x] FH-04 Read-only metrics dashboard — issue #26 / PR #27
- [x] FH-04B Zero-Token Core Home Dashboard — .1–.9 complete; optional deterministic GitHub CI/PR enrichment included; detailed plan in `docs/planning/FH-04B-ZERO-TOKEN-CORE-HOME.md`

## Qwen / model economics

- [x] FH-05 Qwen specialist shadow roles — issue #29 / PR #30
- [x] FH-06 Benchmark reconciliation + role promotion reports — issue #31 / PR #32
- [x] FH-07 Token/context optimization — issue #11 / PR #33
- [x] FH-08 Provider health / quota / circuit-breaker telemetry — issue #36 / PR #37

## V3 control plane

- [x] FH-10 V3 architecture contract freeze — issue #38 / PR #39
- [x] FH-11 Provider adapter implementations + binding registry — issue #40 / PR #42
- [x] FH-12 Role registry + role packages — issue #43 / PR #44
- [x] FH-13 Workflow DAG + explicit state machine — issue #45 / PR #46
- [x] FH-14 Debate/council + disagreement escalation — issue #47 / PR #48
- [x] FH-15 Human approval + policy-as-code — issue #49 / PR #50
- [x] FH-16 Artifact lineage + hashes — issue #52 / PR #53
- [x] FH-17 Replay/simulation + crash recovery — issue #54 / PR #55
- [x] FH-18 UI control plane — issue #56 / PR #57
- [x] FH-19 V2/V3 shadow dual-run + parity — issue #58 / PR #59
- [x] FH-20 V3 authority cutover — applied to exact target `57761b7b0257c234ad41314343a22dfd53668364`; human approval #420; canonical SYSTEM_POLICY PR #419; ADR-0024
- [x] V3 authority operationalization — issue #423 / PRs #424–#435; durable state, approval binding, localhost API, GUI, execution enforcement, audit/safety lifecycle, capability registry, E2E acceptance and final reconciliation complete
- [x] B-lane execution completion — issue #436 / PRs #437–#447; FH-30B..FH-37B operational executors/evidence flows, E2E, GUI status and final reconciliation complete; capabilities remain default DENY

## Modules — pre-cutover preparation lane

- [x] FH-30A Planning — issue #69 / PR #70
- [x] FH-31A Development — issue #72 / PR #73
- [x] FH-32A Testing — issue #75 / PR #76
- [x] FH-33A Security — issue #78 / PR #79
- [x] FH-34A Release — issue #80 / PR #81
- [x] FH-35A Operations — issue #82 / PR #83
- [x] FH-36A Incident — issue #84 / PR #85
- [x] FH-37A Engineering Lineage / Knowledge Graph — issue #86 / PR #87

Activation lane **FH-30B..FH-37B** is implemented and operational through issue #436 / PRs #437–#447; runtime authority is still not auto-activated and every mutation remains operator-selection/policy gated.

## Pre-cutover hardening — independent of Creator Marketplace #207

- [x] Executable data-policy/redaction/provider-egress enforcement — issue #89 / PR #90
- [x] Executable sandbox permission evaluator — issue #91 / PR #92
- [x] Retention/privacy lifecycle — issue #93 / PR #94
- [x] SQLite backup/restore/integrity hardening — issue #95 / PR #96
- [x] FH-30A..FH-37A cross-module read-only integration — issue #97 / PR #99
- [x] Privacy-safe hardening observability — issue #100 / PR #101
- [x] Adversarial/property/fail-closed test expansion — issue #102 / PR #103
- [x] Architecture dependency-boundary enforcement — issue #105 / PR #106
- [x] Roadmap/state/documentation drift cleanup — issue #107 / PR #108

Umbrella: #88.

## Post-umbrella repository maintenance — independent of Creator Marketplace #207

- [x] Reproducible CI / npm lockfile / immutable Action SHA pinning — issue #109 / PR #110
- [x] Checkout credential isolation + bounded dependency-update hygiene — issue #111 / PR #112
- [x] Deterministic tracked-secret leakage gate — issue #114 / PR #117
- [x] Pinned GitHub Actions v7 current-main refresh — issue #118 / PR #119
- [x] Native Node per-workspace coverage regression gate — issue #120 / PR #121
- [x] Control-plane test/coverage gap closure (19/19 workspaces) — issue #122 / PR #123
- [x] Secret-handle + EPHEMERAL injection contract — issue #124 / PR #125
- [x] Lockfile provenance + integrity + install-script gate — issue #126 / PR #127
- [x] Private vulnerability reporting policy correction — issue #128 / PR #129
- [x] Deterministic clean-build output integrity gate — issue #130 / PR #131
- [x] Monorepo accidental-publish safety gate — issue #132 / PR #133
- [x] Internal workspace dependency-confusion gate — issue #134 / PR #135
- [x] Workspace package entrypoint integrity gate — issue #136 / PR #137
- [x] Source-to-dist build completeness gate — issue #138 / PR #139
- [x] Privacy export/delete manifest planning — issue #140 / PR #141
- [x] Provider-egress policy/redaction/telemetry preparation — issue #142 / PR #143

## Optional FH-KUIKA productization module — pre-cutover complete through FH-KUIKA-09

- [x] FH-KUIKA-01 Studio shell + Explainable Operations Console — P0 — .1–.5 complete
- [x] FH-KUIKA-02 ASK / PLAN / EXECUTE / REVIEW Workbench — P0 — .1–.5 complete; EXECUTE delegates through Core authority gates and remains default DENY
- [x] FH-KUIKA-03 Engineering Blueprint Catalog — P0 — .1–.6 complete pre-cutover
- [x] FH-KUIKA-04 Visual Workflow Studio — P0 — .1–.6 pre-cutover complete; canonical publish/execute activation remains Core-governed
- [x] FH-KUIKA-05 Connector Hub / MCP Tool Manager — P0 — .1–.6 complete; runtime invocation revalidates trusted permissions and Core capability at call time
- [x] FH-KUIKA-06 Role Marketplace + Engineering Solution Packs — P1 — .1–.5 complete pre-cutover
- [x] FH-KUIKA-07 Engineering Knowledge Vault / Lineage-RAG — P1 — .1–.6 complete pre-cutover
- [x] FH-KUIKA-08 Routines / Trigger Engine — P1 — .1–.5 complete; scheduler dispatch/retry are control-plane owned and recheck current authority
- [x] FH-KUIKA-09 Constraint-aware model/work router optimizer — P1 — .1–.5 complete; runtime failover is Core-governed and availability-only
- [x] FH-KUIKA-10 Enterprise collaboration / identity boundary — P2 — ADR-0023 + contract 1.11.0 + threat/data/migration boundary complete pre-cutover; live OIDC/session/RBAC enforcement and multi-tenant persistence deferred

Detailed decomposition and authority boundary: [FH-KUIKA module roadmap](apps/kuika/docs/ROADMAP.md).

- [x] FH-KUIKA post-cutover activation — issue #448 / PRs #449–#454 + final reconciliation; Workbench EXECUTE, connector runtime, routines and availability-only failover are Core-gated and operational while canonical capabilities remain default DENY.

## Current blocker

Creator Marketplace #207 is satisfied and FH-20 is applied. There is no remaining global FH-20 blocker; high-impact actions remain fail-closed behind explicit operator capability selection and normal SYSTEM_POLICY/human/currentness gates.

This does **not** invalidate or roll back the completed authority-neutral A-lane/hardening work.

## Runnable core slice and repository simplification (2026-12)

- [x] FH-KUIKA separated from the core into the optional `apps/kuika` workspace — PR #475
- [x] `fh run` vertical slice: workflow → egress policy → provider → gate → artifact → telemetry → SQLite (`packages/runner`, `docs/guides/FH-RUN.md`)
- [x] zod 4.6.7 (GHSA-mrhx-c7xc-m3w5), completed planning docs archived to `docs/archive/`, README quick start
- [x] `fh run`: provider/binding plans + availability-only fallback (offline demo: `plan-review-fallback.yaml`)
- [x] `fh run`: HUMAN decision (exact-binding approval request, stale/forged rejection) + resume
- [x] `fh run`: per-provider circuit breaker with persisted cooldown (`fh run circuits`)
- [x] `fh run`: PARALLEL/AGGREGATE bounded fan-out with deterministic join
- [ ] `fh run` next: LOOP/DEBATE nodes, lineage/replay
- [ ] Split oversized `apps/web` files (`read-model.ts`, `ui.ts`, `server.ts`)
- [ ] Consolidate near-duplicate packaging gates into one `check:packaging`

## Pilot 1.8 sonuçları ve sıradakiler (2026-12-10, dal `pilot/1.8`, draft PR #505)

Uçtan uca pilot koştu (Claude Code planlar/inceler, Codex yazar, gerçek testler, imzalı onay): `check:packaging` ve
`countFailingWorkspaces` değişiklikleri bu hatla üretildi. Bulgular ve kapananlar:

- [x] Kodlayıcı repoyu görmüyordu → `repoContext` (Faz A): harness, commit'li `HEAD`'den salt-okunur anlık görüntü verir;
      kimin alabileceğini `.freehighlander/repo-access.yaml` belirler (varsayılan `none`, yedekler dahil fail-closed).
- [x] İnceleyici test çıktısını görmüyordu → pilot workflow'una `test → review` kenarı eklendi.
- [x] Rol/model devri → `fh run reassign` (workflow hash'i değişmez, bağımsızlık yeniden doğrulanır, biten iş/onay yeniden yazılmaz).
- [x] Pilot komutları `commands.pilot.yaml`'a ayrıldı (varsayılan `commands.yaml` değişmedi).
- [ ] Faz B: CLI sağlayıcılar için `worktree-read` / `worktree-write` (kendi araçlarıyla izole worktree'yi okur/yazar; push yok).
- [ ] Faz C: ayarları arayüzden yönetme (yetki GUI'si üzerinden, insan onayı + audit; dashboard salt-okunur kalır).
- [ ] Hash kapsamı: `repoContext`/`memory` yolları workflow hash'ine girmiyor.
- [ ] Resume düşmüş düğümü yeniden denemiyor (yalnızca `reassign` ile sıfırlanıyor); `--retry <node>` düşünülebilir.
- [ ] Çok platformluluk (Windows/macOS): `.gitattributes` + `.editorconfig`, ortak süreç başlatma yardımcısı (`.cmd`/`.exe`),
      CI matrisi, Windows'ta düşen ~12 test. Önce Linux; bu ertelendi.
- [ ] `main`'e almadan önce demo onaylayıcı güven deposu commit'i (`.freehighlander/approvers.json`) dal dışında bırakılmalı.
- [ ] Hedef 1 ölçümü: aynı 5 görev, bu hat vs tek ajan (başarı oranı, token, süre).

## Hedef 1 — Çoklu modelle gerçek yazılım geliştirme (pilot) — ≈ %90

- [x] 1.1 Orkestrasyon çekirdeği (`fh run`)
- [x] 1.2 Sağlayıcılar: Gemini + doğal Anthropic adaptörü CLI'da bağlı (OpenAI için OpenAI uyumlu uç)
- [x] 1.3 Yapılandırılmış model çıktısı + inceleme kararı (şema doğrulamalı)
- [x] 1.4 Bütçe / zaman aşımı / iptal (run + rol kapsamı)
- [x] 1.5 COMMAND düğümleri: izole worktree'de apply-changes / kayıtlı komut / diff / GIT_WRITE kapılı yerel commit (OS izolasyonu açık)
- [x] 1.6 "Üreten ≠ inceleyen" bağımsızlık kuralı (yükleme anında, gerekçeli muafiyet)
- [x] 1.7 Onay bütünlüğü (parola korumalı imzalı karar + güven zinciri + kökün git HEAD'e sabitlenmesi; imzalı override/iptal sonraya)
- [~] 1.8 Pilot görev + kılavuz (hazırlık bitti: `fh run check`, `docs/guides/PILOT.md`, şablon; gerçek koşu operatörde)

## Hedef 2 — Ortak veri ve ajanlar arası tartışma (Hedef 1'den sonra) — ≈ %73

- [x] 2.1 DEBATE düğümü (bağımsız tur 0, unanimous/majority/adjudicator, insana yükseltme) - [x] 2.2 Ortak bağlam/bellek (insan imzalı proje belleği) - [ ] 2.3 LOOP (bitti) - [ ] 2.4 Model quorum - [ ] 2.5 Lineage/replay (verify + lineage bitti; tam replay açık)

FH-KUIKA bu iki hedeften sonra, opsiyonel olarak ele alınır.
- Faz B tamam (worktree-read), Faz C CLI tarafı tamam (`fh repo-access set/show/log`, imzalı + zincirli audit). Kalan: web arayüzünde ayar ekranı (`fh-repo-access.mjs` fonksiyonlarını çağırmalı), `worktree-write`.
- `repoContext`/`memory` ayarları artık `contextHash` ile run state'e bağlı; resume sırasında değişirse reddedilir (workflow hash'ine dahil edilmesi orchestration motorunu değiştireceği için ayrı bırakıldı).
- `--retry` yerine `fh run reassign <runId> --role <rol> --reason ...` (`--to` verilmezse mevcut binding'lerle yeniden dener) eklendi.
- Web: `fh dashboard` salt-okunur `/repo-access` sayfası eklendi (politika + doğrulanmış imzalı değişiklik günlüğü). Değiştirme yetkisi bilerek CLI'da (imza/parola); arayüzden yazma ancak bir yetki akışı tasarlanınca.
- `worktree-write` tamam (Codex/Claude kendi scratch kopyasında düzenler, harness değişen dosyaları `changes` olarak toplar). Gerçek koşuda Codex 3 dosya üretti, install+test geçti. Kalan: Windows/macOS profilleri, bütçe/token ölçümü (claude Read turları pahalı), benchmark.
- `main` için hazır kesim: dal `pilot/1.8-main-ready` (demo onaylayıcı güven kökü ve demo imzalı audit kaydı çıkarılmış, codex worktree-read). Birleştirme kullanıcı onayı bekliyor; PR açılmadı.
