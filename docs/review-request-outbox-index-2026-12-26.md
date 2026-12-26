# בקשת סקירה — אינדקס outbox, הגנת pool, ובדיקות OUTBOX_SNAPSHOT_FAST (26.12.2026)

ענף: `feature/fast-pg-tests` (מ-`origin/master` = `bbe339d`). **לא נדחף ולא נפרס.** הלקוחה הגדולה (שרה לוי) בקמפיין חי: אין פריסה לפני סיומו.

## מה השתנה
1. `src/outboxIndex.ts` (חדש) + `src/storage.ts`: אינדקסים בזיכרון על מערך ה-outbox במקום סריקה מלאה בכל פעולה (id, idempotencyKey, wamid, שורות פתוחות לפי סדר מערך). חיפוש תמיד מחזיר את השורה **הראשונה** בסדר המערך (כמו `Array.find`). מתעדכן מיידית ב-`markOpen`/`noteMessage`, בונה מחדש אחרי החלפת מערך/התקצרות, ובכל 30 שניות כרשת ביטחון.
   - `getOutboxHeads`, `claimOutboxMessage`, `hasOutstandingOutboxForRecipient`: עובדים על השורות הפתוחות בלבד.
   - `applyMetaStatus` (ענף לא מתויג) ו-`recordOutboxDelivery`: חיפוש wamid דרך האינדקס.
2. `src/database.ts` + `adminServer.ts`: `pool.on('error')` ו-`client.on('error')` (ללא handler, ניתוק חיבור PostgreSQL הרג את התהליך; שוחזר בדגל כבוי).
3. בדיקות/כלים: `scripts/test-outbox-index-differential.js`, `test-outbox-fast-pg-*.js`, `test-outbox-scan-equivalence.js`, `repro-pg-connection-drop-uncaught.js`, `measure-outbox-scaling.js`, `lib/fastpg-dist-variants.js`.
**לא שונה:** הדגל `OUTBOX_SNAPSHOT_FAST` (נשאר כבוי, לא מדליקים).

## תוצאות
- שקילות מול הקוד המקורי (git HEAD, בנוי בתיקיית temp): 60×2,500 ו-40×2,000 פעולות אקראיות (תיקו ב-`createdAt`, wamid כפולים, מזהים לא קיימים, קפיצות שעון מעל רשת הביטחון) — כל תוצאה וכל שורה סופית זהות. עם `--break` (פגיעה בכוונה באינדקס) הבדיקה נכשלת.
- עקומת עלות (`measure-outbox-scaling.js`, ללא כתיבה לדיסק): ב-40,000 שורות `claim` 34ms→0.5ms, `getPending` 18ms→0.5ms, `getOutboxMessage` 1.5→0.002ms, webhook סטטוס מוכר 1.25→0.003ms; שטוח בין 5k ל-40k.
- PostgreSQL אמיתי (`test-outbox-fast-pg-suite.js`): כשלי COMMIT (rollback / ניתוק חיבור / commit שהתשובה אבדה), kill -9 לפני/אחרי commit, restart; 10 ריצות רצופות עברו לפני שינוי האינדקס ו-3 אחריו; על בנייה שבה המסלול המהיר מנוטרל — נכשל כנדרש.
- הרצת סקריפטי בדיקה קיימים על המקור מול הנוכחי: אותן תוצאות. כ-10 נכשלים זהה בשניהם (סביבת DB מקומית חסרה טבלאות), לא נחקרו.

## מה לבדוק (בבקשה, ביקורת ביקורתית)
1. **נכונות האינדקס:** האם יש מסלול שמשנה `status` ל-לא-סופי, או מקצה wamid/`providerMessageId`, בלי לקרוא ל-`markOpen`/`noteMessage` (אנחנו מסתמכים על רשת הביטחון של 30 שנ' בשלב הזה)? האם שורות נוספות/מוסרות מהמערך בדרך שאינה push (`src/database.ts` טעינה, `storage.ts`)?
2. **סדר ההתאמה:** האם הפעלה אחרי `markOpen` במקום אחר משנה את סדר ה-`claim` (לפי מיקום במערך) או את `getOutboxHeads` (לפי `createdAt`, יציב)?
3. **`byWamid`:** מקרה שבו האינדקס מחזיר החטאה (miss) והסריקה הישנה הייתה מוצאת — האם אפשרי מחוץ לחלון 30 השניות?
4. **`pool.on('error')`:** האם יש pool/client נוסף שלא כוסה (`src/inbox/migration.ts`, סקריפטים)? האם רישום בלבד מספיק או צריך גם ניסיון חוזר?
5. חולשות בבדיקות עצמן (במיוחד `test-outbox-index-differential.js`: האם הוא באמת מכסה סדרות כמו retry→claim→sent עם wamid כפולים?).

## תוכנית פריסה (רק אם תאשר)
אחרי סיום הקמפיין ו-`outbox.processing`≈0: Deploy ללקוחה אחת בלבד (Deploy ולא Redeploy; מושך את כל `master`, לכן לוודא מה נכלל), אימות קומיט, `/health`, `eventLoop`, אין `[PG_POOL_ERROR]` חריג. חזרה: Deploy של הקומיט הקודם.

אין לעשות push, Deploy או לגעת בייצור. להחזיר: ממצאים לפי חומרה, ומה צריך לתקן לפני פריסה.
