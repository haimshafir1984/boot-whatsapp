# צוואר בקבוק: תהליך ה-Node היחיד של לקוחה בקמפיין גדול — ממצאים ותוכנית (26.12.2026)

**סטטוס:** רעיון ותוכנית בלבד. לא שונה דבר בייצור, לא נכתב קוד. מבוסס על מדידות קריאה-בלבד של הלקוחה של שרה לוי (9 קמפיינים על המספר המשותף) בזמן קמפיין חי. שעות בשעון ישראל.

## מה נמדד
- **התהליך הראשי רווי.** CPU של הקונטיינר 116–132%, אבל בפירוק לפי threads: ה-thread הראשי ~80–100% של ליבה, שאר ה-threads (GC, libuv) ~1% כל אחד. הצוואר הוא JS על ה-event loop, לא GC ולא I/O של threads.
- **event loop:** p99 עלה מ-61ms (לפני) ל-415–730ms, שיא 1.3 שניות; אף חלון לא עבר 2 שניות (סף האזהרה).
- **התור לא מתארך:** outbox — 0 בתור, 14–18 בשליחה, ההמתנה הארוכה 65 שניות, ~156 הודעות בדקה נכנסות ונשלחות. (המונה `inboundQueued` ב-`/health` מצטבר, לא אורך תור.)
- **כתיבות ל-PostgreSQL הן המועמד הראשון.** בלוג `[POSTGRES_BATCH_SLOW]`: ~160 אצוות איטיות ב-3 דקות. בכל אחת:
  - `snapshot_ms` ≈ 42–53 — עבודה **סינכרונית** על ה-thread הראשי (שכפול/סריקת ה-outbox, שגדל לכ-9,000 שורות ועוד גדל). זה בדיוק מסלול ה-O(n) שתוקן בדגל `OUTBOX_SNAPSHOT_FAST` (כבוי; במדידה מקומית 22ms→0.5ms ב-20,000 שורות).
  - `commit_ms` ≈ 0.7–3.8 **שניות** — המתנה ל-Postgres (לא CPU של Node). בדיסק המארח: `sda` w_await ~18ms, fsync ~14ms, util 10–46%; ב-Postgres `fsync=on`, `synchronous_commit=on`, `shared_buffers=128MB`. הדיסק משותף ל-~60 קונטיינרים.
- `[FILE_DELIVERY_WAIT_TIMEOUT]`: ~160 ב-3 דקות — שלב קובץ (שמע/וידאו) מחכה לאישור `delivered` מ-Meta, פג זמן וממשיך בלי אישור. לא כשל, אבל מאריך זרימות ומוסיף עבודת טיימרים.

## מה **לא** נמדד (חשוב)
- אין פרופיל CPU של התהליך הראשי בייצור. `snapshot_ms` ≈ 44ms לאצווה מסביר חלק מה-CPU (תלוי בתדירות האצוות, לא נספרה), לא בהכרח את כולו. שאר החשודים: כתיבת לוג (~22 שורות בשנייה), פענוח/ולידציה של ~1,000 webhooks של סטטוס ב-3 דקות, חתימות HMAC של כפתורים, JSON של מצב שיחה.
- לכן **אין להתחייב** שדגל ה-outbox לבדו מוריד את ה-CPU בכמה אחוזים מסוימים.

## התוכנית, לפי סדר
### שלב 0 — מדידה (בטוח, מקומי, אפשר כבר מחר)
להוסיף ל-`scripts/measure-peak-3campaigns.js` אפשרות `--client-prof` (כמו `--gateway-prof` הקיים, אבל לתהליכי הלקוח) ולהריץ עם `--client-outbox-history 9000` ו-`20000`. מסכמים עם `scripts/lib/summarize-cpuprofile` — מקבלים רשימת הפונקציות החמות **של הלקוחה**, במקום ניחושים. שינוי בכלי מדידה בלבד, לא בקוד ייצור.

