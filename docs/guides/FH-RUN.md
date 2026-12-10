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
npm run fh -- approver init --id <ad> [--sponsor <mevcut onaylayıcı>]
npm run fh -- approver list
npm run fh -- approver revoke --id <ad> --by <onaylayıcı>
npm run fh -- run decide <runId> --node <id> [--approve|--deny --by <onaylayıcı>]
npm run fh -- run resume <runId>
npm run fh -- run circuits [--reset <providerId>|--reset-all]
npm run fh -- run check <workflow> [--repo <yol>] [--offline]      # ön kontrol: model çağırmaz
npm run fh -- run export-patch <runId> [--out <dosya>]             # onaylanmış değişikliği patch olarak yazar
npm run fh -- run cleanup <runId> [--force]                        # worktree'yi kaldırır
npm run fh -- run verify <runId>                                   # çevrimdışı bütünlük denetimi
npm run fh -- run lineage <runId> [--json]                         # run'ın dijital izi (kim/ne/hangi model)
```

Gerçek bir proje için adım adım: [PILOT kılavuzu](PILOT.md).

| Seçenek | Anlam |
| --- | --- |
| `--provider mock\|openai-compatible` | Varsayılan `mock`: ağ yok, deterministik |
| `--base-url <url>` | `openai-compatible` için zorunlu |
| `--allow-remote-egress --by <onaylayıcı>` | `INTERNAL` verinin makine dışına çıkması için **imzalı override**: parolanı sorar; grant workflow'a ve veri sınıfına bağlıdır, 15 dk geçerlidir |
| `--db <yol>` | Varsayılan `.freehighlander/runtime/freehighlander.sqlite` (dashboard ile aynı) |
| `--json` | Sonucu JSON yazdır |

API anahtarı yalnızca ortam değişkeniyle verilir: `FH_PROVIDER_API_KEY`.
Çıkış kodu: `0` tamamlandı, `1` başarısız, `2` insan onayı bekliyor / bloke, `130` iptal edildi.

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

Desteklenen düğüm türleri: `MODEL`, `GATE`, `HUMAN`, `PARALLEL`, `AGGREGATE`. Diğer türler (`LOOP`, `DEBATE`, ...)
şimdilik **BLOCKED** olur ve nedeni raporlanır — sessizce geçilmez.

## Sağlayıcı türleri

`providers.<id>.type`:

| Tür | Kullanım | Anahtar |
| --- | --- | --- |
| `mock` | çevrimdışı demo/test (hata, karar ve JSON simülasyonu) | yok |
| `openai-compatible` | LM Studio, Ollama, vLLM, OpenRouter, LiteLLM, OpenAI… (`baseUrl` zorunlu) | isteğe bağlı |
| `gemini` | Google Gemini API (`baseUrl` isteğe bağlı) | **zorunlu** |
| `anthropic` | Anthropic Messages API (Claude), `baseUrl` ile proxy verilebilir | **zorunlu** |

Anahtar yalnızca ortam değişkeninden okunur: `FH_PROVIDER_API_KEY_<SAĞLAYICI_ID>` (büyük harf, harf/rakam dışı
karakterler `_`), yoksa `FH_PROVIDER_API_KEY`. Anahtar eksikse run başlamadan açık bir hata verilir. Barındırılan
sağlayıcılar (`baseUrl` yoksa ya da yerel olmayan bir uç) **uzak** sayılır: `INTERNAL` veri için egress onayı
(`--allow-remote-egress --by <onaylayıcı>`, imzalı override) gerekir, `SECRET` veri asla gönderilmez. Anthropic bağdaştırıcısı metin girdi/çıktı
içindir, çıktı üst sınırı `maxOutputTokens` (varsayılan 8192) ile verilir ve istek hataları (400/404/422)
`malformed_output` sayılır — yani fallback zincirini **ilerletmez**; kredi/kota bitmesi `quota_exhausted` olur.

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

## Bağımsızlık kuralı: üreten ≠ inceleyen

`output: verdict` veren bir düğüm, incelediği çıktıyı **üreten** düğümlerle aynı bağımsızlık grubunu
paylaşamaz; ihlal workflow **yüklenirken** reddedilir. Üreticiler: doğrudan MODEL öncülleri ve `output: changes`
yazan tüm atalar (planlayıcı gibi dolaylı düğümler dahil değildir — güçlü model hem planlayıp hem inceleyebilir).

- Grup varsayılanı `sağlayıcı/model`'dir; aynı modele iki ayrı binding bağlamak bağımsızlık **sağlamaz**.
  `bindings.<id>.independenceGroup` ile açıkça ayrı gruplar (ör. `dev-team` / `audit-team`) verilebilir.
- Fallback adayları da denetlenir: bir kesinti bağımsızlığı sessizce çökertemez.
- Tek model varsa (ör. pilot) kural **gerekçeyle** bırakılabilir ve kayıt altına alınır:
  `independence: { enforce: false, reason: "pilot: tek yerel model" }` — `run.started` olayında
  `independence: WAIVED` ve gerekçe görünür. Son onay yine imzalı insan kararıdır.

## Denetim: `verify` ve `lineage`

- **`fh run verify <runId>`** model çağırmadan ve hiçbir şeyi değiştirmeden bir run'ı denetler: workflow dosyası run'dan beri
  değişti mi (hash), artifact dosyalarının baytları kayıtlı hash'lerle uyuşuyor mu, durum içindeki çıktılar artifact'larla
  tutarlı mı, **imzalı insan kararları** şimdiki güven deposuna (iptaller dahil) ve tam kanıta karşı hâlâ doğrulanıyor mu,
  telemetri (`artifact.created`, `human.decision`) durumla uyuşuyor mu. Uyuşmazlık **ERROR** (çıkış kodu 1); eksik dosya/telemetri
  uyarıdır. Yani artifact'ı elle değiştirmek, kararı çevirmek ya da workflow'u sonradan düzenlemek yakalanır.
- **`fh run lineage <runId>`** run'ın dijital izini verir: her düğüm (tür, durum, hangi sağlayıcı/model, artifact hash'i,
  kim onayladı/reddetti, hangi düğümden sonra), varsa commit (dal + revizyon) ve bütçe özeti. `--json` makine okunur çıktıdır.
- Sınır: tam "yeniden oynatma" (replay) henüz yok; `verify` kaydın **tutarlılığını** kanıtlar, aynı çıktının yeniden üretilebileceğini
  değil (model çıktıları belirlenimli değildir).

## Sınırlı iyileştirme döngüsü (`LOOP`)

```yaml
nodes:
  - id: build
    kind: LOOP
    loop: { producer: coder, reviewer: reviewer, verify: test, maxIterations: 3 }   # 1-5
