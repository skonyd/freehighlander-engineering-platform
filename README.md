# FreeHighlander Engineering Platform

> Fikir aşamasından production operasyonuna kadar yazılım yaşam döngüsünü; değiştirilebilir LLM rolleri, deterministik kapılar, insan otoritesi ve tam mühendislik izlenebilirliği ile yöneten AI destekli engineering platformu.

## Hızlı başlangıç

Gereksinim: Node `24.21.x` (`.nvmrc`), npm `11.19.1`.

```bash
npm ci --ignore-scripts
npm run build

# 1) Çekirdek akışı çalıştır: workflow -> model -> kapı -> artifact -> telemetri (çevrimdışı, mock sağlayıcı)
npm run fh -- run examples/workflows/plan-review.yaml --task "Add a /health endpoint"

# 2) Run'ı incele
npm run inspect:run -- --run <runId>      # çıktıda runId ve tam komut yazar
npm run dashboard:start                    # salt-okunur dashboard, http://127.0.0.1:4310

# 3) Tüm doğrulama (CI ile aynı)
npm run verify
```

Gerçek bir modelle (OpenAI uyumlu uç nokta; yerel Qwen/LM Studio/Ollama dahil):

```bash
FH_PROVIDER_API_KEY=... npm run fh -- run <workflow> --task "..." \
  --provider openai-compatible --base-url http://127.0.0.1:1234/v1
```

Uzak (makine dışı) uç noktalar `INTERNAL` veri için varsayılan olarak **reddedilir**;
operatör bilinçli olarak `--allow-remote-egress --by <onaylayıcı>` verebilir (parola sorulur, imzalı override). `SECRET` veri uzağa hiç çıkmaz.
Ayrıntılar: [docs/guides/FH-RUN.md](docs/guides/FH-RUN.md). Gerçek bir projede çoklu modelle çalışmak için: [docs/guides/PILOT.md](docs/guides/PILOT.md).

## Repo yerleşimi

| Yol                  | Rol                                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `packages/*`         | Çekirdek kütüphaneler (contracts, orchestration, model-runtime, governance, telemetry, persistence, runner, SDLC modülleri) |
| `apps/web`           | Salt-okunur dashboard (çekirdek)                                                                                            |
| `apps/control-plane` | Yetki (authority) düzlemi ve mutasyon kapıları                                                                              |
| `apps/kuika`         | **Opsiyonel** FH-KUIKA ürünleştirme modülü; çekirdeğe bağımlı, çekirdek ona bağımlı değil — [README](apps/kuika/README.md)  |
| `examples/workflows` | Çalıştırılabilir örnek workflow'lar                                                                                         |
| `docs/`              | Mimari, ADR, güvenlik, yol haritası; biten planlar `docs/archive/` altında                                                  |

## Durum

Mevcut durumun tek kaynağı [`.freehighlander/state.yaml`](.freehighlander/state.yaml) ve onun okunabilir özeti [PROJECT_STATE.md](PROJECT_STATE.md)'dir; bu bölüm yalnızca özettir.

