# Pilot kılavuzu — çoklu modelle gerçek bir yazılım görevi

Hedef: kendi bir reponda küçük, gerçek bir işi **güçlü model (plan + inceleme) → ucuz/yerel model (kod) →
gerçek test komutun → imzalı insan onayı** hattıyla yapmak. Hiçbir şey commit/push edilmez; sonucu patch olarak
sen uygularsın.

## 0. Önkoşullar

- Node `24.21.x`, bu repo klonlanmış ve `npm ci --ignore-scripts && npm run build` yapılmış.
- Üzerinde çalışacağın hedef repo (`--repo`) bir git deposu ve en az bir commit'i olmalı. Worktree **HEAD'den**
  açılır; commit'lenmemiş değişiklikler dahil olmaz.
- Bir yerel model sunucusu (LM Studio / Ollama / vLLM) **OpenAI uyumlu** uçla çalışıyor (ör.
  `http://127.0.0.1:1234/v1`) ve/veya barındırılan sağlayıcı anahtarların var.

## 1. Anahtarlar (yalnızca ortam değişkeni)

```bash
export FH_PROVIDER_API_KEY_CLAUDE=...     # providers.claude (anthropic)
export FH_PROVIDER_API_KEY_GEMINI=...     # providers.gemini (gemini), yedek inceleyici
```

Anahtarlar dosyaya, argümana ya da repoya yazılmaz. Adlandırma: `FH_PROVIDER_API_KEY_<SAĞLAYICI_ID>`.

## 2. Onaylayıcı kimliğin (bir kez)

```bash
npm run fh -- approver init --id <adın>    # parolanı iki kez sorar; anahtar repo dışında şifreli saklanır
git add .freehighlander/approvers.json && git commit -m "chore: add approver"   # güven deposunu commit'le
```

Parolayı kaybedersen onay veremezsin; yedeği (`~/.freehighlander/approvers/<adın>.json`) repodan ayrı tut.
Ayrıntı: [APPROVAL-INTEGRITY](../security/APPROVAL-INTEGRITY.md).

## 3. Gerçek test komutunu kaydet

`.freehighlander/commands.yaml` operatörün komut kaydıdır (workflow ya da model komut ekleyemez):

```yaml
commands:
  test: { executable: npm, args: [test] }        # pilotundaki gerçek komut
  typecheck: { executable: npm, args: [run, typecheck] }
inherited_env: [PATH, HOME]                       # komutun ihtiyaç duyduğu ortam değişkenleri
change_budget:
  allowedPathPrefixes: [src/, test/]              # modelin dokunabileceği yerler
  maxChangedFiles: 10
```

> Komutlar **senin yetkinle** çalışır (OS izolasyonu yok): güvenmediğin repo/model için `fh`'yi konteyner ya da VM
> içinde çalıştır. Ayrıntı: [WORKSPACE-EFFECTS](../security/WORKSPACE-EFFECTS.md).

## 4. Workflow'u uyarla ve ön kontrol et

`examples/workflows/pilot-multi-model.yaml` dosyasını kopyala; model adlarını erişebildiklerinle değiştir
(planlayıcı/inceleyici güçlü, kodlayıcı ucuz/yerel; **inceleyici kodlayıcıdan farklı model olmalı** — aksi halde
workflow yüklenmez). Sonra:

```bash
npm run fh -- run check my-workflow.yaml --repo /yol/hedef-repo            # sağlayıcı sağlığını da dener
npm run fh -- run check my-workflow.yaml --repo /yol/hedef-repo --offline  # ağa çıkmadan
```

`check` model çağırmaz, repoya dokunmaz; eksik anahtarı, reddedilen egress'i, kayıtsız komutu, git olmayan repoyu,
eksik onaylayıcıyı, açık devre kesiciyi ve bütçesizliği raporlar. Çıktı `check: OK` olana kadar düzelt.
Uzak sağlayıcılara `INTERNAL` veri göndermek için bilinçli olarak `--allow-remote-egress --by <adın>` ver (parolanı sorar, imzalı override olarak kaydedilir); `SECRET` hiç gitmez.

