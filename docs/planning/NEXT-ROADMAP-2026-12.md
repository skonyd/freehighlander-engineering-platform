# Sonraki yol haritası — 2026-12

Kapsam: pilot 1.8 sonrası **çekirdek sağlamlaştırma**, **kullanılabilirlik**, **mühendislik hijyeni** ve
**uzun vadeli yönler**. Platform (Windows/macOS) ve güvenlik/yönetişim başlıkları ayrı planlanır.

Bu bir efor sıralamasıdır, takvim sözü değildir. Boyutlar: S (≤ yarım gün), M (1-2 gün), L (3-5 gün), XL (> 1 hafta).
"Kota" = gerçek model çağrısı harcar; başlatmadan önce kullanıcı bilgilendirilir.

## Sıra ve bağımlılıklar

```text
Faz 0  Hijyen temeli (H1-H3)          ──► her şeyin ön koşulu: kırmızı yerel test olmasın
Faz 1  Çekirdek (C1-C4)               ──► ölçmeden iyileştirme yapılmaz: önce C1
Faz 2  Kullanılabilirlik (K1-K4)      ──► C3 (düğüm yeniden deneme) ve C4 (hash) bitince
Faz 3  Uzun vade (U1-U3)              ──► Faz 1'in benchmark sonuçları yön belirler
Kuika                                 ──► en sonda, çekirdek oturunca (değişmedi)
```

---

## Faz 0 — Mühendislik hijyeni (madde 5)

Amaç: yerel geliştirme yeşil olsun, değişiklikler ucuz ve güvenli ilerlesin.

| # | İş | Boyut | Kabul ölçütü |
| --- | --- | :-: | --- |
| H1 | **Satır sonu ve biçim sabitleme**: `.gitattributes` (`* text=auto eol=lf`), `.editorconfig`, Prettier `endOfLine: lf`; mevcut dosyalar tek commit'te normalize | S ✔ | Windows'ta `prettier --check` ve `git diff` sahte fark üretmiyor; `check:*` kapıları değişmeden geçiyor |
| H2 | **Windows'a özgü ~12 test düşüşü**: sebebe göre ayır — satır sonu (H1 çözer), izin bitleri/symlink (`skip` + gerekçe, `process.platform` koşulu), sahte shebang CLI testleri (Node tabanlı sahte araç ya da `.cmd` sarmalayıcı) | M ✔ | Windows'ta `npm test` yeşil ya da her atlama gerekçeli; Linux CI sayıları değişmez |
| H3 | **Coverage eşiği belgesi**: neden %98-100, hangi paket hangi eşikte, eşik düşürme politikası (`docs/testing/`) | S ✔ | Yeni katkıcı eşik hatasında ne yapacağını belgeden okuyabiliyor |
| H4 | **`run.ts` bölme** (≈1900 satır): düğüm türüne göre modüller — `run-model.ts` (callRole, repo context, memory), `run-command.ts`, `run-human.ts`, `run-loop.ts`; davranış değişmez | L | Mevcut testler aynen geçiyor; her dosya < 600 satır; coverage düşmüyor |
| H5 | **Kuika kararı**: park durumunu belgede netleştir; çekirdek Hedef 1/2 bitince yeniden değerlendirme kapısı | S | `ROADMAP.md`'de net "ne zaman geri dönülür" ölçütü |

Risk: H4 büyük diff üretir. Önce testleri sabitle (H2), sonra tek PR'da, davranışı değiştiren hiçbir şey karıştırmadan yap.

---

## Faz 1 — Çekirdek sağlamlaştırma (madde 1)

Amaç: sistemin değerini **ölç**, pahalı yerleri **küçült**, kırılgan yerleri **sağlamlaştır**.