```

Üret → doğrula → incele → geri bildirimle düzelt:

1. `producer` rolü çıktıyı üretir (örn. ucuz/yerel model, `output: changes`).
2. `verify` varsa değişiklik **izole worktree'ye** uygulanır (her tur öncesi `git reset --hard` + `git clean -fd`; `node_modules`
   gibi ignore edilenler korunur) ve operatörün **kayıtlı** komutu çalışır; geçersiz değişiklik kümesi ya da başarısız/zaman aşımına
   uğrayan komut doğrulamayı geçmez.
3. `reviewer` varsa (bağımsız, `output: verdict`) yalnızca doğrulamayı geçen denemeyi inceler.
4. Her ikisi de geçerse düğüm **geçer** (çıktı = son deneme; sonraki `apply-changes` düğümü `from: <loop>` ile kullanabilir).
   Geçmezse test çıktısı / inceleyici gerekçeleri bir sonraki denemeye **güvenilmeyen veri** olarak (`<feedback …>`) verilir.
   Inceleyici `NEEDS_HUMAN` derse insana yükseltilir. `maxIterations` dolunca düğüm **başarısız** olur (anlamsal sonuç; fallback yok).
- Çıkış koşulu şarttır: `reviewer` ve/veya `verify`. `verify` için üretici rolün `output: changes` olması gerekir;
  `verify` kullanan döngü `PARALLEL` kapsamında olamaz. Üretici ve inceleyici bağımsız olmalıdır (muafiyet gerekçeli).
- Her model çağrısı ortak yoldan (bütçe, egress, devre kesici, onarım, telemetri) geçer; her tur `checkpoint.created`
  (`kind: loop-iteration`) olayı yazar. `memory` bu düğümde de kullanılabilir.
- Demo: `examples/workflows/refine-loop.yaml`.

## Ortak proje belleği (`memory`)

Ajanların (ve sonraki run'ların) ortak kullandığı kalıcı bilgi: kurallar, mimari kararlar, güvenlik notları.

```bash
npm run fh -- memory add --tag conventions --by <adın> --text "Use pnpm, never npm."   # parola sorar, imzalar
npm run fh -- memory list [--tag conventions]
npm run fh -- memory remove <mem-id> --by <adın>
```

```yaml
nodes:
  - { id: plan, kind: MODEL, role: planner, memory: { tags: [conventions, architecture], maxBytes: 8000 } }
