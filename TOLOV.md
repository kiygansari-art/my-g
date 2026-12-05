# Click va Payme ulash

Ikkala usul ham kalit kiritilgandan keyin checkout'da o'zi paydo bo'ladi. Kalit bo'lmasa tugma ko'rinmaydi.
Hamma narsa Railway → Variables'da (`.env.example` ga qarang). `CURRENCY=UZS` va `PUBLIC_URL` albatta bo'lsin.

## Click
1. my.click.uz → Biznes kabinet → Xizmat (service) yarating. `service_id`, `merchant_id`, `secret_key` ni oling.
2. "Prepare URL" va "Complete URL" ikkalasiga ham: `https://DOMEN/api/pay/click`
3. Variables: `CLICK_SERVICE_ID`, `CLICK_MERCHANT_ID`, `CLICK_SECRET_KEY`.

## Payme
1. merchant.paycom.uz → Kassa yarating. Merchant ID va kalitni oling.
2. "Endpoint URL": `https://DOMEN/api/pay/payme`. Hisob maydoni (account) nomi: `order_id`.
3. Variables: `PAYME_MERCHANT_ID`, `PAYME_KEY`. Sinov uchun `PAYME_TEST=1` va `PAYME_TEST_KEY`.
4. Payme kabinetidagi "Sandbox" testlarini ishga tushiring, hammasi o'tgach production'ga o'ting.

## Oqim
Mijoz Click/Payme tanlaydi → buyurtma yaratiladi (to'lanmagan, adminga xabar BORMAYDI) → to'lov sahifasi →
to'lov muvaffaqiyatli bo'lsa adminga "💳 To'landi" xabari va Tasdiqlash/Rad etish tugmalari keladi →
keyin oshpaz/kuryer oqimi odatdagidek.

## Muhim
- To'lov qaytarish (refund) Click/Payme kabinetidan qilinadi. Payme qaytarsa buyurtma avtomatik "qaytarilgan" bo'ladi.
  Kuryer yo'lga chiqqan buyurtmada Payme qaytarishni rad etadi (-31007).
- Admin ko'rish: `/xodim.html#admin` → "To'lovlar".
- Fiskal chek (OFD) hozircha yo'q: soliq talabi bo'lsa Payme/Click'dagi fiskalizatsiyani yoqing yoki alohida so'rang.
- Haqiqiy pul bilan sinab ko'rishdan oldin sandbox/test rejimida tekshiring.