### שלב 1 — דגל `OUTBOX_SNAPSHOT_FAST` (רק ב-env + Deploy; אפשר בלילה)
- מטרה: להוריד את עלות ה-snapshot של ה-outbox. **תיקון (סקירה 26.12):** עם `SHADOW_EVERY=1` ההעתקה המלאה רצה בכל אצווה (`database.ts:610`), ולכן נחסך רק צד הכתיבה (`syncOutboxMessagesDelta`, כ-10% מזמן העבודה) וה-`snapshot_ms` **לא** ירד ל-0.5. רק עם `SHADOW_EVERY=50` החיסכון גדל (לכל היותר כ-20% מזמן העבודה). הנתון "22ms→0.5ms" הוא ממדידה מקומית עם הצל כבוי.
- **החלטה בסקירה: לא להדליק הלילה.** קודם לתקן את הבדיקה ולהשלים (ראו להלן), ולהעדיף את תיקוני סריקות ה-outbox (שלב 1ב), שמורידים יותר עומס בסיכון נמוך יותר.
- **תנאי קודקס מ-10.11:** (א) הזרקת כשל `COMMIT`, (ב) שחזור אחרי restart, (ג) baseline של `eventLoop`. (א)+(ב): `scripts/test-outbox-fast-pg-failure-restart.js` + driver `scripts/test-outbox-fast-pg-suite.js` (מוכחת רגישות: על בנייה שבה המסלול המהיר מנוטרל הבדיקה נכשלת). (ג): יש מהקמפיין.
- הפעלה (כשתאושר): על הלקוחה הזו עם `OUTBOX_SNAPSHOT_SHADOW_EVERY=1`, ואחרי לילה נקי 50. כשל באימות = חזרה אוטומטית למסלול המלא + `[SNAPSHOT_FAST_MISMATCH]` + התראה. טריגרים לחזרה (הסרת שני המשתנים + Deploy): `SNAPSHOT_FAST_MISMATCH`, כשל כתיבה ל-PostgreSQL, התראת מזהים כפולים (`outbox-id-collision`/`outbox-duplicate-ids-existing`), החמרה ב-`eventLoop`. **Deploy מושך את כל `master`** — לוודא מה נכלל לפני לחיצה.
- חוזקה: מסלול קוד קיים, פרוס כבוי בכל הצי. חולשה: לא הופעל בייצור מעולם.
- **לא למחוק שורות outbox ישנות כחלופה** — דוח העלויות סופר הודעות שנמסרו מתוך ה-outbox לפי קמפיין; מחיקה תשבש אותו.

### שלב 2 — `commit_ms` (השהיית DB, לא CPU)
- קודם לבדוק, בקריאה בלבד: האם הזינוקים של 1–4 שניות תואמים checkpoints של Postgres (`pg_stat_bgwriter`, `log_checkpoints`) או שיאי fsync של הדיסק המשותף.
- אפשרויות לפי סיכון: הגדלת `shared_buffers`/`max_wal_size` ל-DB של הלקוחות הגדולות (נמוך); מיקום ה-DB של לקוחה גדולה על דיסק/volume נפרד (בינוני, פעולת תשתית); `synchronous_commit=off` — **לא מומלץ** (בקריסה אובדות עד ~0.6 שניות של כתיבות outbox, והמערכת בנויה על ביטחון בהודעות שנרשמו כשנשלחו).

### שלב 3 — מבני (רק אם שלבים 0–2 לא מספיקים)
- להוציא עבודה כבדה מה-thread הראשי: ייצוא אקסל (כבר ידוע כחוסם), ואחרי הפרופיל — מה שיעלה. `worker_threads` לעבודה חסרת-מצב.
- **לא מומלץ:** כמה תהליכים לאותה לקוחה. מצב השיחה, הטיימרים וה-outbox בזיכרון התהליך, וזה ידרוש שיתוף מצב מסובך ומסכן כפילויות. אם בכל זאת צריך קיבולת — שיתוף לפי קמפיינים בין **שתי לקוחות נפרדות** הוא פשוט יותר אבל משנה את מבנה ההתקנה.

