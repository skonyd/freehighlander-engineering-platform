# `fh run` — çalıştırılabilir dikey dilim

`fh run`, platformun çekirdek mantığını uçtan uca çalıştırır:

```text
workflow dosyası ─▶ doğrulama + hash (publishWorkflow)
        │
        ▼  her READY düğüm için (durum makinesi: PENDING→READY→RUNNING→PASSED/FAILED/BLOCKED/HUMAN_REQUIRED)
  MODEL düğümü ─▶ veri politikası / egress kontrolü ─▶ sağlayıcı çağrısı ─▶ çıktı hash'lenir, artifact yazılır
  GATE  düğümü ─▶ deterministik kontrol (nonEmpty | contains | regex)
  HUMAN düğümü ─▶ run durur (HUMAN_REQUIRED); hiçbir şey otomatik onaylanmaz
        │
        ▼
 telemetri (events.jsonl) ─▶ SQLite ─▶ inspect:run / dashboard
```

İlkeler (çekirdek sözleşmeden): **model çıktısı veridir, yetki değildir**; bilinmeyen/doğrulanamayan kapı
kapalı kalır (fail-closed); sağlayıcı hataları ham mesaj sızdırmadan sınıflandırılır.

## Komut

```bash
npm run fh -- run <workflow.yaml|json> --task "<metin>" [seçenekler]
```

| Seçenek | Anlam |
| --- | --- |
| `--provider mock\|openai-compatible` | Varsayılan `mock`: ağ yok, deterministik |
| `--base-url <url>` | `openai-compatible` için zorunlu |
| `--allow-remote-egress` | `INTERNAL` verinin makine dışına çıkması için operatör onayı |
| `--db <yol>` | Varsayılan `.freehighlander/runtime/freehighlander.sqlite` (dashboard ile aynı) |
| `--json` | Sonucu JSON yazdır |

API anahtarı yalnızca ortam değişkeniyle verilir: `FH_PROVIDER_API_KEY`.
Çıkış kodu: `0` tamamlandı, `1` başarısız, `2` insan onayı bekliyor / bloke.

## Workflow dosyası

```yaml
id: plan-review
version: 1.0.0
classification: INTERNAL        # PUBLIC | INTERNAL | CONFIDENTIAL | SECRET
roles:
  planner: { model: local-planner, instructions: "..." }
nodes:
  - { id: plan, kind: MODEL, role: planner }
  - { id: ok, kind: GATE, gate: { type: nonEmpty } }
edges:
  - { from: plan, to: ok }
```

Desteklenen düğüm türleri: `MODEL`, `GATE`, `HUMAN`. Diğer türler (`PARALLEL`, `LOOP`, `DEBATE`, ...)
şimdilik **BLOCKED** olur ve nedeni raporlanır — sessizce geçilmez.

## Sağlayıcı bağlamaları ve fallback

Roller doğrudan `model` yerine sıralı `bindings` listesi kullanabilir. Sağlayıcılar ve bağlamalar
aynı dosyada tanımlanır; çalıştırma başlamadan önce her rol için bir `BindingPlan` çözülür
(risk katmanı, yetenek ve bağımsızlık kontrolleri; plan hash'i `run.started` olayına yazılır).

```yaml
riskTier: NORMAL                 # NORMAL | HIGH | CRITICAL
providers:
  local:  { type: openai-compatible, baseUrl: http://127.0.0.1:1234/v1 }
  backup: { type: mock }         # mock + failWith: quota_exhausted => çevrimdışı fallback denemesi
bindings:
  planner-local:  { provider: local,  model: qwen }
  planner-backup: { provider: backup, model: small }
roles:
  planner: { bindings: [planner-local, planner-backup], instructions: "..." }
```

Kurallar (çekirdek ilkeden): fallback **yalnızca erişilebilirlik** hatalarında ilerler
(`quota_exhausted`, `rate_limited`, `auth_unavailable`, `provider_unavailable`, `transport_failure`).
`semantic_failure`, `malformed_output` ve bilinmeyen hatalar zinciri **ilerletmez** — farklı bir
modelden "daha iyi cevap" aranmaz. Egress politikası her aday için ayrı değerlendirilir; reddedilen
aday atlanır. API anahtarı: `FH_PROVIDER_API_KEY_<SAĞLAYICI_ID>` (yoksa `FH_PROVIDER_API_KEY`).
Provider/binding kimlikleri 3–128 karakter olmalıdır. Çevrimdışı demo:
`examples/workflows/plan-review-fallback.yaml`.

## Çıktılar

- `.freehighlander/runtime/events.jsonl` — telemetri (ham prompt/yanıt yok; yalnızca hash ve metrik)
- `.freehighlander/runtime/artifacts/<runId>/<nodeId>.md` — düğüm çıktıları (git'e girmez)
- `.freehighlander/runtime/freehighlander.sqlite` — dashboard/inspector'ın okuduğu indeks

## Bilinen sınırlar (sonraki adımlar)

- Düğümler sıralı çalışır; `PARALLEL`/`LOOP`/`DEBATE` yok.
- Devre kesici (circuit breaker) ve cooldown/geri dönüş (`quota-aware-failover`) henüz bağlı değil; fallback her düğümde sıfırdan denenir.
- Kesintiden sonra devam (resume) ve insan kararını işleme yok.
- Lineage/replay entegrasyonu yok; artifact hash'leri telemetride tutulur.