| # | İş | Boyut | Kota | Kabul ölçütü |
| --- | --- | :-: | :-: | --- |
| C1 | **Benchmark**: 8-10 gerçek, küçük görev (düzeltme, test ekleme, refactor) × 3 mod: (a) tek Claude Code, (b) tek Codex, (c) FreeHighlander hattı. Ölçüler: doğruluk (testler geçti mi, insan puanı), toplam token, süre, insan müdahalesi sayısı. Görev ve tohumlar sabit, `docs/evaluation/` altında yeniden çalıştırılabilir | L ✔ (ilk koşu, docs/evaluation/benchmark) | **Evet** | Tekrarlanabilir betik + sonuç tablosu + "hat ne zaman kazanır/kaybeder" yorumu |
| C2 | **Token maliyeti**: (1) düğüm başına token raporu (`fh run usage` ayrıntısı), (2) `snapshot` ile `worktree-read` karşılaştırması, (3) Claude `Read` turlarını sınırlama (`--max-turns`, hedefli `paths`), (4) düğüm bazlı bütçe önerileri | M (kısmen: rapor ✔, 2-4 açık) | Az | Pilot görevi ≤ mevcut token'ın %60'ı; bütçe artırmadan tamamlanıyor |
| C3 | **Düğüm düzeyinde yeniden deneme**: `fh run retry <runId> --node <id>`; yalnızca o düğüm ve bloklu ardılları sıfırlanır; geçmiş yeniden yazılmaz (PASSED korunur); kayıt telemetriye | M ✔ | Yok | Düşen inceleme düğümü, plan ve kod yeniden çalışmadan tekrar denenebiliyor |
| C4 | **Hash kapsamı**: `repoContext` ve `memory` ayarlarını motorun workflow hash'ine dahil et (şu an yalnızca `contextHash` ile resume koruması var); onay isteği de bu hash'e bağlanır | M ✔ | Yok | Ayar değişince hem hash hem onay bağı değişiyor; eski koşular `contextHash` ile hâlâ okunabiliyor (geçiş notu) |
| C5 | **Gerçek proje koşusu** (1.8'in kalanı): kendi repomuz dışında, farklı dilde küçük bir repoda uçtan uca koşu | M | **Evet** | Kılavuza "kendi reponda ilk koşu" bölümü ve bulunan eksiklerin backlog'a işlenmesi |

Sıra: C3 → C4 (kota yok, hemen yapılabilir) → C2 → C1 → C5. C1, C2'den sonra yapılmalı ki ölçülen şey iyileştirilmiş hat olsun; ama ilk ham sonuç (C2'den önce) taban çizgisi olarak saklanır.

Risk: benchmark küçük örneklemle yanıltıcı olabilir; sonuçlar "kanıt" değil "ilk işaret" olarak raporlanır.

---

## Faz 2 — Kullanılabilirlik (madde 4)

Amaç: koşuyu **görmek**, rolleri **yönetmek** ve hataları **anlamak** kolay olsun.

| # | İş | Boyut | Kabul ölçütü |
| --- | --- | :-: | --- |
| K1 | **Run izleme ekranı** (`fh dashboard`): koşu listesi, düğüm durumları (DAG), her düğümün bütçe/token'ı, düşen düğümün nedeni, artifact ve diff bağlantıları; salt-okunur | L | Pilot koşusu baştan sona tarayıcıdan izlenebiliyor; yeni testler ve erişilebilirlik kontrolü |
| K2 | **Rol–model eşleme görünümü**: hangi rol hangi binding'de, geçmiş `reassign` kayıtları, politika izinleri (repo erişimi) tek sayfada. Değişiklik yine imzalı CLI ile (komutu panodan kopyalanabilir göster) | M | Bir rolün neden o modele gittiği ekrandan okunuyor |
| K3 | **`fh run check` iyileştirmesi**: her hata/uyarıya "şunu çalıştır" önerisi (ör. `fh repo-access set ...`), `--fix-hints`; sık hatalar için tek satır çözüm | M ✔ | En sık 10 hata için öneri var; testle sabitlenmiş |
| K4 | **Workflow şablonları**: `examples/workflows/` altında tek komutla kopyalanan şablonlar — küçük düzeltme (plan→kod→test→inceleme), yalnızca inceleme, tartışma (debate), tek model hızlı mod; `fh run init <şablon>` | M ✔ | Yeni kullanıcı 5 dakikada mock sağlayıcıyla ilk koşuyu yapıyor |
| K5 | **Arayüzden yazma (tasarım only)**: imzayı tarayıcıda atmanın güvenli yolu (yerel imzalayıcı süreci / donanım anahtarı) için karar kaydı `docs/decisions/`; uygulama bu fazda yapılmaz | S | Seçenekler, tehdit modeli ve öneri yazılı |