## 5. Çalıştır

```bash
npm run fh -- run my-workflow.yaml --repo /yol/hedef-repo --task "Kullanıcı listesine sayfalama ekle" --allow-remote-egress --by <adın> --by <adın>
```

Akış: plan → kod (yapılandırılmış değişiklik listesi) → izole worktree'ye uygula → testin → diff → güçlü modelin
`PASS/FAIL/NEEDS_HUMAN` kararı → senin onayın. Ctrl-C güvenli durdurur; `fh run resume <runId>` ile devam edilir.
Bütçe/zaman aşımı dolarsa düğüm başarısız olur (asla "geçti" sayılmaz).

## 6. İncele, onayla ya da reddet

> **Önemli:** insan kararı, `HUMAN` düğümünün **doğrudan öncüllerinin** çıktılarına bağlanır. Workflow'unda `approve`
> yalnızca `review`'den besleniyorsa, ekranda diff ve test sonucu değil yalnızca modelin özeti görünür. Şablondaki
> gibi `diff → approve` ve `test → approve` kenarlarını ekle; `fh run check` eksikse uyarır.

```bash
npm run fh -- run decide <runId> --node approve                              # diff + modelin kararını gör
npm run fh -- run decide <runId> --node approve --approve --by <adın>        # parolanı sorar (ya da --deny)
npm run fh -- run resume <runId>
```

Worktree'yi kendin de incele: çıktıdaki `git -C <worktree> diff HEAD`. Dashboard: `npm run dashboard:start`;
ayrıntılı iz: `npm run inspect:run -- --run <runId>`.

## 7. Sonucu repona al

```bash
npm run fh -- run export-patch <runId>            # yalnızca TÜM düğümler (onay dahil) geçtiyse patch üretir
git -C /yol/hedef-repo apply --check .../change.patch && git -C /yol/hedef-repo apply .../change.patch
npm run fh -- run cleanup <runId>                 # worktree'yi kaldırır
```

Patch'i commit etmek senin kararındır. İstersen workflow'a kapılı `commit` düğümü ekleyebilirsin
(`examples/workflows/code-change-commit.yaml`): `GIT_WRITE` yetkisini bilinçli olarak açman ve `git_author`
tanımlaman gerekir; sonuç yerel bir dala yazılır, push edilmez.

## Sorun giderme

| Belirti | Neden / çözüm |
| --- | --- |
| `needs an API key: set FH_PROVIDER_API_KEY_…` | Anahtar ortam değişkeni eksik (`check` hangisini söyler). |
| `egress denied …` | `INTERNAL` veri uzak sağlayıcıya çıkıyor; `--allow-remote-egress --by <adın>` ile imzalı olarak onayla ya da yerel model kullan. |
| `reviewer node … is not independent from producer …` | İnceleyici ile kodlayıcı aynı model/grup; farklı model seç ya da gerekçeli `independence` muafiyeti ver. |
| `invalid change set` | Model şemaya uymadı/yasak yol önerdi; `repairAttempts`'i artır ya da daha güçlü model kullan. |
| `change budget violated` | Değişiklik `commands.yaml` sınırlarını aştı (yol/dosya/satır). |
| `circuit open` | Sağlayıcı art arda erişilemedi; `fh run circuits` ile bak, bekleme süresi dolunca otomatik denenir. |
| `human decision rejected: …` | İmza/kanıt uyuşmuyor (kanıt değişti ya da güvenilmeyen onaylayıcı); `decide`'ı yeniden çalıştır. |

## Pilot sonrası

Neyin işe yaradığını/yaramadığını not et: hangi model rollerde yetersiz kaldı, kaç onarım gerekti, bütçe yeterli
miydi, inceleyici yanlış PASS verdi mi. Bu, Hedef 2 (ortak bağlam ve tartışma) için girdi olacak.
