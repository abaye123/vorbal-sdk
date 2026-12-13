# מדריך: ה-Management API

ה-Voice API מנהל שיחות בתוך אפליקציה אחת. ה-Management API מנהל את החשבון שסביבן:
הארגון, האפליקציות, המפתחות, המספרים, זיהויי השולח, החברים, יומן הביקורת, פניות
התמיכה, השימוש והחיוב. הספרייה עוטפת אותו כנקודת כניסה נפרדת,
`@abaye123/vorbal-sdk/management`, כך שקוד שרק מוציא שיחות לא טוען אותו בכלל.

---

## התחברות

```ts
import { ManagementClient } from '@abaye123/vorbal-sdk/management'

const mgmt = new ManagementClient({ apiKey: process.env.VORBAL_ORG_KEY! })
```

האישור הוא **מפתח ארגון** (`sk_...`), או אסימון גישה של אדם מחובר שמועבר כ-
`accessToken`. מפתח אפליקציה, זה שה-Voice API מקבל, לא יכול לקרוא לנקודות הקצה
האלה.

מפתח שייך לארגון אחד, ורשימת הארגונים לא דורשת שום הרשאה, ולכן כך מפתח מגלה לאן
הוא שייך:

```ts
const { items: [org] } = await mgmt.organizations.list()
const acme = mgmt.organization(org!.id)
```

`organization(id)` לא שולח כלום. הוא מחזיר תחום שמחזיק את כל המשאבים שתחת הארגון,
כך שלא צריך לחזור על המזהה בכל קריאה: `acme.apps`, `acme.keys`, `acme.numbers`,
`acme.senderIds`, `acme.verifications`, `acme.members`, `acme.invitations`,
`acme.auditEvents`, `acme.tickets`, `acme.usage` ו-`acme.billing`.

שתי פעולות חיות מחוץ לכל ארגון ומקבלות רק אסימון גישה של אדם:
`mgmt.user.get()` ו-`mgmt.user.acceptInvitation(id)`.

---

## שינויים הם סינכרוניים

תשובה מוצלחת אומרת שהשינוי כבר בתוקף. אין וובהוק לחכות לו ואין משימה לדגום. החריג
היחיד הוא `inboundStatus` של מספר, שיכול להראות `pending` לכמה שניות אחרי
שאפליקציית הקבלה שלו השתנתה.

---

## רשימות ועמודים

כל רשימה מחזירה עמוד אחד:

```ts
const page = await acme.numbers.list({ type: 'phone', pageSize: 100 })
page.items          // PhoneNumber[]
page.nextPageToken  // מחזירים אותו כ-pageToken, או null בעמוד האחרון
```

ולכל אחת יש תאומה בשם `listAll` שעוקבת אחרי האסימונים בשבילך:

```ts
for await (const number of acme.numbers.listAll({ unassigned: true })) {
  console.log(number.number)
}
```

רק היעדר אסימון מסיים רשימה. עמוד יכול להיות קצר ואפילו ריק ועדיין יש עוד, אז אל
תעצור בגלל זה. אסימון תקף רק עם המסננים שיצרו אותו.

---

## עדכונים הם merge patch

מתודות `update()` שולחות JSON Merge Patch (RFC 7396): שדה שלא שלחת לא נגעים בו,
`null` מוחק אותו, ומערך מחליף את כל הרשימה.

```ts
await acme.apps.update(appId, { webhookUrl: null })          // מכבה וובהוקים
await acme.numbers.update('+97221234567', { smsSenderApps: [appId] })  // מחליף רק את הרשימה הזו
```

`undefined` ושדה חסר הם אותו דבר, ולכן בטוח לפרוס אובייקט חלקי.

---

## ניסיונות חוזרים ו-idempotency

כל `POST` נושא `Idempotency-Key`, שנוצר פעם אחת לכל קריאה ונשלח שוב, עם אותם בייטים
בדיוק בגוף, בכל ניסיון חוזר. הפלטפורמה שומרת אותו 24 שעות: ניסיון חוזר מחזיר את
התוצאה המקורית במקום ליצור אפליקציה או מפתח שני. העבר מפתח משלך כדי שניסיון חוזר
יהיה בטוח גם אחרי הפעלה מחדש של התהליך:

```ts
await acme.apps.create({ description: 'IVR' }, { idempotencyKey: 'create-ivr-app-1' })
```

ה-transport מנסה שוב על `429`, `503`, `529` ו-`409 number_pending`, ומחכה כמה
שהפלטפורמה מבקשת. המתנה ארוכה מ-`maxRetryDelayMs` (ברירת מחדל 30 שניות) נזרקת
כשגיאה במקום זה: מגבלות אימות זיהוי המתקשר עונות `429` עם המתנות של שעות, וזו
החלטה שלך, לא שינה.

שני מקרים דורשים זהירות:

- **הסוד של מפתח מוצג פעם אחת.** אם התשובה ל-`keys.create()` או ל-`keys.rotate()`
  אבדה והניסיון החוזר נענה מרשומת ה-idempotency, הפלטפורמה מחזירה את המפתח **בלי**
  הסוד שלו. הלקוח מדווח אז `secret: null`. המפתח קיים אבל הערך שלו אבד: סובב אותו.
