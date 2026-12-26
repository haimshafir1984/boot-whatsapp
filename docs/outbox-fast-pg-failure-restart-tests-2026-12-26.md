# בדיקות COMMIT-כשל ושחזור-אחרי-restart ל-`OUTBOX_SNAPSHOT_FAST` מול PostgreSQL אמיתי (26.12.2026)

**לסוקר:** שתי הבדיקות שקודקס דרש ב-10.11 לפני הדלקת הדגל (ראו `docs/codex-review-outbox-fix-healthcheck-lag-2026-11-09.md`). הקובץ: `scripts/test-outbox-fast-pg-failure-restart.js` (`npm run test:outbox-fast-pg`). **לא נוגע בקוד ייצור**; רק בדיקה חדשה + שורת npm.

## מה הבדיקה עושה
הדגל דולק (`OUTBOX_SNAPSHOT_FAST=1`) והשוואת הצל רצה **בכל אצווה** (`OUTBOX_SNAPSHOT_SHADOW_EVERY=1`). היא מפעילה את `PostgresStorageBackend` האמיתי ואת פעולות ה-outbox האמיתיות של `Storage` (enqueue / processing / sent / cancel) מול PostgreSQL מקומי, במסד זמני שנוצר ונמחק (מסרבת לרוץ על פורט 5432 או על שרת שאינו מקומי).

- **A — כשל COMMIT.** הזרקה בלקוח ה-pg: ה-`COMMIT` הבא הופך ל-`ROLLBACK` אמיתי ונזרקת שגיאה. 25 סבבים אקראיים של 0–2 כשלים רצופים, 1–12 פעולות בכל סבב (31 כשלים בסך הכול). לאחר כל ניסיון כושל: ה-DB זהה **בדיוק** למצב שלפני האצווה (אין כתיבה חלקית). לאחר ההצלחה בניסיון החוזר: ה-DB שווה לזיכרון (מספר שורות + תוכן מלא, ללא מזהים כפולים); המסלול המהיר עדיין דולק; אפס `SNAPSHOT_FAST_MISMATCH`. בנוסף: שינויים שמגיעים בזמן שאצווה כושלת באוויר (6 סבבים) לא אובדים.
- **B1 — restart נקי.** `close()` → backend חדש → `loadSnapshot` → `Storage` חדש. ה-outbox הנטען שווה למה שהיה בזיכרון; כתיבות מהירות ממצב טעון טרי ממשיכות להיות נכונות.
- **B2 — הריגה קשיחה.** תהליך בן כותב אצוות בלולאה ומדפיס `PRE k <hash>` לפני כל flush ו-`ACK k <hash>` אחריו (כתיבה סינכרונית ל-stdout). האב הורג ב-`SIGKILL` ברגעים שונים (6 הריגות). אחרי כל הריגה ה-DB חייב להיות בדיוק `ACK(אחרון)` או `PRE(אחרון+1)`, כלומר האצווה שבאוויר נכנסה כולה או לא נכנסה כלל; בלי כפילויות; ו-restart ממשיך לכתוב נכון. (ריצות: 5×"לא נכנסה", 1×"נכנסה כולה"; בריצה אחרת 6×0.)

## הוכחת רגישות (mutation) — הבדיקה נכשלת כשהקוד שבור
1. הזזת `this.persistedSnapshot = snapshot` **לפני** `writeSnapshotDelta` ב-`drainPendingSnapshots` (כשל commit מאבד את ה-diff): נכשל, `actual: 0, expected: 209` (שורות חסרות ב-DB).
2. שכפול מהיר שמחזיר עותק ישן של שורה שהשתנתה: השוואת הצל תופסת, המסלול המהיר נכבה, והבדיקה נכשלת ב-"a commit failure must not switch the fast path off". זה גם מוכיח שהמסלול המהיר **באמת רץ** בבדיקה.
אחרי כל מוטציה הקוד שוחזר (build נקי) והבדיקה עברה 3 ריצות רצופות.