## חלון הלילה
- פריסת לקוחה = `start-first` עם חפיפה של ~11 שניות; לפרוס כשאין עיבוד (`/health` — `outbox.processing=0`, `conversations.pending` נמוך). אחרי כל קמפיין גדול נשארות שיחות עד 24 שעות (`FLOW_RECOVERY_WINDOW_MS`), לכן "אפס שיחות" לא יקרה — לבחור שעה עם פעילות מינימלית (לפי הגרף של הלילה).
- אימות אחרי: קומיט בפועל, `/health`, `POSTGRES_BATCH_SLOW` (צריך להראות `snapshot_ms` זעיר), `eventLoop`, אפס `SNAPSHOT_FAST_MISMATCH`.
- חזרה: להסיר את המשתנה ו-Deploy.

## החלטות שצריכות את חיים
1. האם להריץ שלב 0 (מדידה מקומית) מחר, לפני כל החלטה על שינוי.
2. האם להפעיל את הדגל בלילה על הלקוחה הזו, אחרי שבדיקות (א)+(ב) יעברו ויתקבל אישור קודקס (נוהל הסקירה הקבוע).

## עדכון 19:45 — פרופיל CPU חי של 15 שניות (הלקוחה של שרה לוי, 26.12.2026, תוך כדי קמפיין)
נלקח מהתהליך החי בלי restart (`SIGUSR1` → inspector מקומי בקונטיינר → `Profiler` 15 שניות → `process._debugEnd()`). הקובץ: `docs/results-data/cpu-shrh-live-2026-12-26.cpuprofile`. outbox בזמן הדגימה: ~18,000 שורות. התהליך הראשי **98% עסוק** (2% idle).

**תיקון (סקירה 26.12):** סריקות ה-outbox הן כ-**40%** מזמן העבודה, לא "כל ההוצאה הגדולה": snapshot clone+write הם כ-23%, ועוד 14.8% (`runMicrotasks`) לא משויכים לפונקציה. בטבלה: `waitForOutboxFileDelivery` ~12.4% (ה-`find`; ההעתקה העמוקה רק ~0.4%), `handleMetaStatusesForStorage` 10.3% — **אומת בקוד:** `applyMetaStatus` (`storage.ts:1285`) סורק את **כל** ה-outbox עם `attemptLog?.find` לכל webhook של סטטוס שאינו מתויג (`biz_opaque_callback_data` חסר), ו-miss סורק הכול ואז מוסיף ל-buffer; `claimOutboxMessage` ~10%, `getOutboxHeads` ~7%. **לא מוכח:** איזה ענף של `applyMetaStatus` רץ בפועל, כמה מה-`cloneTrackedRowsFull` שייך ל-outbox ולא לטבלאות אחרות, וייצוגיות של דגימה אחת של 15 שניות.

