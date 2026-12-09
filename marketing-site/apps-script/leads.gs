/**
 * SharpFlow: קבלת פניות מהאתר לגיליון Google Sheets + התראה במייל.
 * הדבקה: בגיליון ← תוספים ← Apps Script. פריסה: Deploy ← New deployment ← Web app
 * (Execute as: Me, Who has access: Anyone). את כתובת ה-Web App מדביקים ב-LEADS_URL באתר.
 */
const SHEET_NAME = 'פניות';
const HEADERS = ['תאריך ושעה', 'שם', 'טלפון', 'מה מעניין', 'דרך קשר מועדפת', 'הודעה', 'דף'];

function clean_(v, max) {
  let s = String(v == null ? '' : v).trim().slice(0, max);
  if (/^[=+\-@]/.test(s)) s = "'" + s; // מונע הרצת נוסחאות מתוך הגיליון
  return s;
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    const d = JSON.parse(e.postData.contents);
    const row = [new Date(), clean_(d.name, 100), clean_(d.phone, 30), clean_(d.need, 60), clean_(d.via, 30), clean_(d.msg, 1000), clean_(d.page, 200)];
    if (!row[1] || !row[2]) return out_({ ok: false });
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let sh = ss.getSheetByName(SHEET_NAME);
    if (!sh) { sh = ss.insertSheet(SHEET_NAME); sh.appendRow(HEADERS); sh.setFrozenRows(1); sh.setRightToLeft(true); }
    sh.appendRow(row);
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'פנייה חדשה מהאתר: ' + row[1],
      HEADERS.slice(1).map(function (h, i) { return h + ': ' + row[i + 1]; }).join('\n'));
    return out_({ ok: true });
  } catch (err) {
    return out_({ ok: false });
  } finally {
    lock.releaseLock();
  }
}

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
