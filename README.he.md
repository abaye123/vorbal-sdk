# vorbal-sdk

לקוח Node מוקלד ל-API הטלפוניה של Voice Platform.

> **לא רשמי.** זו ספריית לקוח עצמאית. היא לא נכתבה, לא מאושרת ולא נתמכת על ידי
> Vorbal. השם "Vorbal" משמש רק כדי לציין את ה-API שהיא מדברת איתו.

[English](./README.md) · [תיעוד](./docs/he/) · [Documentation](./docs/en/)

```bash
npm install @abaye123/vorbal-sdk
```

דורש Node 20 ומעלה. **אפס תלויות ריצה** - `fetch` ו-`node:crypto` מובנים.

---

## שתי שכבות

**שכבה 1** ממופה אחד לאחד ל-API. בלי קסמים, עם שליטה מלאה.

```ts
import { VoiceClient } from '@abaye123/vorbal-sdk'

const voice = new VoiceClient({ appUuid, apiKey })

await voice.sessions.answer(sessionUuid)
await voice.playback.play(sessionUuid, { type: 'files', urls: ['https://cdn.example.com/hello.wav'] })
```

**שכבה 2** ממתינה לתוצאה האמיתית, שמגיעה כוובהוק ולא בתשובת ה-HTTP.

```ts
const call = voice.call(sessionUuid)

await call.answer()          // נפתר על session.established
await call.play([greeting])  // נפתר על playback.stopped

const result = await call.gather({
  promptFiles: [menu],
  minDigits: 4, maxDigits: 4,
  regex: '^[0-9]{4}$',
  retries: 2,
  onInvalid: [invalidPin],
})

if (result.status === 'success') console.log(result.digits)
await call.hangup()
```

---

## החיבור, ולמה הוא מפורש

שכבה 2 מבוססת על וובהוקים, וספרייה לא יכולה לקבל אותם במקומך. חבר את ה-endpoint
שלך ל-`EventRouter` והעבר את אותו router ללקוח:

```ts
import express from 'express'
import { VoiceClient, EventRouter } from '@abaye123/vorbal-sdk'
import { expressWebhooks } from '@abaye123/vorbal-sdk/express'

const events = new EventRouter()
const voice = new VoiceClient({ appUuid, apiKey, events })

const app = express()
app.post(
  '/webhooks/voice',
  express.raw({ type: 'application/json' }),   // חובה
  expressWebhooks({ appUuid, router: events }),
)
```

`express.raw()` אינו אופציונלי. החתימה מכסה את הבייטים המדויקים שהתקבלו,
ו-`express.json()` משליך אותם. קידוד מחדש עלול לשנות סדר מפתחות או תווי בריחה,
וחתימה תקינה תיכשל.

בלי router, מתודה שממתינה זורקת שגיאה שמציגה את הקטע הזה במקום להיתקע עד timeout.

---

## מה הספרייה מטפלת בו בשבילך

**מרוץ הפקודה מול האירוע.** כל מתודה שממתינה רושמת את המאזין **לפני** שליחת
הפקודה. הפלטפורמה עלולה לפלוט את האירוע המסיים עוד לפני שתשובת ה-HTTP של הפקודה
נקראה, ולכן רישום אחריה מפסיד את המרוץ - לסירוגין, תחת עומס, בייצור.

**אבטחת וובהוקים, בסדר שהתיעוד מחייב.** אימות חתימת Ed25519 על הבייטים הגולמיים,
פענוח רק אחרי שהם מהימנים, דרישה ש-`aud` החתום יתאים לאפליקציה שלך, תפיסת המשלוח
לעיבוד יחיד, ורק אז שידור. בדיקת ה-`aud` קריטית: מפתחות האימות משותפים לכל
הקלאסטר, ובלעדיה משלוח תקין שמיועד לאפליקציה אחרת היה עובר.

**קורלציה וניסיונות חוזרים.** `Operation-UUID` בכל פקודה, `Idempotency-Key` בכל
מוטציה עם ניסיונות חוזרים זהים בייט-בבייט, וטיפול ב-`429` וב-`529` שמכבד את
כותרת `Retry-After` של הפלטפורמה.

**פינות חדות, מקודדות בטיפוסים.**

| הפינה | מה הספרייה עושה |
|---|---|
| `seek_ms` יחסי, ואפס קופץ שנייה קדימה | רק `seekForward()` ו-`seekBack()`, ואפס נדחה |
| השמעה חדשה דורסת קיימת | אין צורך לעצור לפני, ומתועד על המתודה |
| פרופילי אודיו ב-relay | union: `pcm_s16le` בכל כפולה של 8 kHz עד 192, או `mulaw` ב-8 kHz |
| שני סולמות עוצמה שונים | `MemberVolume` (1-9) ועוצמת חדר (0-200) מופרדים |
| כללי כתובת ה-relay זזו פעמיים בשלושה ימים | נבדקים רק הסכמה, מחרוזת השאילתה ונתיב לא ריק, כי כל כלל מקומי נוסף עלול להירקב לדחייה שגויה |
| שבע הכתובות של ה-relay הצמוד מחזירות 404 | `VoiceRouteNotFoundError` מפריד בין כתובת שהוסרה לסשן שהסתיים |
| איסוף ספרות הוא זריקה אחת | `gather()` מחזיק את לולאת הניסיון החוזר |
| גוף השגיאה שינה את `error` ל-`message` | נקרא בסדר הזה עם נפילה חזרה, כך ששגיאה עדיין אומרת מה השתבש |
| כותרת הרשאה פגומה היא `400`, לא `401` | `invalid_authorization_header` מנותב ל-`VoiceAuthError` לפי הקוד, לפני הסטטוס |
| `GET /v1/sessions` מחזיר מזהים שמחזירים `404` | `list()` מפריד בין השורות הכתובות לצללים, כך שהמסלול הרגיל תמיד נפתר |
| השמעת push דוחה את קצב הדגימה שהספק מתעד | `PUSH_SAMPLE_RATES` הם מספרים שלמים, ורק 8/16/24/48 קילוהרץ |
| שני כיווני ה-WebSocket מוגדרים בנפרד | `from_session` ו-`to_session` שניהם חובה, ויכולים להיות שונים |
| חיוב שפג בזמן אסור לנסות שוב | `charge()` שולח `maxRetries: 0`, כי הניסיון הראשון צורך את הפניית הכרטיס |

