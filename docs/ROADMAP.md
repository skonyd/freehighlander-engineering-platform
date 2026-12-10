# Ana Yol Haritası

## Güncel öncelikler — 2026-12

Ürünün asıl amacı: **farklı LLM'leri rol bazında (planlama güçlü, kodlama ucuz/yerel, test ve son onay en güçlü) karışık kullanarak gerçek yazılım geliştirmek**; roller ve modeller istenince değiştirilebilir, açık ağırlıklı modeller de kullanılabilir. Sıralama bilinçlidir: önce Hedef 1, bitince Hedef 2, en sonda opsiyonel Kuika.

### Hedef 1 — Çoklu modelle gerçek yazılım geliştirme (pilot görevle)

```text
güçlü model: plan → ucuz/yerel model: kod değişikliği (izole worktree) → deterministik testler
   → güçlü model: yapılandırılmış inceleme kararı → insan: son onay
```

| # | İş paketi | Ağırlık | Durum | Tamamlanma |
| --- | --- | ---: | --- | ---: |
| 1.1 | Orkestrasyon çekirdeği: workflow DAG, rol/binding, fallback, devre kesici, PARALLEL/AGGREGATE, insan kararı + resume, telemetri (`fh run`) | 30 | Bitti; LOOP gerekmiyor | %90 |
| 1.2 | Sağlayıcı kapsamı: **abonelik CLI'ları (`type: cli` — Codex, Claude Code, Antigravity `agy`; gerçek token kullanımı okunur)**, OpenAI uyumlu (yerel/açık ağırlıklı dahil), Gemini ve doğal Anthropic (Claude) adaptörü CLI'da bağlı; doğal OpenAI adaptörü yok (OpenAI uyumlu uç kullanılır) | 5 | Bitti (anahtar yönetimi env ile) | %90 |
| 1.3 | Yapılandırılmış model çıktısı ve inceleme kararı (şema doğrulamalı PASS/FAIL/NEEDS_HUMAN + gerekçe, onarım) | 10 | Bitti (`output: verdict\|json`) | %100 |
| 1.4 | Bütçe (token/maliyet/çağrı/süre), düğüm zaman aşımı, iptal | 8 | Bitti (run + rol + sağlayıcı kapsamı). Proje-dönemi (run'lar arası, kayan pencere) bütçe + kayıtlı insan override'ı (`--ignore-project-budget`) ve `fh run usage` bitti | %100 |
| 1.5 | Yan etkili düğümler: izole worktree'de dosya düzenleme, deterministik komut/test, diff kanıtı — control-plane worktree/sandbox/değişiklik bütçesi üzerinden | 25 | Bitti: `COMMAND` apply-changes / run / diff / **GIT_WRITE kapılı yerel commit** (push yok). Kalan: OS düzeyinde izolasyon, yetki onayını run'ın tam revizyonuna bağlama | %90 |
| 1.6 | "Üreten ≠ inceleyen" bağımsızlık kuralının runner'da zorlanması (yükleme anında, fallback dahil; gerekçeli muafiyet) | 5 | Bitti | %100 |
| 1.7 | Onay bütünlüğü: parola korumalı Ed25519 imzalı karar + güven zinciri (ajan kendi çıktısını onaylayamaz) | 7 | Bitti; kök `git HEAD`'e sabitlenir, egress override'ı imzalı, onaylayıcı iptali var. Bütçe override'ı, donanım anahtarı sonraya | %100 |
| 1.8 | Pilot görev: gerçek bir repoda uçtan uca koşu + kılavuz | 10 | Hazırlık bitti (ön kontrol `fh run check`, pilot şablonu, kılavuz, `export-patch`/`cleanup`); gerçek koşu yapıldı: Claude Code planlar/inceler, Codex kodu yazar (abonelik CLI'ları, API anahtarsız), testler gerçek, imzalı onay + `verify` temiz. Kalan: gerçek bir proje reposunda koşu | %90 |

**Hedef 1 toplam: ≈ %90** — ağırlıklı ortalama (0,9×30 + 0,9×5 + 1,0×10 + 0,95×8 + 0,9×25 + 1,0×5 + 1,0×7 + 0,6×10 = 89,6 / 100). Bu bir efor tahminidir, takvim sözü değildir.

### Hedef 2 — Ortak veri ve ajanlar arası tartışma (Hedef 1 bitince)

Ajanlar farklı modellerle çalışırken ortak bağlamı kullanır, kendi aralarında tartışıp uzlaşır veya anlaşmazlığı güçlü modele / insana yükseltir.

| # | İş paketi | Ağırlık | Durum | Tamamlanma |
| --- | --- | ---: | --- | ---: |
| 2.1 | `DEBATE` düğümü: sınırlı tur, yapılandırılmış pozisyon/gerekçe, anlaşmazlık yükseltme (debate engine runner'a bağlı) | 30 | Bitti (bağımsız tur 0, güvenilmeyen-veri tur bağlamı, unanimous/majority/adjudicator, insana yükseltme). Ağırlıklı oy (`weights`) ve açık itiraz yönergesi bitti | %95 |
| 2.2 | Ortak bağlam / bellek: insan imzalı proje belleği (modeller okur, yazamaz), etiket/bütçe seçimi, hash'li izlenebilirlik, iptal/silme | 25 | Bitti. Sözcüksel ilgi sıralaması (`rank: relevance`, BM25 tarzı, ağsız) bitti; gömme tabanlı anlamsal arama ve run'lardan önerilen girdilerin insan onayıyla alınması sonraya | %92 |
| 2.3 | `LOOP` düğümü (bütçeye bağlı, sınırlı yineleme): üret → doğrula → incele → geri bildirimle düzelt | 10 | Bitti (1-5 tur, kayıtlı komut doğrulaması, bağımsız inceleyici, insana yükseltme) | %85 |
| 2.4 | Model quorum / uzlaşı politikası (ADR-0022) entegrasyonu | 15 | Debate stratejileri (majority/adjudicator) bağlı; ADR-0022 quorum politikası tam entegrasyon sonraya | %35 |
| 2.5 | Lineage/replay: karar → kanıt → kod → test zinciri sorgulanabilir | 20 | `fh run lineage` (dijital iz) ve `fh run verify` (çevrimdışı bütünlük denetimi) bitti. Çok-run'lı proje grafiği ve tam replay sonraya | %60 |

**Hedef 2 toplam: ≈ %73** — ağırlıklı ortalama (0,85×30 + 0,85×25 + 0,85×10 + 0,35×15 + 0,60×20 = 72,5 / 100). Hedef 1.3 ve 1.4 (yapılandırılmış çıktı, bütçe) Hedef 2'nin ön koşuludur.

### Sona bırakılanlar

- **FH-KUIKA** (opsiyonel ürünleştirme/Studio modülü, `apps/kuika`) — iki hedef tamamlandıktan sonra, opsiyonel olarak. Çekirdek ona bağımlı değildir.
- Kurumsal çok kiracılı kimlik, dağıtık scheduler: kapsam dışı (ADR-0023).


## Current status — 2026-09-25

Roadmap fazları tarihsel dependency sırasını gösterir; mevcut implementation durumu ayrıca aşağıda belirtilir.

| Phase | Scope | Current status |
| --- | --- | --- |
| 0 | Creator Marketplace reference acceptance | **COMPLETE** — #207 merged, #209 hardening merged, final accepted SHA recorded |
| 1 | FreeHighlander automation bootstrap | **COMPLETE** — FH-01A + FH-01B1 + FH-01B2 complete |
| 2 | V2.5 telemetry foundation | **COMPLETE** |
| 3 | SQLite + read-only dashboard | **COMPLETE; FH-04B Core Home .1–.9 COMPLETE** |
| 4 | Qwen shadow benchmark/offloading | **COMPLETE foundation** |
| 5 | Token/context/provider optimization | **COMPLETE foundation** |
| 6 | V3 architecture freeze | **COMPLETE** |
| 7 | V3 control plane | **COMPLETE through FH-19** |
| 8 | V2/V3 parity + authority cutover | **COMPLETE / FH-20 CUTOVER APPLIED** |
| 9 | SDLC modules | **FH-30A..FH-37A COMPLETE / FH-30B..FH-37B IMPLEMENTED + OPERATIONAL / DEFAULT DENY** |
| 10 | Authority-bearing full lifecycle | **OPERATIONAL AUTHORITY SUBSTRATE COMPLETE / CAPABILITIES DEFAULT DENY** |
| 10.5 | FH-KUIKA post-cutover runtime activation | **COMPLETE / CORE-GATED / DEFAULT DENY** |
| 11 | Optional Kuika-inspired productization module — FH-KUIKA | **PREPARATION COMPLETE THROUGH FH-KUIKA-09; activation slices remain Core capability/policy gated** |
| 12 | FH-KUIKA-10 enterprise collaboration submodule | **PRE-CUTOVER BOUNDARY COMPLETE — ADR-0023 / contract 1.11.0; live identity enforcement deferred** |

Current authority state remains:

```text
V2 reference = ACCEPTED
V2 compatibility authority = ENABLED
V3 authority = ENABLED
critical capabilities = DEFAULT DENY / NONE SELECTED
```

## Phase 0 — Creator Marketplace reference implementation

Completed:
- Creator Marketplace #207 merged at `e4707a3c4267db9d2aadd452782b91045b96724d`
- direct #209 hardening merged
- final accepted reference SHA `1a8e215b78a3a5008aae6aae36488b3273733b19`
- FreeHighlander FH-01B2 reconciliation merged in PR #237

**Exit:** final V2 reference is accepted evidence for FH-20.

## Phase 1 — FreeHighlander Automation Bootstrap

Completed:
- TypeScript monorepo
- FH-01A platform bootstrap
- FH-01B1 provisional V2 compatibility port
- local worker/provider contracts
- artifact/provenance/gate/test harness
- CI and telemetry foundations

Completed:
- FH-01B2 final accepted-V2 reconciliation after #207/#209.

## Phase 2 — V2.5 Telemetry Foundation — COMPLETE

Delivered append-only engineering events, model/gate/artifact/finding telemetry, usage/latency/failure metadata and durable JSONL history.

## Phase 3 — SQLite + Read-only Dashboard — COMPLETE

Delivered SQLite run/event/artifact read model, deterministic import/indexing, read-only management/dashboard surfaces and verified backup/restore/integrity hardening.

### FH-04B — Zero-Token Core Home extension

FH-04B is the completed Core UI extension to FH-04. It keeps the dashboard fully read-only while making it the default operational Home surface.

Key rule:

~~~text
Home render / refresh
        ↓
SQLite + deterministic read models
        ↓
NO LLM / NO ProviderAdapter / NO model quota
~~~

Delivered capabilities include current work, attention, approvals, structured errors, provider/quota/failover state, time-window token/cost usage, continuity/checkpoint status, findings, freshness semantics, progressive-disclosure UX and optional disabled-by-default deterministic GitHub PR/CI enrichment.

Detailed plan: [FH-04B Zero-Token Core Home](archive/planning/FH-04B-ZERO-TOKEN-CORE-HOME.md).

This work is independent of FH-KUIKA and is not blocked by FH-20 while it remains read-only.

## Phase 4 — Qwen Shadow Benchmark / Offloading — COMPLETE FOUNDATION

Delivered authority-neutral specialist shadow roles, benchmark reconciliation and promotion-candidate reporting. Automatic promotion remains forbidden.

## Phase 5 — Token / Context Optimization — COMPLETE FOUNDATION

Delivered context packets, token-budget preflight, safe cache/reuse identity and availability-only provider resilience.

## Phase 6 — V3 Architecture Freeze — COMPLETE

The frozen architecture contract is currently version **1.11.0**, including accepted V2 reconciliation (1.9.0), Full Auto delegable quorum semantics (1.10.0), and the authority-neutral single-tenant enterprise identity boundary (1.11.0).

## Phase 7 — V3 Control Plane — COMPLETE THROUGH FH-19

Provider adapters, logical roles, workflow DAG/state machine, debate/council, policy/human approval, artifact lineage, replay/recovery, management UI and V2/V3 shadow parity are implemented.

Authority is now `ENABLED` by the explicit FH-20 / ADR-0024 cutover.

## Phase 8 — V2/V3 Shadow Parity + Cutover

Completed:
- FH-19 parity framework
- FH-20 deterministic cutover-readiness evaluator
- FH-20 exact-bound cutover approval packet + read-only preview preparation (#414); no authority effect

Completed:
- final accepted V2 reference from Creator Marketplace #207/#209
- FH-01B2 exact delta reconciliation
- post-port parity/smoke against the final accepted SHA

Cutover completion:
- exact human approval: issue #420
- SYSTEM_POLICY = ALLOW from the canonical V3 cutover policy
- explicit V3 authority-promotion review: approved
- exact approved target: `57761b7b0257c234ad41314343a22dfd53668364`
- ADR-0024 / FH-20 state transition: applied

The readiness evaluator and exact-bound approval preview still cannot enable authority by themselves; the explicit reviewed cutover transition did so.

## Phase 9 — SDLC Modules

Authority-neutral preparation is complete:

1. FH-30A Planning
2. FH-31A Development
3. FH-32A Testing
4. FH-33A Security
5. FH-34A Release
6. FH-35A Operations
7. FH-36A Incident
8. FH-37A Project Knowledge Graph / Engineering Lineage

FH-30B..FH-37B implementation is complete and operational; runtime authority is never automatic and each authority-bearing side effect remains capability/policy gated.

## Pre-cutover hardening — COMPLETE THROUGH PROVIDER EGRESS PREPARATION

The repository also includes:
- executable data-policy and remote-egress enforcement;
- executable sandbox permission evaluation;
- retention/privacy dry-run lifecycle planning;
- verified SQLite backup/restore/integrity checks;
- FH-30A..FH-37A cross-module digital-thread integration;
- privacy-safe hardening telemetry;
- deterministic adversarial/fail-closed test matrices;
- workspace dependency-boundary enforcement;
- canonical npm lockfile + npm ci;
- immutable GitHub Action SHA and ubuntu-24.04 pinning;
- checkout credential isolation;
- bounded weekly Dependabot PRs for npm/GitHub Actions;
- reconciled sensitive-path CODEOWNERS;
- deterministic git-tracked high-confidence secret leakage gate;
- measured per-workspace Node 24 native line/branch/function coverage regression floors;
- control-plane contract tests, closing the final untested workspace so coverage inventory is 19/19;
- opaque SecretHandle + role/workflow/sandbox-gated EPHEMERAL injection planning, with persistence/remote-model egress forbidden and real backend adapters deferred;
- deterministic npm lockfile provenance/integrity validation, rejecting non-registry sources, missing sha512 integrity and install-script-bearing external packages;
- safe vulnerability disclosure guidance that treats normal issues in a public repository as public and prefers private vulnerability reporting/security advisories for sensitive details;
- deterministic clean-rebuild output manifests using relative paths, sizes and SHA-256 digests, rejecting symlinked/tracked/missing/extra/changed dist artifacts;
- monorepo accidental-publish enforcement requiring all 19 workspaces to remain private, version 0.0.0 and free of publishConfig/publish lifecycle hooks;
- internal @freehighlander/* dependency-confusion enforcement requiring every package identity to resolve as link=true to its exact local workspace path with exact 0.0.0 internal dependency specs;
- workspace package entrypoint integrity enforcement requiring runtime exports to resolve under dist/, type entrypoints to exist, and all targets to remain inside their workspace boundary;
- source-to-dist completeness enforcement requiring every compiled src/**/*.ts module to emit JavaScript, declaration and source-map artifacts under dist/;
- metadata-only privacy EXPORT/DELETE manifest planning derived from canonical retention policy, with raw owner scope hashed and export/deletion/AUDIT deletion authority disabled;
- fail-closed provider-egress preparation binding classification, canonical policy evaluation, redaction, deterministic sanitized-content hashing and metadata-only telemetry while provider invocation authority remains disabled.

## Phase 10 — Full lifecycle

The post-cutover authority substrate is complete under issue #423: durable capability state, exact human approval binding, localhost mutation API, live settings UI, execution enforcement, append-only audit, restart/revocation/audit-failure safety, shared capability registry and end-to-end acceptance are implemented.

Actual critical authority remains explicit and capability-scoped: all four critical capabilities still start `DENY`, no capability is selected or active by default, and every side effect must pass the control-plane execution gate.

The lifecycle target remains:

```text
IDEA
 ↓
REQUIREMENT
 ↓
ARCHITECTURE / ADR
 ↓
TASK
 ↓
CODE
 ↓
TEST
 ↓
SECURITY
 ↓
RELEASE
 ↓
PRODUCTION
 ↓
OBSERVABILITY
 ↓
INCIDENT
 └────────────→ REQUIREMENT / TEST / TASK
```

Control-plane mutation authority now exists as a fail-closed substrate, but production side effects remain unavailable unless the operator explicitly requests and approves the relevant capability and all current policy/revision/execution gates pass.

FH-KUIKA Workbench EXECUTE, connector runtime invocation and routine dispatch now use that same Core authority substrate. Runtime model failover is availability-only and semantic result shopping remains forbidden.


## Phase 11 — Optional FH-KUIKA Productization Module

Detailed plan: [FH-KUIKA module roadmap](../apps/kuika/docs/ROADMAP.md).

**Sıralama (2026-12):** bu faz bilinçli olarak en sona bırakılmıştır; önce Hedef 1 ve Hedef 2 (yukarıda).

FH-KUIKA is an optional module that exposes existing control-plane capabilities through a coherent Studio UX. Preparation is complete through FH-KUIKA-09; authority-bearing activation slices are now eligible post-FH-20 but remain capability/policy gated. Core runtime correctness must not depend on the presence of this module:

- FH-KUIKA-01 Studio shell + Explainable Operations Console
- FH-KUIKA-02 ASK / PLAN / EXECUTE / REVIEW Workbench
- FH-KUIKA-03 Engineering Blueprint Catalog
- FH-KUIKA-04 Visual Workflow Studio
- FH-KUIKA-05 Connector Hub / MCP Tool Manager
- FH-KUIKA-06 Role Marketplace + Engineering Solution Packs
- FH-KUIKA-07 Engineering Knowledge Vault / Lineage-RAG
- FH-KUIKA-08 Routines / Trigger Engine
- FH-KUIKA-09 Constraint-aware pre-call model/work router optimizer

Read-model, draft, validation, simulation and inspection surfaces remain safe to use. Any mutation-capable activation must respect explicit operator capability selection, role authority, sandbox/data policy and system-policy/human gates.

## Phase 12 — Enterprise collaboration boundary

FH-KUIKA-10 covers possible OIDC, teams, RBAC, organization policy and multi-user collaboration.

Its pre-cutover architecture boundary is complete under ADR-0023 and contract 1.11.0. The accepted direction preserves a single-tenant persistence boundary, separates product RBAC from workflow/system authority, defines migration and threat-model constraints, and keeps delegation metadata non-authoritative. Live OIDC/session enforcement, active delegation and any future multi-tenant persistence remain deferred to later reviewed activation work.