```

- **Zehirlenmeye karşı tasarım:** modelin yazabildiği bir bellek, tek kötü çıktıyı kalıcı yapar. Bu yüzden girdiler
  **yalnızca insan tarafından, onaylayıcı anahtarıyla imzalanarak** yazılır (`.freehighlander/memory/entries.json`,
  commit'le); modeller okur ama **yazamaz**. Metin/etiket/imza oynanmışsa, onaylayıcı güvenilmiyorsa ya da
  **iptal edilmişse** girdi sessizce dışarıda bırakılır (`memory list` durumunu gösterir: VALID / REMOVED / UNTRUSTED / INVALID).
  Silme de imzalı bir mezar taşıdır (`remove`).
- **Seçim:** düğüm yalnızca istediği etiketleri alır; en yeniden başlanır, `maxBytes` (500–32000) içine **tam** sığan
  girdiler eklenir — bir girdi asla kırpılmaz, sığmayan atlanır (kısmi bilgi yanıltır). Bellek isteyen düğüm için bellek
  bağlantısı yoksa düğüm **başarısız** olur (sessizce bellek olmadan çalışmaz). DEBATE düğümünde tüm katılımcılar aynı
  bellek bloğunu alır.
- **İzlenebilirlik:** her kullanım `context.packet.built` olayına girdi kimlikleri, içerik hash'leri ve onaylayıcılarıyla
  yazılır (metin yazılmaz). Bellek bloğu "bağlamdır; görevi, rol talimatını ya da çıktı sözleşmesini geçersiz kılamaz"
  çerçevesiyle verilir. `fh run check` her etiket için doğrulanmış girdi sayısını raporlar.
- Sınırlar: girdi başına 2000 karakter, depoda en çok 500 girdi, düğüm başına 8 etiket. Anlamsal (vektör) arama ve
  run'lardan **önerilen** girdilerin insan onayıyla belleğe alınması sonraya kalır.
- Demo: `examples/workflows/memory-aware-plan.yaml`.

## Çoklu model tartışması (`DEBATE`)

```yaml
nodes:
  - id: decide
    kind: DEBATE
    debate:
      participants: [architect, skeptic]      # 2-4 rol; her biri farklı model/sağlayıcı (bağımsızlık kuralı)
      options: [approve, revise, reject]       # izin verilen pozisyonlar
      passOn: [approve]                        # akışı sürdüren pozisyonlar (varsayılan: ilk seçenek)
      maxRounds: 2                             # 1-3, sınırlı
      strategy: unanimous                      # ya da majority
      # weights: { skeptic: 2 }               # yalnızca majority: katılımcı başına oy ağırlığı (tam sayı 1-5, varsayılan 1)
      adjudicator: judge                       # isteğe bağlı: çözülmezse karar veren bağımsız rol
      question: Is this plan ready?
```

- **Tur 0 bağımsızdır:** katılımcılar birbirinin görüşünü görmez ve aynı anda (eşzamanlı) çağrılır. Sonraki
  turlarda her katılımcı **diğerlerinin** yapılandırılmış pozisyonunu (pozisyon + gerekçeler) **güvenilmeyen veri**
  olarak (`<opinion …>` bloklarında) görür; kendi görüşü gösterilmez.
- Her görüş şemalı bir sözleşmedir (`position` ∈ options, `reasons`, isteğe bağlı `confidence`); geçersizse bir kez
  onarılır, yine geçersizse düğüm başarısız olur. Her çağrı normal bütçe, egress, devre kesici ve fallback
  kurallarından geçer (debate dokunulmaz bir yol değildir).
- **İtiraz:** sonraki turlarda her katılımcıdan, kendi pozisyonuna karşı en güçlü argümanı adıyla yanıtlaması istenir. **Ağırlık:** `majority`de oylar `weights` ile ağırlıklandırılır; toplam ağırlığın yarısından fazlası gerekir, transkript ağırlıkları kaydeder.
- **Sonuç:** oybirliği → `CONSENSUS`. Turlar bitince oybirliği yoksa: `majority` ise salt çoğunluk → `MAJORITY`;
  sonra varsa `adjudicator` → `ADJUDICATED`; hâlâ çözülmediyse **insana yükseltilir** (`ESCALATED`, `HUMAN_REQUIRED`;
  insan tüm tartışma dökümünü görür ve imzalı kararı verir). Uzlaşma **tavsiye niteliğindedir, yetki vermez**.
- Uzlaşılan pozisyon `passOn` içindeyse düğüm geçer; dışındaysa **başarısız** olur (anlamsal sonuç, fallback yok).
  Çıktı, tüm görüşleri ve `snapshotHash`'i içeren bir döküm (transcript) artifact'ıdır.
- Katılımcılar (ve adjudicator) bağımsız grup olmalıdır; aksi halde workflow yüklenmez (gerekçeli muafiyet
  mümkün). Katılımcı rollerinin kendi `output`'u olmamalıdır (sözleşmeyi debate belirler).
- Demo: `examples/workflows/design-debate.yaml`.

## Çalışma alanı ve yan etkili düğümler (`COMMAND`)

Kod değişikliği ve test koşturma `COMMAND` düğümleriyle yapılır; hepsi **izole bir git worktree'sinde** çalışır,
asıl checkout'unuza dokunulmaz. Modelin çıktısı yalnızca doğrulanmış **veridir** (`output: changes`), komut
tanımlayamaz.

```yaml
roles:
  coder: { bindings: [coder-cheap], instructions: "...", output: { type: changes } }
nodes:
  - { id: code,  kind: MODEL,   role: coder }
  - { id: apply, kind: COMMAND, command: { action: apply-changes, from: code } }   # modelin dosyalarını worktree'ye yazar
  - { id: check, kind: COMMAND, command: { action: run, id: test, timeoutMs: 300000 } }   # operatörün kayıtlı komutu
  - { id: diff,  kind: COMMAND, command: { action: diff } }                          # değişiklik kanıtı + bütçe denetimi
  - { id: review, kind: MODEL,  role: reviewer }                                     # diff'i inceler (output: verdict)
  - { id: approve, kind: HUMAN }                                                     # imzalı son onay