סריקות O(גודל ה-outbox), ולכן החמירו לאורך הקמפיין:
| אחוז מזמן העבודה (inclusive) | פונקציה | הבעיה |
| --- | --- | --- |
| ~12.8% | `waitForOutboxFileDelivery` → `getOutboxMessage` | כל 300ms לכל שלב קובץ ממתין: `find` מההתחלה על 18k שורות + `copyOutboxMessage` עמוק. השורות החדשות בסוף המערך. |
| ~10.0% (claim) + ~7.0% (heads) | `claimOutboxMessage`, `getOutboxHeads` (נקראים מ-`fill` של ה-dispatcher) | `getOutboxHeads` עושה `slice().sort(localeCompare)` על **כל** ה-outbox בכל קריאה; `claimOutboxMessage` עושה `findIndex` + `slice(0,idx).some(normalizeOutboxRecipient(...) && !terminal)` — הנרמול (regex) רץ על כל שורה לפני בדיקת `isOutboxTerminal` הזולה. `normalizeOutboxRecipient` לבדו 6.8% self. |
| ~12% + ~11% | `cloneSnapshotForTablesPlanned` (`cloneTrackedRowsFull`), `writeSnapshotDelta` (`syncRowsDeltaTracked`, `syncOutboxMessagesDelta`) | מסלול ה-snapshot. הדגל `OUTBOX_SNAPSHOT_FAST` מטפל ב-outbox; יש לבדוק כמה מזה שייך לטבלאות אחרות (campaignEvents 30k שורות). |
| ~10% | `handleMetaStatusesForStorage` (בתוך `requireOwnerApiToken`) | webhooks של סטטוס מהשער; ~6 לשנייה. self-time גבוה בתוך הפונקציה עצמה — לא הוכח למה (לא נראה ב-inclusive של `applyMetaStatus`). |

**תיקונים קטנים ובטוחים שהפרופיל מצביע עליהם (לא בוצעו, דורשים Deploy + בדיקות):**
**שלב 1ב — תיקוני סריקות outbox (הצעה; `src` לא שונה; נדרש אישור מפורש של חיים לפני שינוי):**
1. `getOutboxHeads`: לסנן שורות לא-סופיות **לפני** המיון. **לא לוותר על המיון** (`claim` עובד לפי סדר המערך ו-`heads` לפי `createdAt`; לא להחמיר את אי-ההתאמה ביניהם).
2. `claimOutboxMessage`: `!isOutboxTerminal` לפני `normalizeOutboxRecipient`, ו-`findIndex` מהסוף.
3. חיפוש לפי `id` מהסוף (לולאה הפוכה או Map; `findLast` לא יתקמפל — `tsconfig` על ES2020). **שקול להתנהגות רק כשהמזהים ייחודיים:** לבדוק בלוג הלקוחה (קריאה בלבד, באישור חיים) שלא הופיעה `outbox-duplicate-ids-existing`. `waitForOutboxFileDelivery` לא צריך עותק עמוק — רק `deliveryStatus`.
4. `applyMetaStatus` (webhook לא מתויג): להשתמש באינדקס ה-wamid הקיים (`outboxWamidIndex`) במקום סריקה מלאה. **לא להפוך את כיוון החיפוש** ב-`recordOutboxDelivery` וב-`applyMetaStatus` (ההתאמה הראשונה לפי סדר המערך היא ההתנהגות הנוכחית).
**הוכחת שקילות (`scripts/test-outbox-scan-equivalence.js`, ללא DB):** המועמדים ל-1+2 שווים לקוד האמיתי על 1,500 מצבים אקראיים (תיקו ב-`createdAt`, `createdAt` לא מונוטוני, פורמטי נמען שונים, כל הסטטוסים, `retry` שהגיע וטרם הגיע זמנו): 4,500 תוצאות תור + 49,491 החלטות claim. עם מזהים כפולים החיפוש מהסוף **שונה** (מתועד בבדיקה). מדידה ב-18,000 שורות / 25 פתוחות: סריקת heads 3.3ms → 0.22ms; סריקת claim של שורה אחרונה 5.9ms → 0.6ms (מדידה ראשונה של claim, 28ms, כללה כתיבת קובץ JSON של `persist` ולכן הייתה מטעה — תוקן). **יושם ב-worktree `wt-fast-pg` (לא ב-commit, לא נפרס):** heads+claim ב-`storage.ts`, `pool.on('error')`/`client.on('error')` ב-`database.ts` וב-`adminServer.ts`. חיפוש id מהסוף וההחלפה של `applyMetaStatus` לא יושמו (מחכים לבדיקת הלוג). לפני Deploy: מדידה מקומית של זמן עבודה ושחזור הפרופיל, לא רק ההערכה כאן.