- FH-00, FH-01A ve FH-01B tamamlandı; V2 referansı kabul edildi (FH-01B2 final reconciliation).
- FH-02..FH-19 implementation hattı ve FH-20 tamamlandı: exact onaylı hedef için V3 authority aktive edildi.
- FH-30A..FH-37A authority-neutral SDLC preparation lane tamamlandı.
- FH-30B..FH-37B authority-bearing execution lane tamamlandı; hiçbir capability otomatik aktive edilmez.
- V3 authority operationalization (durable state, exact approval, localhost API, execution gate'leri, audit) tamamlandı.
- FH-KUIKA post-cutover runtime activation tamamlandı; modül artık `apps/kuika` altında opsiyoneldir.
- Hardening hattı (veri politikası, sandbox, retention, SQLite yedekleme, secret/dependency/publish kapıları, 21/21 workspace coverage) tamamlandı.
- Çalıştırılabilir dikey dilim: `fh run` (bkz. Hızlı başlangıç).

Current authority state:

```text
V2 reference = ACCEPTED
V2 compatibility authority = ENABLED
V3 authority = ENABLED
FH-20 cutover = APPLIED
approved target = 57761b7b0257c234ad41314343a22dfd53668364
critical capabilities = DEFAULT DENY / NONE SELECTED
FH-30B..FH-37B = IMPLEMENTED / OPERATIONAL / DEFAULT DENY
V3 authority operationalization = COMPLETE / DEFAULT DENY
FH-KUIKA runtime activation = COMPLETE / CORE-GATED / DEFAULT DENY
```

Accepted external reference:

- `skonyd/creator-marketplace#207` merged at `e4707a3c4267db9d2aadd452782b91045b96724d`
- direct hardening #209 produced final accepted reference `1a8e215b78a3a5008aae6aae36488b3273733b19`
- FreeHighlander FH-01B2 reconciliation merged in PR #237; full verify run `36159166117` passed.

## Delivery state

Completed/prepared:

1. TypeScript monorepo + accepted V2 compatibility
2. Telemetry + SQLite + read-only dashboard
3. Qwen/local shadow benchmark and model economics
4. Token/context/provider resilience
5. V3 architecture/control-plane foundation through FH-19
6. FH-20 deterministic cutover-readiness gate
7. FH-30A..FH-37A read-only/authority-neutral SDLC bounded contexts
8. Pre-cutover security/persistence/integration hardening
9. Reproducible CI + repository credential/dependency hygiene
10. Native Node test coverage regression enforcement (19/19 workspaces)
11. Opaque SecretHandle + EPHEMERAL injection governance contract
12. Deterministic lockfile provenance/integrity/install-script enforcement
13. Byte-for-byte deterministic clean-build output integrity
14. Monorepo accidental-publish safety (19/19 private pre-release workspaces)
15. Internal workspace dependency-confusion prevention
16. Workspace package entrypoint integrity enforcement
17. Source-to-dist build completeness enforcement
18. V3 authority operationalization: durable state, exact approval, localhost mutation API, GUI wiring, execution gates, audit/safety lifecycle, shared capability registry and E2E acceptance
19. FH-30B..FH-37B operational execution lane: Git/release/infra/remediation adapters, planning/testing/security/lineage authoritative flows, cross-module E2E and GUI status reconciliation
20. FH-KUIKA post-cutover activation: exact-bound Core execution bridge, Workbench EXECUTE, connector runtime revalidation, routine dispatch/retry gating, availability-only failover and cross-module E2E

Remaining authority-bearing sequence:

```text
FH-20 exact human approval + SYSTEM_POLICY ALLOW + promotion review = COMPLETE
        ↓
V3 authority = ENABLED
        ↓
FH-30B..FH-37B = IMPLEMENTED / OPERATIONAL; runtime authority remains separately policy/capability gated and DEFAULT DENY
```

Creator Marketplace #207 and FH-01B2 are complete and are no longer blockers.

## Resume / another machine

For a fresh clone/model:

> Repo'yu aç. AGENTS.md ve PROJECT_STATE.md'yi oku. 3'lü modda kaldığımız yerden devam et.

Canonical current-state files:

- `AGENTS.md`
- `.freehighlander/state.yaml`
- `PROJECT_STATE.md`
- `docs/state/RESUME-PROTOCOL.md`

## Documentation

Start from [docs/INDEX.md](docs/INDEX.md).

Important:

- [Roadmap](docs/ROADMAP.md)
- [PR Roadmap](docs/planning/PR-ROADMAP.md)
- [Backlog](BACKLOG.md)
- [V3 Architecture Contract](docs/architecture/V3-ARCHITECTURE-CONTRACT.md)
- [ADR Index](docs/decisions/README.md)
- [Lineage Schema](docs/architecture/LINEAGE-SCHEMA-v1.md)
- [Portable AI Engineering Repo Blueprint](docs/templates/PORTABLE-AI-ENGINEERING-REPO.md)

## Non-negotiable principles

- **LLM output is data, never authority.**
- Model identity does not grant authority.
- Producer cannot independently final-approve its own output.
- Unknown/unverifiable gate fails closed.
- Exact revision/evidence binding is required for authoritative artifacts.
- Fallback is for availability/budget-before-call routing, not semantic result shopping.
- CRITICAL/high-impact policy may require human approval.
- Workflow configurability cannot weaken system-policy invariants.
- Secrets/data egress are default-deny by policy.
- Telemetry/evals precede model-routing optimization.