```

- **Komut kaydı:** `run` yalnızca `.freehighlander/commands.yaml` içindeki kimlikleri çalıştırabilir (sabit
  executable + argümanlar, **shell yok**, izinli ortam değişkenleri, zaman aşımı). Dosya CODEOWNERS ile
  korunur; workflow ya da model komut ekleyemez/değiştiremez. `change_budget` (izinli/yasaklı yol önekleri, dosya
  ve satır sınırları) `diff` düğümünde denetlenir; ihlal ya da boş diff düğümü **başarısız** yapar.
- **Hedef repo:** `--repo <yol>` (varsayılan: bu repo) HEAD'inde detached worktree açılır; kayıt dosyası
  `--commands <dosya>` ile değiştirilebilir. Worktree yolu çıktı özetindedir; incelemek için
  `git -C <worktree> diff HEAD`.
- **Devam (resume):** worktree referansı `state.json` içinde saklanır; `resume` aynı worktree'ye yeniden bağlanır.
- **Commit (isteğe bağlı, kapılı):** `{ action: commit, message: "...", branchPrefix: fh/run }` yalnızca bir `HUMAN`
  onay düğümü ve bir `diff` düğümünden **sonra** tanımlanabilir (yükleme anında denetlenir) ve çalışması için
  operatörün **`GIT_WRITE` yetkisi aktif** olmalıdır (varsayılan DENY; `npm run authority:start` arayüzünden
  tam insan onayıyla açılır; durum `.freehighlander/runtime/authority-capabilities.json`). Yetki kapalıysa düğüm
  başarısız olur ve hiçbir şey yazılmaz. Commit hedef repoda **yerel bir dala** (`<prefix>/<run>`) yazılır, hook'lar
  kapalıdır, yalnızca diff'teki yollar stage edilir, mesaj workflow'dandır (model çıktısından değil),
  yazar kimliği `commands.yaml` içindeki `git_author`'dandır. **Push yoktur.** Demo: `code-change-commit.yaml`.
- `COMMAND` düğümleri `PARALLEL` kapsamında kullanılamaz.
- Güvenlik modeli ve sınırlar (komutlar sizin yetkinizle çalışır, OS düzeyinde izolasyon yok):
  [WORKSPACE-EFFECTS](../security/WORKSPACE-EFFECTS.md). Demo: `examples/workflows/code-change-pipeline.yaml`.

## Bütçe, zaman aşımı ve iptal

```yaml
budget:
  warnAt: 0.8                      # sınırın %80'inde tek seferlik budget.warning
  run:   { maxModelCalls: 20, maxTokens: 200000, maxCostUsd: 2.5, maxWallClockMs: 1800000 }
  roles: { coder: { maxTokens: 120000 } }
  providers: { claude: { maxModelCalls: 15, maxTokens: 150000 } }   # paid provider capped separately
roles:
  planner: { model: x, instructions: "...", pricing: { inputPerMTokUsd: 3, outputPerMTokUsd: 15 }, timeoutMs: 120000 }
bindings:                          # binding'lerde de aynı `pricing` alanı
  coder-local: { provider: local, model: qwen, pricing: { inputPerMTokUsd: 0, outputPerMTokUsd: 0 } }
```

- **Kurallar** (`.freehighlander/budget-policy.yaml`): tükenen bütçe **asla PASS sayılmaz** — düğüm
  `budget_exhausted` ile başarısız olur, sonrası bloke olur; gerekli kanıt bütçe için kırpılmaz; yetki maliyet
  için düşürülmez; bütçe dolunca farklı modele "kaçılmaz" (fallback zinciri ilerlemez).
- **Atomik rezervasyon:** her model çağrısından önce sınırlar kontrol edilip tahmini girdi (≈3 karakter/token)
  aynı adımda rezerve edilir; paralel dallar aynı sayacı paylaşır, birlikte sınırı aşamaz. Çağrı sonrası gerçek
  kullanım işlenir; sağlayıcı arayüzünde çıktı üst sınırı olmadığı için tek bir çağrı **kendi çıktısı kadar**
  aşabilir ve bir sonraki çağrı reddedilir. Başarısız çağrı da çağrı sayısına yazılır.
- **Maliyet:** `maxCostUsd` kullanıldığında kapsamdaki her rol/binding için `pricing` **zorunludur** (yerel model
  için açık `0`); bilinmeyen fiyat = bilinmeyen harcama, workflow yüklenmez. Girdi/çıktı ayrımı yoksa en yüksek
  fiyat uygulanır.
- **Kalıcılık:** sayaç (token, maliyet, çağrı, geçen süre) `state.json` içinde saklanır; `resume` limitleri
  sıfırlayamaz. Duvar saati yalnızca çalışılan süreyi sayar.
- **Zaman aşımı:** her çağrı `min(rol timeoutMs, kalan duvar saati)` ile sınırlanır (varsayılan 120 sn).
- **Telemetri:** `budget.warning` / `budget.exhausted` (kapsam, birim, sınır, tüketim). Özet çıktısında
  `budget: calls=… tokens=… cost=$… elapsed=…` satırı vardır.
- **İptal:** Ctrl-C yeni düğüm başlatmayı durdurur, çalışanlar biter, run `CANCELLED` olur (çıkış kodu 130) ve
  `fh run resume <runId>` ile kaldığı yerden sürer; ikinci Ctrl-C zorla çıkar.
- **Sağlayıcı kapsamı:** `budget.providers.<id>` bir sağlayıcıyı (ör. ücretli Claude) run içinde ayrıca sınırlar;
  yerel model etkilenmez. `maxCostUsd` kullanılırsa o sağlayıcıdaki **her** binding `pricing` taşımalıdır.
- Sonraya kalanlar: proje-dönemi kapsamı (kalıcı, run'lar arası), bütçe aşımında insan onayıyla override, çıktı
  token üst sınırının sağlayıcıya iletilmesi.
- Demo: `examples/workflows/budgeted-pipeline.yaml`.

## Yapılandırılmış çıktı ve inceleme kararı (`output`)

Rol bazında model çıktısının biçimi sözleşmeyle belirlenir. Model çıktısı **güvenilmeyen veridir**:
tüm yanıt (ya da tek bir ```json bloğu) kesin olarak ayrıştırılır, kısıtlı bir JSON-Schema alt kümesine
göre doğrulanır; "ilk süslü parantezi bul" gibi sezgiler yoktur.