## מה הבדיקה לא מכסה
- כשל באמצע אצווה בתוך ה-`COMMIT` עצמו אצל ה-DB (הזרקה היא לפני ה-COMMIT הממשי: ROLLBACK + שגיאה). SIGKILL מכסה חלקית את החלון הזה.
- עומס אמיתי, `outbox` של עשרות אלפי שורות, כמה טבלאות בו-זמנית (כאן רק `outboxMessages` מוזז; השאר לא נבדק).
- לא נבדק הציר של `conversation_state`/`campaign_results` (לא חלק מהדגל).
- הדגל עצמו עדיין לא הופעל בייצור; הבדיקה מורידה סיכון, לא מבטלת אותו. תוכנית ההדלקה: `SHADOW_EVERY=1` על לקוחה אחת, בלילה, אחר כך 50.

## עדכון v2 (אחרי סקירה, 26.12.2026)
הבדיקה נכתבה מחדש לפי סעיף 1 של הסקירה. הרצה: `npm run build && node scripts/test-outbox-fast-pg-suite.js --repeat 10` (דורש `TEST_DATABASE_URL` מקומי, לא פורט 5432, גם כשהפורט חסר ב-URL).
- **הוכחה שהמסלול המהיר רץ:** ה-driver בונה עותק זמני של `dist` עם מונים (`scripts/lib/fastpg-dist-variants.js`, בלי לגעת ב-`src`) ודורש ≥70% אצוות מהירות + בדיקות צל. בעותק "מנוטרל" (`cloneOutboxRowsFast` מחזיר תמיד null) הבדיקה **נכשלת** (0 מתוך 224 מהירות).
- **B2 יציב:** מצבי ביניים תקפים (`OP`) לכל פעולה באצווה; הורג מחכה ל-`'close'`; הרג מכוון **לפני** ו**אחרי** `COMMIT` (סמנים `COMMITTING`/`COMMITTED`) — בכל ריצה 3/3 הריגות אחרי commit מצאו את ה-commit ב-DB.
- **כשלים:** rollback, ניתוק חיבור (`pg_terminate_backend`), ו-"commit הצליח והתשובה אבדה"; 0–3 ברצף; בדיקת DB אחרי **כל** כשל; 57 כשלים בריצה.
- **פעולות:** enqueue, claim, processing, sent, retry, uncertain, cancel, applyMetaStatus, recordOutboxDelivery.
- **תוצאה:** 10/10 ריצות רצופות עברו (80 שנ' כל אחת), ריצה עם צל ברירת מחדל (כל 50) עברה, והמנוטרלת נכשלה כנדרש. אין `SNAPSHOT_FAST_MISMATCH`.
- **מגבלות:** אותו תהליך Windows/PG 18 מקומי; לא נבדק עומס של 18k שורות (ראו מדידה מקדימה בתוכנית); מונה בעותק בלבד — מונה קבוע ב-`src` ממתין לאישור.

## ממצא (לא קשור לדגל): קריסת תהליך בניתוק חיבור PostgreSQL
`scripts/repro-pg-connection-drop-uncaught.js` (דגל כבוי): ניתוק חיבור סרק של ה-pool → התהליך **מת** (`error: terminating connection due to administrator command`, exit 1); ניתוק באמצע כתיבה → מת (`Connection terminated unexpectedly`). הסיבה: ל-`new Pool(...)` של האחסון (`src/database.ts:226,233`, וכן 939,957 ו-`adminServer.ts:5525`) אין `pool.on('error', ...)`, וב-`src/index.ts` יש רק `unhandledRejection`. ל-Inbox יש (`schema.ts:146`). הצעת תיקון (לא בוצע): `pool.on('error', err => console.error('[PG_POOL_ERROR]', err.message))` בכל יצירת pool; `client.on('error')` בלקוחות שנלקחים ב-`pool.connect()` (`database.ts:837,919,971,1030`) לאורך השימוש. השפעה בייצור: restart של PostgreSQL / איפוס רשת יפיל את כל הלקוחות (Swarm יחזיר אותם), במקום חיבור מחדש.