- **אימותים לא נשלחים שוב אחרי תשובה שאבדה.** התחלת אימות מוציאה שיחה או שולחת
  SMS, ואישור אימות מנצל ניסיון. החוזה שפורסם לא מצהיר על מפתח idempotency עבורם,
  ולכן timeout עולה כשגיאה ולא כשיחה שנייה אפשרית.

---

## שגיאות

השגיאות הן אותן מחלקות שלקוח ה-Voice API זורק, מיוצאות מחדש מנקודת הכניסה הזו,
כך ש-`catch` אחד מטפל בשניהם. הסתעף לפי `error.code`, לעולם לא לפי ההודעה. כל
שגיאה של ה-Management API נושאת `support_id`, שנמצא ב-`error.supportId`, ופנייה
לתמיכה יכולה לצטט אותו ישירות:

```ts
import { VoiceError } from '@abaye123/vorbal-sdk/management'

try {
  await acme.verifications.create({ number: '+18005550100' })
} catch (error) {
  if (error instanceof VoiceError && error.code === 'number_not_verifiable') {
    await acme.tickets.create({
      type: 'question',
      subject: 'Verifying a toll-free caller ID',
      message: 'Is there a way to present this number?',
      supportId: error.supportId ?? undefined,
    })
  }
}
```

קודים שרק ה-Management API מחזיר: `mfa_required`, `number_pending`,
`organization_not_empty`, `sms_not_receivable` ו-`number_not_verifiable`.

מאז 2026-12-11 אימות caller id שאין במה לשלם עליו מחזיר **402** עם
`package_required`, `package_exhausted`, `spending_limit_reached` או
`payment_overdue`, ונזרק כ-`VoiceBillingBlockedError`, במקום
`403 minutes_required`, שכבר לא מוחזר.

---

## מפתחות, הרשאות ו-scope

```ts
const key = await acme.keys.create({
  name: 'IVR production',
  permissions: ['voice_api'],
  scope: [appId],
  expiresAt: '2027-12-31T00:00:00Z',
})
store(key.secret)  // מוצג רק כאן
```

- `voice_api`, `sms` ו-`fax` הן הרשאות ה-data plane. מאז 2026-11-18 קריאה של כל
  משאב דורשת הרשאת `:read` משלו; תן למפתח את הרשאת הקריאה של כל מה שהוא קורא,
  אחרת הקריאות האלה עונות `403`.
- `scope` מונה מזהי ארגונים ואפליקציות. `null` מכסה את כל מה שהארגון מגיע אליו,
  אבל גישת ה-data plane נשארת אז על האפליקציות שלו בלבד. רשימה ריקה נדחית, גם על
  ידי הלקוח הזה וגם על ידי הפלטפורמה; scope שהפלטפורמה *מחזירה* ריק פירושו שהמפתח
  לא חל על כלום.

---

## מספרים וזיהוי מתקשר

מספרי טלפון ומספרי פקס חולקים אוסף אחד, ונבדלים לפי `type`. לכל מספר יש
`inboundApp` ושלוש רשימות אפליקציות: `callerIdApps`, `smsSenderApps` ו-
`faxSenderApps`. מספר פקס מקבל רק רשימות זיהוי מתקשר ו-SMS ריקות, ומספר טלפון רק
רשימת פקס ריקה.

מספר שמוחזק אצל ספק אחר הופך לזיהוי מתקשר באימות:

```ts
const v = await acme.verifications.create({ number: '+97231234567', method: 'sms' })
// ...הקוד מגיע ב-SMS...
const done = await acme.verifications.confirm(v.id, '123456')
```

עם `method: 'call'` (ברירת המחדל) הפלטפורמה מתקשרת למספר ו-`v.code` מחזיק את הקוד
להקשה במהלך השיחה; דגום את `verifications.get()`. אפשר לאמת רק מספרי קווי ונייד
ישראליים. המספר המאומת מופיע אז ב-`senderIds.list()`, עם `status` לכל שימוש: שלח
ממנו רק כשהשימוש הזה `active`.

---

## סכומי החיוב הם באגורות

כל סכום תחת `billing` הוא מספר שלם של אגורות, עם או בלי מע"מ כפי שכל שדה מציין.
זו **לא** היחידה של חיוב הכרטיס ב-Voice API, שמקבל שקלים. מדרגות התמחור עובדות
כמו מדרגות מס: כל רישיון או מספר נוסף עולה את המדרגה שהמיקום שלו עצמו מגיע אליה.

---

## מה לא נכלל: ה-Restricted API

Entitlements, התקני SIP, מספרים זמינים, רכישת מספר, הענקות חיוב והוספת זיהוי שולח
שייכים ל-Restricted API. הוא דורש אישור מ-Vorbal, והלקוח הזה לא עוטף אותו.

---

## לעמוד בקצב החוזה

```sh
npm run check:contract -- --spec management
```

משווה את החוזה שפורסם של ה-Management API עם `contract/management-fingerprint.json`
ומדפיס כל שינוי. ה-changelog של הפלטפורמה היה אמין יותר מהחוזה: ב-2026-12-09
החוזה עדיין לא הצהיר על `Idempotency-Key` באימותים או בסגירת פנייה, בעוד
המוסכמות אומרות שכל יצירה וכל מתודה עם נקודתיים מקבלות אותו.