```yaml
roles:
  reviewer:
    bindings: [reviewer-strong]
    instructions: Review the change against the plan.
    output: { type: verdict, repairAttempts: 1 }      # text (varsayılan) | verdict | json
  extractor:
    model: local-coder
    instructions: List the touched files.
    output:
      type: json
      schema: { type: object, required: [files], properties: { files: { type: array, items: { type: string } } } }
```

- **`verdict`** yerleşik sözleşmedir: `{"verdict": "PASS" | "FAIL" | "NEEDS_HUMAN", "reasons": ["..."]}`.
  `PASS` devam eder. `FAIL` düğümü başarısız yapar, sonrası bloke olur — bu anlamsal bir sonuçtur,
  **fallback tetiklemez**. `NEEDS_HUMAN` run'ı insan kararına yükseltir; insan hem incelenen çıktıyı hem
  modelin kararını görür (`fh run decide`), onaylarsa run devam eder.
- **`json`** için şema alt kümesi: `type`, `properties`, `required`, `additionalProperties` (varsayılan
  `false`), `items`, `enum`, `minItems/maxItems`, `minLength/maxLength`, `minimum/maximum`. Desteklenmeyen
  anahtar (`pattern`, `$ref`, ...) workflow yüklenirken **reddedilir**.
- **Onarım:** geçersiz yanıtta aynı modele, yalnızca doğrulayıcının şikâyetleriyle (yollar ve kısıtlar,
  model metni asla yankılanmaz) en fazla `repairAttempts` (0–3, varsayılan 1) kez yeniden sorulur.
  Onarım sonuç avcılığı değildir ve fallback zincirini ilerletmez; kullanım (token) toplanır.
- Hâlâ geçersizse düğüm `malformed_output` ile başarısız olur (zincir ilerlemez).
- Çevrimdışı demo: `examples/workflows/code-review-verdict.yaml` (`mockVerdict: PASS|FAIL|NEEDS_HUMAN`).
- Artifact yazma hataları artık sağlayıcı hatası olarak değil, çalışma zamanı hatası olarak raporlanır.

## Paralel dallar (PARALLEL / AGGREGATE)

```yaml
nodes:
  - { id: fan-out, kind: PARALLEL, maxConcurrency: 2 }   # 1..16, varsayılan 4
  - { id: join, kind: AGGREGATE }
```

