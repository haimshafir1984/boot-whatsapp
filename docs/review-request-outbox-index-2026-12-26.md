# בקשת סקירה — אינדקס outbox, הגנת pool, ובדיקות OUTBOX_SNAPSHOT_FAST (26.12.2026)

ענף: `feature/fast-pg-tests` (מ-`origin/master` = `bbe339d`). **לא נדחף ולא נפרס.** הלקוחה הגדולה (שרה לוי) בקמפיין חי: אין פריסה לפני סיומו.

## מה השתנה
1. `src/outboxIndex.ts` (חדש) + `src/storage.ts`: אינדקסים בזיכרון על מערך ה-outbox במקום סריקה מלאה בכל פעולה (id, idempotencyKey, wamid, שורות פתוחות לפי סדר מערך). חיפוש תמיד מחזיר את השורה **הראשונה** בסדר המערך (כמו `Array.find`). מתעדכן מיידית ב-`markOpen`/`noteMessage`, בונה מחדש אחרי החלפת מערך/התקצרות, ובכל 5 דקות כרשת ביטחון.
   - `getOutboxHeads`, `claimOutboxMessage`, `hasOutstandingOutboxForRecipient`: עובדים על השורות הפתוחות בלבד.
   - `applyMetaStatus` (ענף לא מתויג) ו-`recordOutboxDelivery`: חיפוש wamid דרך האינדקס.
2. `src/database.ts` + `adminServer.ts`: `pool.on('error')` ובנוסף `client.on('error')` פעם אחת לכל חיבור פיזי דרך `pool.on('connect')` (ללא handler, ניתוק חיבור PostgreSQL הרג את התהליך; שוחזר בדגל כבוי).
3. בדיקות/כלים: `scripts/test-outbox-index-differential.js`, `test-outbox-fast-pg-*.js`, `test-outbox-scan-equivalence.js`, `repro-pg-connection-drop-uncaught.js`, `measure-outbox-scaling.js`, `lib/fastpg-dist-variants.js`.
**לא שונה:** הדגל `OUTBOX_SNAPSHOT_FAST` (נשאר כבוי, לא מדליקים).