---

## שגיאות

מוקלדות לפי ה-`code` היציב של הפלטפורמה, לעולם לא לפי הטקסט - שהתיעוד אומר
במפורש שעשוי להשתנות בלי הודעה.

```ts
import { VoiceRateLimitError, VoiceRoomFullError } from '@abaye123/vorbal-sdk'

try {
  await voice.rooms.addMember(roomId, sessionUuid)
} catch (error) {
  if (error instanceof VoiceRoomFullError) {
    // מגבלת כמות ולא מגבלת קצב: אין Retry-After. צריך לפנות מקום.
  } else if (error instanceof VoiceRateLimitError) {
    await sleep(error.retryAfter * 1000)
  }
}
```

---

## הפעלה מחדש

`await` ממתין הוא הבטחה בזיכרון התהליך. הוא **אינו שורד** ריסטרט, ושום מתאם לא
משנה את זה. מה שכן שורד:

- **השליטה בשיחות חיות.** `sessionUuid` הוא כל מה שצריך כדי להמשיך לשלוט בשיחה.
  `voice.reconcile()` מחזיר את השיחות שהפלטפורמה עדיין מחשיבה כפעילות - בדיוק מה
  שהתיעוד מבקש לעשות אחרי הפסקה ארוכה מחלון המשלוח של חמש דקות.
- **הדדופליקציה**, כשהיא נשענת על Redis ולא על הזיכרון.

לזרימות שחייבות לשרוד ריסטרט השתמש במאזינים עם מצב משלך במסד, ולא בשרשרת `await`.

---

## ריצה על כמה מופעים

התנהגות ברירת המחדל נכונה לתהליך אחד. עם יותר מאחד, הפקודה עלולה להישלח ממופע A
בעוד שהמשלוח נוחת על מופע B:

```ts
import { createClient } from 'redis'
import { RedisEventTransport, RedisDedupStore } from '@abaye123/vorbal-sdk/redis'

const redis = createClient(); await redis.connect()

const events = new EventRouter({ transport: new RedisEventTransport({ client: redis }) })
expressWebhooks({ appUuid, router: events, dedup: new RedisDedupStore({ client: redis }) })
```

---

## ניהול הארגון

ה-Management API, שמנהל את החשבון שסביב השיחות (אפליקציות, מפתחות, מספרים,
חברים, שימוש וחיוב), הוא נקודת כניסה נפרדת עם client משלה ומפתח ארגון (`sk_...`):

```ts
import { ManagementClient } from '@abaye123/vorbal-sdk/management'

const mgmt = new ManagementClient({ apiKey: process.env.VORBAL_ORG_KEY! })
const { items: [org] } = await mgmt.organizations.list()
const apps = await mgmt.organization(org!.id).apps.list()
```

ראו את [המדריך ל-Management API](./docs/he/guides/management.md). ה-Restricted
API, שדורש אישור מ-Vorbal, לא עטוף בספרייה.

---

## פיתוח

```bash
npm run build            # ESM + CJS + טיפוסים
npm test                 # 116 בדיקות
npm run test:coverage    # אותו דבר, עם דוח v8 ורצפה
npm run typecheck
npm run lint             # oxlint
npm run format:check     # prettier
npm run check:contract   # נכשל אם החוזה המפורסם זז מהתמונה השמורה
npm run docs:dev         # האתר הדו-לשוני, עם ייחוס ה-API שנוצר מחדש
npm run docs:build
```

### לקרוא את התיעוד

העמודים תחת `docs/` הם Markdown רגיל ונקראים היטב ב-GitHub. לאתר עם חיפוש ועם
ייחוס ה-API שנוצר אוטומטית:

```bash
npm run docs:dev         # localhost:5173
npm run docs:build && npm run docs:preview
```

האתר לא מתפרסם בשום מקום כל עוד הריפו פרטי. ה-CI בונה אותו בכל push ושומר אותו
כארטיפקט בשם `docs-site` שניתן להורדה.

---

`check:contract` קיים כי החוזה הזה זז מהר. בתוך יומיים מכתיבת הספרייה, נכסי
המדיה הוחלפו בלינקים ישירים ומזהה הקורלציה עבר מגוף הבקשה לכותרת. שניהם שוברים.

---

## רישיון

[LGPL-3.0-or-later](./LICENSE). מותר להשתמש בספרייה גם בתוכנה בקוד סגור;
שינויים בספרייה עצמה שמופצים חייבים להתפרסם באותו רישיון.
