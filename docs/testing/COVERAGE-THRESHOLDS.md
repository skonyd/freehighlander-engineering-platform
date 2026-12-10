# Coverage eşikleri

`npm run check:coverage` (yani `tools/project/check-coverage.mjs`) her **testi olan** workspace için Node'un
yerel kapsama ölçümünü çalıştırır ve `tools/project/coverage-baseline.json` içindeki alt sınırı zorlar.

## Nasıl çalışır

- Yöntem: `node --test --experimental-test-coverage --test-coverage-include=dist/**/*.js` — yani **derlenmiş**
  `dist/` çıktısı ölçülür; önce `npm run build` gerekir.
- Her workspace için `observed` (son ölçüm) ve `minimum` vardır. Kural: `minimum == floor(observed)`. Eşik
  elle "biraz gevşetilemez"; ölçülen değerle birlikte güncellenir.
- Test dizini olan workspace'in baseline kaydı **zorunludur**; testi olmayan workspace
  `explicitlyUntested` listesinde açıkça bulunmalıdır.
- Ölçüm Node **24.21.0**'a bağlıdır (`nodeVersion`). Başka sürümde birkaç satırlık fark çıkabilir; karar CI'a
  (Linux, `ubuntu-24.04`) aittir.

## Neden sıkı?

Çekirdek paketler (control-plane %100, runner ≈ %99) güvenlik kararlarını (politika, onay, bütçe, yetki) verir.
Kapsanmayan bir dal, bu kararların test edilmemiş bir yolu demektir. Eşik, "yeni kod testsiz girmesin"
kuralının mekanik karşılığıdır; UI/örnek paketlerde (web, kuika) bilinçli olarak daha düşüktür.

## Eşik hatasında ne yapılır

1. Hangi dosyanın hangi satırlarının kapsanmadığını çıktının tablosundan oku (`uncovered lines`).
2. **Önce test yaz.** Yeni davranışın hem olumlu hem reddedilen yolunu sına (ör. fail-closed dalı).
3. Satır gerçekten ulaşılamazsa kodu sadeleştir; `/* c8 ignore */` benzeri gizleme kullanma.
4. Eşiği **düşürme**. Kapsama arttıysa `observed` ve `minimum` değerlerini birlikte yükselt.
5. Yerelde sadece Windows'a özgü bir fark varsa (izin bitleri, symlink) yerel sonucu esas alma; Linux CI
   sonucu esastır.

## Yerelde hızlı ölçüm

```powershell
npm run build
node tools/project/check-coverage.mjs
# tek paket:
cd packages/runner; node --test --experimental-test-coverage --test-coverage-include="dist/**/*.js" test/*.test.mjs
```

## Platforma özgü testler

Testler Windows'ta da yeşil kalacak şekilde yazılır: sahte CLI araçları `node <script>` ile çalışır, test
depoları `core.autocrlf=false` ile açılır, Windows'ta ayrıcalık isteyen symlink adımları `EPERM` ile
atlanır (dizin bağlantıları için `junction` kullanılır), POSIX dosya modu ve Unix soketi gerektiren
kontroller `process.platform` ile korunur. Bir testi atlamak için gerekçe yaz.