## תוצאות
- שקילות מול הקוד המקורי (בנוי מ-`bbe339d` ע"י `scripts/lib/build-original-dist.sh`): 60×2,500 ו-40×2,000 פעולות אקראיות (תיקו ב-`createdAt`, wamid כפולים, מזהים לא קיימים, קפיצות שעון מעל רשת הביטחון) — כל תוצאה וכל שורה סופית זהות. עם `--break` (פגיעה בכוונה באינדקס) הבדיקה נכשלת.
- עקומת עלות (`measure-outbox-scaling.js`, ללא כתיבה לדיסק): ב-40,000 שורות `claim` 34ms→0.5ms, `getPending` 18ms→0.5ms, `getOutboxMessage` 1.5→0.002ms, webhook סטטוס מוכר 1.25→0.003ms; שטוח בין 5k ל-40k.
- PostgreSQL אמיתי (`test-outbox-fast-pg-suite.js`): כשלי COMMIT (rollback / ניתוק חיבור / commit שהתשובה אבדה), kill -9 לפני/אחרי commit, restart; 10 ריצות רצופות עברו לפני שינוי האינדקס ו-3 אחריו; על בנייה שבה המסלול המהיר מנוטרל — נכשל כנדרש.
- הרצת סקריפטי בדיקה קיימים על המקור מול הנוכחי: אותן תוצאות. כ-10 נכשלים זהה בשניהם (סביבת DB מקומית חסרה טבלאות), לא נחקרו.

## מה לבדוק (בבקשה, ביקורת ביקורתית)
1. **נכונות האינדקס:** האם יש מסלול שמשנה `status` ל-לא-סופי, או מקצה wamid/`providerMessageId`, בלי לקרוא ל-`markOpen`/`noteMessage` (אנחנו מסתמכים על רשת הביטחון של 30 שנ' בשלב הזה)? האם שורות נוספות/מוסרות מהמערך בדרך שאינה push (`src/database.ts` טעינה, `storage.ts`)?
2. **סדר ההתאמה:** האם הפעלה אחרי `markOpen` במקום אחר משנה את סדר ה-`claim` (לפי מיקום במערך) או את `getOutboxHeads` (לפי `createdAt`, יציב)?
3. **`byWamid`:** מקרה שבו האינדקס מחזיר החטאה (miss) והסריקה הישנה הייתה מוצאת — האם אפשרי מחוץ לחלון 5 הדקות?
4. **`pool.on('error')`:** האם יש pool/client נוסף שלא כוסה (`src/inbox/migration.ts`, סקריפטים)? האם רישום בלבד מספיק או צריך גם ניסיון חוזר?
5. חולשות בבדיקות עצמן (במיוחד `test-outbox-index-differential.js`: האם הוא באמת מכסה סדרות כמו retry→claim→sent עם wamid כפולים?).

## תיקונים אחרי הסקירה הראשונה (f1fcc7c → עדכון)
- **דליפת מאזינים (חוסם):** `guardClient` הוסר. המאזין ל-`error` נרשם פעם אחת לכל חיבור פיזי (`pool.on('connect')`). בדיקה: `scripts/test-pg-client-listeners.js` (600 כתיבות, מספר המאזינים קבוע).
- **מתג כיבוי:** `OUTBOX_INDEX=0` בסביבת הלקוחה (ו-Deploy שלה) מחזיר את כל החיפושים לסריקה המקורית; הבדיקה השקולה רצה גם במצב הזה.
- **בדיקת השקילות:** `scripts/lib/build-original-dist.sh` בונה מ-`bbe339d` ומסרב אם נמצא `outboxIndex.js`; נוספו מזהים כפולים, `advanceUncertainRecovery`, `recoverOrphanedOutboxProcessing`, `supersedeRecoveryOutbox`, סטטוס מתויג והחלפת המערך; ופגיעה מכוונת שמחזירה את הכפולה האחרונה נתפסת.
- **בנייה מחדש:** כל 5 דקות (במקום 30 שניות).
- **אחרי סקירה שנייה:** הבדיקות מחמירות (מינימום 2 מאזינים על חיבור סרק; חבילת PostgreSQL רצה עם `FASTPG_STRICT_UNCAUGHT=1`); שורת לוג בעלייה `[OUTBOX_INDEX] mode=on|off` מראה איזה מצב רץ.
- **דיוק הניסוח:** עלות **החיפושים** לכל הודעה (claim, תור, בדיקת קובץ, webhook סטטוס, מציאת שורה לפי id) כבר לא גדלה עם ההיסטוריה; כתיבת ה-snapshot אחרי כל שליחה נשארת O(n) כשהדגל כבוי. נשארו סריקות מלאות ב-`continuationOwner` (התאוששות), `outboxMessageBelongsToStep` בהחטאה, ושכפול ה-snapshot כשהדגל כבוי.
- **לא טופל:** חיבורים ב-`src/inbox/migration.ts` (סיכון נמוך, כלי הגירה).

## תוכנית פריסה (רק אם תאושר)
אחרי סיום הקמפיין ו-`outbox.processing`≈0: Deploy ללקוחה **קטנה** אחת (לא הגדולה); Deploy ולא Redeploy; לאחר מיזוג ל-`master` כל Deploy של כל לקוחה ימשוך את השינוי. אימות: קומיט, `/health`, `eventLoop`, זיכרון, אין `[PG_*_ERROR]` חריג; מעקב 24 שעות. `OUTBOX_SNAPSHOT_FAST` נשאר כבוי.
**חזרה:** (1) מהירה: להוסיף `OUTBOX_INDEX=0` ל-env של הלקוחה ו-Deploy (מחזיר את הסריקות; ההגנה על ה-pool נשארת); (2) מלאה: קומיט revert מוכן מראש **בענף מקומי נפרד** (לא ב-`master`: אחרת הוא מבטל את השינוי מיד), push באישור, Deploy.