Bağımlılık: K1, C3'ten sonra (yeniden deneme eylemi ekranda anlamlı olsun). K5 güvenlik başlığıyla birlikte ele alınır.

Risk: arayüz işi sınırsız genişler. K1 "okuma" ile sınırlı; her yeni eylem ayrı karar kaydı ister.

---

## Faz 3 — Uzun vadeli yönler (madde 6)

Bunlar Faz 1 sonuçlarına göre yeniden önceliklendirilir. Her biri önce **tasarım notu**, sonra uygulama.

| # | Yön | İlk adım (tasarım çıktısı) | Boyut |
| --- | --- | --- | :-: |
| U1 | **Çoklu repo / çoklu proje**: proje başına bütçe ve politika, ortak sağlayıcı kotası, repo başına `repo-access` | Mevcut tek-repo varsayımlarının envanteri (`findRepoRoot`, state dizinleri, bütçe penceresi) ve geçiş planı | XL |
| U2 | **Maliyet ve kota panosu**: model/sağlayıcı başına gerçek harcama, abonelik kotası ve devre kesici durumu, uyarı eşikleri | Telemetride hangi alanların zaten olduğu (`usage`, `budget.*`) ve eksik alan listesi | L |
| U3 | **Kendini geliştirme döngüsü**: zamanlanmış görev "kendi kodunda küçük iyileştirme öner" → pilot hattı → insan onayı; asla otomatik birleştirme | Güvenlik çerçevesi: kapsam sınırı (yol önekleri), günlük bütçe, kapatma anahtarı, önerilerin PR olarak taslakta kalması | XL |
| U4 | **Tartışma ve ortak veri (Hedef 2) ile birleşme**: ajanlar arası ortak bellek ve uzlaşma, hat içinde isteğe bağlı debate düğümü | `ROADMAP.md` Hedef 2 ile çakışma ve kapsam eşleştirmesi | L |

Karar kapısı: U1-U3'e geçmeden önce C1 sonuçları "hat tek ajandan anlamlı biçimde daha iyi" demelidir. Aksi halde önce hattın kendisi iyileştirilir.

---

## Önerilen ilk 2 hafta

1. H1 → H2 → H3 (hijyen; kota yok).
2. C3 → C4 (çekirdek sağlamlık; kota yok).
3. C2 ölçümü için küçük kota kullanımı (kullanıcıya bildirilerek).
4. C1 benchmark taslağı (görev seti ve betik); koşuyu **kullanıcı onayıyla** başlat.
5. K3 ve K4 (düşük risk, yüksek fayda) paralel yürütülebilir.

## Ölçülebilir hedefler

| Gösterge | Bugün | Hedef |
| --- | --- | --- |
| Windows'ta yeşil test oranı | 12 test düşüyor | 0 (ya da gerekçeli atlama) |
| Pilot görev token'ı (inceleme dahil) | ≈ 320k (bütçe aşıldı) | ≤ 200k |
| Düşen düğümü yeniden deneme | rol bazlı sıfırlama | düğüm bazlı, geçmişi koruyarak |
| En büyük kaynak dosya | `run.ts` ≈ 1900 satır | < 600 satır/dosya |
| Yeni kullanıcı ilk koşusu | belge okuma gerektiriyor | `fh run init` ile ≤ 5 dk |

## Açık kararlar (kullanıcıya ait)

- Benchmark için ne kadar abonelik kotası harcanabilir ve hangi görevler kullanılsın.
- `main`'e birleştirme zamanı (`pilot/1.8-main-ready` hazır; ayrı onay).
- Gerçek onaylayıcı kimlikleri ve kimlerin imza yetkisi olacağı.