- `PARALLEL` bir **çatallanma işaretçisidir**: üst çıktıları değiştirmeden geçirir ve en az 2 çıkış dalı ister.
  Torunları (bir `AGGREGATE`'e kadar) eşzamanlı çalışabilir; aynı anda en fazla `maxConcurrency` dal koşar.
- `AGGREGATE` en az 2 giriş ister ve dal çıktılarını **düğüm kimliğine göre sıralı** birleştirir — tamamlanma
  sırasına göre değil; yani sonuç belirlenimcidir. Birleşik çıktı artifact olarak hash'lenir.
- Bir dal başarısız olursa kardeş dallar yine tamamlanır, ama `AGGREGATE` ve sonrası **BLOCKED** olur
  (kısmi sonuç sessizce birleştirilmez).
- Paralel kapsamın dışındaki düğümler her zaman tek tek çalışır ve dallarla çakışmaz.
- Dallar aynı sağlayıcı devre kesicisini ve egress politikasını paylaşır; HUMAN düğümü bir dalda da durdurur.
- Demo: `examples/workflows/parallel-review.yaml`.

## Devre kesici (circuit breaker) ve bekleme süresi

Her sağlayıcı için bir devre kesici çalışır ve durumu `.freehighlander/runtime/circuits.json` (0600)
içinde **run'lar arasında** saklanır:

```yaml
circuitBreaker: { failureThreshold: 3, openDurationMs: 60000 }   # varsayılanlar
```

- Art arda `failureThreshold` kadar **erişilebilirlik** hatasından sonra devre `OPEN` olur; sağlayıcı
  `openDurationMs` (ve varsa `Retry-After`) boyunca **hiç çağrılmaz**, zincirdeki sonraki adaya geçilir
  (`provider.unavailable` / `reason: CIRCUIT_OPEN`).
- Süre dolunca tek bir `HALF_OPEN` deneme yapılır; başarılıysa `CLOSED`, başarısızsa yeniden `OPEN`.
  Böylece birincil sağlayıcıya geri dönüş otomatik ve güvenlidir.
- Semantic/malformed hatalar devreyi **tetiklemez** (çekirdek ilke). Tüm adayların devresi açıksa düğüm
  model çağrılmadan `FAILED` olur.
- Telemetri: `provider.circuit.opened | half_opened | closed`.
- Operatör: `fh run circuits` durumu listeler; `--reset <id>` / `--reset-all` devreyi sıfırlar.
  Bozuk `circuits.json` sessizce sıfırlanmaz, hata verir (fail-closed).

## İnsan kararı ve devam (resume)

`HUMAN` düğümü run'ı durdurur (`HUMAN_REQUIRED`, çıkış kodu 2) ve durumu
`.freehighlander/runtime/runs/<runId>/state.json` dosyasına (0600) yazar.

```bash
npm run fh -- run decide <runId> --node approve                          # neyi onayladığını gör (karar yazmaz)
npm run fh -- run decide <runId> --node approve --approve --by <onaylayıcı>   # ya da --deny; parolanı sorar
npm run fh -- run resume <runId>                                         # kararı doğrular, kalan düğümleri çalıştırır
```

Güvenlik özellikleri:

- Onay isteği **tam bağlıdır**: workflow hash'i, çözülmüş binding planları, risk katmanı ve insanın
  incelediği üst düğüm çıktıları istek hash'ine girer (`createHumanApprovalRequest`).
- **Kanıt neyse onay odur:** karar, `HUMAN` düğümünün doğrudan öncüllerinin çıktılarına bağlanır; diff ve test sonucunu görmek
  istiyorsan onları `approve`'a doğrudan bağla (`{ from: diff, to: approve }`). `fh run check` eksik bağı uyarı olarak bildirir.
- Karar **imzalıdır** (Ed25519). Onaylayıcı anahtarı `fh approver init` ile oluşturulur: özel anahtar senin
  parolanla şifrelenir ve repo dışında durur; `decide` parolayı yalnızca etkileşimli terminalden alır.
  Güvenilen onaylayıcılar `.freehighlander/approvers.json` zincirindedir (ilk kayıt kök, sonrakiler mevcut bir
  onaylayıcı tarafından imzalanır). Ayrıntılar ve sınırlar: [APPROVAL-INTEGRITY](../security/APPROVAL-INTEGRITY.md).
- `resume` imzayı da doğrular: imzasız, sahte, güvenilmeyen ya da bayat karar reddedilir; güvenilen onaylayıcı
  yoksa hiçbir karar kabul edilmez.
- `resume` kararı yeniden doğrular: kanıt değiştiyse (bayat) ya da karar hash'i uyuşmuyorsa (sahte) karar
  **reddedilir**, düğüm `HUMAN_REQUIRED` kalır. Workflow dosyası değiştiyse `resume` reddedilir.
- `--deny` düğümü başarısız yapar, sonrası bloke olur. Telemetri: `human.required` → `human.decision`.
- Güven modeli yerel tek kullanıcılıdır; kurumsal kimlik ADR-0023 sınırının konusudur.

Demo: `examples/workflows/plan-human-gate.yaml`.

## Çıktılar

- `.freehighlander/runtime/events.jsonl` — telemetri (ham prompt/yanıt yok; yalnızca hash ve metrik)
- `.freehighlander/runtime/artifacts/<runId>/<nodeId>.md` — düğüm çıktıları (git'e girmez)
- `.freehighlander/runtime/freehighlander.sqlite` — dashboard/inspector'ın okuduğu indeks

## Bilinen sınırlar (sonraki adımlar)

- Paralellik yalnızca `PARALLEL` kapsamında (ve debate turlarında) ve tek süreç içindedir.
- `quota-aware-failover` (kalıcı fallback durumu / `ASK_BEFORE_RETURN` politikaları) henüz bağlı değil; geri dönüş devre kesicinin yarı-açık denemesiyle otomatiktir.
- `resume` yalnızca HUMAN kararı sonrası devamı kapsar; çökme sonrası düğüm-içi kurtarma (replay) yok.
- Lineage/replay entegrasyonu yok; artifact hash'leri telemetride tutulur.

## Subscription CLIs as providers (no API key)

Installed, logged-in tools (Codex, Claude Code, …) can serve as providers using their own subscription
login. A workflow declares `providers: { x: { type: cli, cli: <id> } }`; `<id>` must exist in the
operator-owned `.freehighlander/cli-providers.yaml` (executable name, fixed args, model flag, optional
output-file flag, env allowlist, locality). Workflows cannot pick executables, flags or environment.

- The prompt goes over stdin; the tool runs in an empty scratch directory with only the allowlisted env
  keys (default `PATH`, `HOME`), so it never sees the repository or harness secrets.
- Locality defaults to `REMOTE`, so data-policy egress rules apply exactly as for hosted APIs.
- Failures are classified (login expired → `auth_unavailable`, usage limit → `quota_exhausted`, …) and
  feed the same fallback/circuit-breaker logic. Use `model: default` to leave the tool's own model.
- The CLI call is a text-in/text-out model call; tools' own agent/edit features are disabled
  (`--sandbox read-only`, `-p`). Code changes still go through `changes` output + COMMAND nodes.
- API/Ollama providers remain freely mixable per role. Demo: `examples/workflows/subscription-cli.yaml`.
- Antigravity is supported through its `agy` CLI (see below).

### Antigravity (`agy`) and token overhead

`agy` is registered like the others (`cli: antigravity`); install it with Google's installer
(`curl -fsSL https://antigravity.google/cli/install.sh | bash`), run `agy` once to sign in, and headless
calls reuse that session. The prompt is sent over stdin as `stream-json` (argv would expose it to `ps`).
Every CLI provider reports **real** token usage (budgets count it). Fixed per-call overhead, measured:
Claude Code with tools/skills/MCP disabled ≈ 0.4k, Antigravity ≈ 10k, Codex ≈ 12–15k (more when it works
agentically). Prefer Claude Code for short planning/review calls and spend Codex/agy calls on substantial work.
Demos: `examples/workflows/subscription-duo.yaml`, `subscription-trio-debate.yaml`.

## Repository context for MODEL nodes (snapshot access)

By default a model never sees the repository: subscription CLIs run in an empty scratch directory. A MODEL
node can ask for a **read-only snapshot** instead:

```yaml
- { id: code, kind: MODEL, role: coder, repoContext: { paths: [src/index.ts, src/lib/], maxBytes: 65536 } }
```

- The **harness** reads the files (never the model), from the committed `HEAD` of `--repo`, so the revision is
  reproducible. It works for any provider, including offline / isolated / air-gapped models that cannot reach
  git or the network. Paths are plain repository-relative files, or directories ending in `/` (no globs, no `..`).
- Content is quoted as untrusted data. Binary, oversized, env/key files, `.git/`, `.freehighlander/`,
  `node_modules/`, `dist/` and anything matching a secret pattern are left out and reported as omitted.
- The **operator** decides who may receive it, in `.freehighlander/repo-access.yaml` (workflows cannot widen it):
  `providers.<id>.mode: none|snapshot`, key = cli registry id for `type: cli`, else the provider id. Default is
  `none`. A node fails closed unless every provider that could serve its role (fallbacks included) is allowed.
  Remote providers still need the signed egress override like any other data.
- Telemetry (`context.packet.built`, `kind: repo-snapshot`) records the revision and each file's hash and size,
  never the content. `fh run check` reports a provider that may not receive the context.

### `mode: worktree-read` (the provider's own read tools)

```yaml
- { id: plan, kind: MODEL, role: planner, repoContext: { mode: worktree-read, paths: [src/] } }
```

The provider's CLI runs with a **filtered, read-only export** of the committed tree as its working directory and
explores it with its own read tools (`paths` are only a "start here" hint). It never sees `.git`, cannot write,
run a shell/git or reach the network: the operator registers a read-only tool profile per CLI as
`worktree_read_args` in `.freehighlander/cli-providers.yaml` (Claude Code: `Read,Grep,Glob` only; Codex: its
read-only sandbox), and grants `providers.<id>.mode: worktree-read` in `repo-access.yaml` (implies `snapshot`).

- The export applies the same filters as snapshots (denied paths, env/key files, secret patterns, binaries, size
  caps `workspaceMax*`), is removed after the node, and its `treeHash` + file count are recorded in telemetry
  (`kind: repo-worktree`), so the exact tree a model could read is auditable.
- A provider without a `worktree_read_args` profile refuses the call; `fh run check` reports it before the run.

### `mode: worktree-write` (the provider edits a scratch copy)

```yaml
roles:
  coder: { bindings: [coder-codex], output: { type: changes } }
nodes:
  - { id: code, kind: MODEL, role: coder, repoContext: { mode: worktree-write, paths: [src/] } }
```

The same filtered export, but writable and thrown away afterwards. The CLI runs with a registered
`worktree_write_args` profile (Claude Code: `Read,Grep,Glob,Edit,Write`, no shell; Codex: `workspace-write`
sandbox with the network off). When the tool finishes, the harness collects the added/changed files and uses
**that** as the node's `changes` reply (the model's own text is ignored), so everything downstream is unchanged:
change budget, `apply-changes` in the isolated git worktree, registered tests, review, signed human approval.

- Requires `output: { type: changes }` on the role and `providers.<id>.mode: worktree-write` in
  `repo-access.yaml` (a stronger grant covers weaker requests). Set it with `fh repo-access set`.
- Collection fails closed: deletions, symlinks, binary/oversized files, secret-looking content, and any path
  the export withheld or that is denied (`.git/`, `.freehighlander/`, env/key files) are refused, as is an
  empty edit. Telemetry records `kind: repo-worktree-write` with the base revision and tree hash.
- Nothing is ever written to the real repository by this mode.

To retry **one node** instead of a whole role: `fh run reassign <runId> --node <node id> --reason "..."`. Only a
FAILED node can be retried; it keeps its bindings, and the nodes blocked behind it become runnable again.
Accepted outputs, human decisions and consumed budget stay as they were (a retry costs budget like any call).
The retry is recorded once in telemetry (`policy.decision`, `kind: NODE_RETRY`) when the run resumes.

### Starting, checking and measuring

- `fh run init --list` / `fh run init <template> [--out file]` copies a ready workflow (plan-review, human-gate,
  code-change, self-cli, debate, refine-loop) so you do not start from a blank file.
- `fh run check <workflow>` prints a `->` next step under each warning or error it knows a remedy for; `--json`
  carries them in `hints`.
- `fh run report <runId> [--json]` shows tokens, calls and time per node from the run's telemetry, with the
  biggest lever named (dominant node, output repairs, failed calls, worktree exploration).

### What an approval is bound to

A human approval is bound to the workflow hash, the resolved binding plans, the risk tier, the reviewed
outputs and — for workflows that use `repoContext` or `memory` — a `contextHash` over those per-node settings.
Widening a node's `paths` or memory tags after the run started makes `resume` refuse (`contextHash`) and any
earlier decision stale. Workflows without those settings keep exactly the request hash they always had.
The signed egress override is still bound to the workflow hash only; what a node may read is limited by
`repo-access.yaml` and the data policy, not by that override.

### Viewing repository access: `fh dashboard`

`fh dashboard` starts the read-only dashboard (default `127.0.0.1:4310`, `FREEHIGHLANDER_PORT` to change) with a
`/repo-access` page and `/api/repo-access` JSON: the effective per-provider modes, limits, and the signed change
log with its verification status. The dashboard cannot change anything; changes stay a signed CLI decision.

### Retrying a failed role

`fh run reassign <runId> --role <role> --reason "..."` without `--to` keeps the role's current bindings and only
makes its failed nodes (and the nodes blocked behind them) runnable again; then `fh run resume <runId>`.

### Changing repository access: `fh repo-access`

```
fh repo-access show
fh repo-access set codex worktree-read --by <approver> --reason "why this provider may read the repo"
fh repo-access log
```

`set` is a human decision: it edits `.freehighlander/repo-access.yaml` (comments kept), is signed with the
approver's key, and is appended to the hash-chained `.freehighlander/repo-access.audit.jsonl`. A tampered,
reordered or untrusted record is reported by `show`/`log` and blocks further `set` calls. Commit both files so
the change is reviewed. A GUI can call the same functions (`fh-repo-access.mjs`); it must not write the policy
file any other way.

## Handing a role to another model mid-run (`reassign`)

```bash
fh run reassign <runId> --role coder --to coder-local,coder-backup --reason "provider out of quota"
fh run resume <runId>
```

- The workflow declares the pool of `bindings`; a handover can only choose among them, and the whole workflow
  (including producer/reviewer independence) is re-validated with the new list, so an unsafe swap is refused.
- Only roles that have not produced accepted output can move: their FAILED nodes (and anything BLOCKED behind
  them) become runnable again. A role with a PASSED/RUNNING node, or any run with a pending or recorded human
  decision, is refused: finished work and approvals are never rewritten.
- The workflow hash does not change. The override is stored in the run state (`overrides`, with reason and
  time), applied again on every resume, and announced once as a `model.binding.changed` telemetry event.

## Project-period budget (across runs)

Per-run budgets stop one run; `.freehighlander/project-budget.yaml` (operator-owned; template:
`project-budget.example.yaml`) caps consumption **across runs in a rolling window** — handy for
subscription quotas. Every run appends its consumption to `.freehighlander/runtime/usage.jsonl`
(latest record per run wins; resume updates it). Before a run starts, each provider's remaining allowance
(keys: cli registry id for `type: cli`, else provider id) and the total are merged into the run's own
limits (the tighter wins); a used-up scope refuses the run before any model call. Override with
`--ignore-project-budget "<reason>"` (≥10 chars, recorded in the usage log). `fh run usage` shows
consumption against the limits. Resumed runs are not re-admitted.

### Relevance-ranked memory

A node's `memory:` request accepts `rank: relevance`: entries are ordered by lexical relevance to the
task (BM25-style term weighting, deterministic, no embeddings or network; a zero score never drops an
entry, it only ranks it last) before the byte budget is applied. Default `rank: recency` is unchanged.
