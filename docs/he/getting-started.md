# צעדים ראשונים

מתיקייה ריקה ועד שיחה שנענית, משמיעה ברכה ומתנתקת.

הכל כאן רץ על Node 20 ומעלה. לספרייה אין תלויות ריצה: `fetch` ו-`node:crypto`
מובנים בנוד עצמו.

---

## 1. מה צריך לפני שכותבים שורת קוד

שלושה דברים, כולם מהקונסולה של הפלטפורמה:

| | נראה כך | לְמה משמש |
|---|---|---|
| App UUID | `app_01J...` | החצי הראשון של כותרת האימות |
| מפתח API | `sk_...` | החצי השני |
| מספר DID | `+972...` | המספר שאליו מחייגים |

האימות הוא כותרת אחת, ושני החצאים מחוברים בנקודתיים:

```
Authorization: Bearer <app-uuid>:<api-key>
```

הספרייה בונה אותה עבורך. אין שום סיבה להרכיב אותה ידנית.

---

## 2. כתובת ציבורית, לפני כל דבר אחר

זה מה שמכשיל יותר ניסיונות ראשונים מכל שלב אחר.

הפלטפורמה אינה API של בקשה-ותשובה. אתה שולח פקודה, מקבל `202 Accepted`,
והתוצאה האמיתית מגיעה **מאוחר יותר, כוובהוק, לכתובת שאתה מארח**. בלי כתובת
ציבורית:

- עדיין אפשר לשלוח פקודות
- לעולם לא תדע אם אחת מהן הצליחה
- כל המתנה בשכבה 2 תיתקע עד שתפוג בטיים-אאוט

לפיתוח מקומי מנהרה מספיקה:

```bash
npx ngrok http 3000
# או
cloudflared tunnel --url http://localhost:3000
```

קח את הכתובת שהיא מדפיסה ורשום אותה:

```ts
await voice.webhookConfig.set('https://your-tunnel.example.dev/webhooks/voice')
```

כתובת של מנהרה משתנה בדרך כלל בכל הפעלה מחדש, ולכן עדיף לרשום אותה בעליית
השירות ולא להדביק אותה פעם אחת בקובץ קונפיגורציה.

---

## 3. התקנה

```bash
npm install @abaye123/vorbal-sdk
```

המתאמים לפריימוורקים ול-Redis הם תלויות עמית אופציונליות. התקן רק את מה שאתה
באמת משתמש בו:

```bash
npm install express       # או fastify
npm install redis         # רק אם יש יותר ממופע אחד
```

---

## 4. הדבר הקטן ביותר שעובד

```ts
import express from 'express'
import { VoiceClient, EventRouter } from '@abaye123/vorbal-sdk'
import { expressWebhooks } from '@abaye123/vorbal-sdk/express'

const events = new EventRouter()
const voice = new VoiceClient({
  appUuid: process.env.VOICE_APP_UUID!,
  apiKey: process.env.VOICE_API_KEY!,
  events,
})

const app = express()

app.post(
  '/webhooks/voice',
  // החתימה מכסה בדיוק את הבתים שנשלחו. גוף שנפרסר ואז סוריאל מחדש הוא
  // מחרוזת אחרת, והאימות ייכשל.
  express.raw({ type: 'application/json' }),
  expressWebhooks({ appUuid: process.env.VOICE_APP_UUID!, router: events }),
)

events.on('session.created', async ({ sessionUuid }) => {
  const call = voice.call(sessionUuid)

  await call.answer()
  await call.play(['https://cdn.example.com/hello.wav'])
  await call.hangup()
})

app.listen(3000)
```

חייג ל-DID. אמורים להישמע הברכה, ומיד אחריה ניתוק.

שלושה פרטים בקטע הזה עושים עבודה אמיתית:

- **`express.raw`** הוא חובה ולא העדפה. ראה [וובהוקים](./concepts/webhooks.md).
- **`events` על הלקוח** הוא מה שגורם ל-`await call.answer()` להסתיים. בלעדיו
  אותו קוד זורק `MissingRouterError` עם החיווט החסר בדיוק.
- **`await` על כל שלב** אומר שהברכה מתחילה אחרי שהשיחה באמת נענתה. השמעה
  לשיחה שעדיין מצלצלת מושמעת לאף אחד.

---

## 5. קריאת הקשה על מקש

```ts
events.on('session.created', async ({ sessionUuid }) => {
  const call = voice.call(sessionUuid)
  await call.answer()

  const result = await call.gather({
    promptFiles: ['https://cdn.example.com/menu.wav'],
    minDigits: 1,
    maxDigits: 1,
    firstDigitTimeoutMs: 5000,
  })

  if (result.status === 'success') {
    await call.play([`https://cdn.example.com/option-${result.digits}.wav`])
  } else {
    await call.play(['https://cdn.example.com/no-input.wav'])
  }

  await call.hangup()
})
```

שווה להסתעף על `status` כמו שצריך. הפלטפורמה לעולם אינה חוזרת על איסוף מיוזמתה,
וכל סטטוס שאינו הצלחה מצדיק בדרך כלל הודעה אחרת:

| סטטוס | מה קרה |
|---|---|
| `success` | נאספו ספרות, ואם הגדרת `regex` הן גם התאימו לו |
| `invalid` | נאספו ספרות אבל ה-`regex` דחה אותן |
| `no_input` | לא נלחץ כלום |
| `partial_then_timeout` | כמה ספרות, ואז המחייג הפסיק |
| `cancelled` | אתה ביטלת, או שהשיחה הסתיימה |

אם אתה רוצה ניסיונות חוזרים, `gather()` מקבל `retries` ו-`onInvalid`. זו לולאה
שהספרייה מריצה עבורך, לא התנהגות של הפלטפורמה.

---

## 6. מאיפה מגיע האודיו

הפלטפורמה משמיעה **קבצי WAV שהיא מושכת מכתובת שאתה נותן**, ברגע שהיא משמיעה
אותם. אין שלב העלאה ואין טקסט-לדיבור מובנה.

זה משאיר פער בין "המשפט שאני רוצה שהמחייג ישמע" לבין "כתובת WAV ציבורית".
`AudioSource` הוא בדיוק הפער הזה:

```ts
import { EdgeTtsAudioSource } from '@abaye123/vorbal-sdk/tts'

const audio = new EdgeTtsAudioSource({
  cacheDir: './public/tts',
  publicBaseUrl: 'https://your-tunnel.example.dev/tts',
})

await call.play(await audio.resolve({ text: 'שלום, הגעתם למוקד' }))
```

ראה [אודיו](./concepts/audio.md) כדי להבין מה מגבלות הפורמט אומרות בפועל.

---

## 7. מעבר לייצור

ארבעה דברים משתנים:

1. **כתובת ציבורית יציבה.** מנהרה מתאימה לפיתוח בלבד.
2. **אימות חתימה נשאר דלוק.** הוא דלוק כברירת מחדל. לכבות אותו כדי שמשהו יעבוד
   זו הדרך שבה זר מגיע לשלוט בקו הטלפון שלך.
3. **יותר ממופע אחד** דורש מאגר דדופליקציה משותף, אחרת אותו וובהוק יטופל
   פעמיים. ראה [ריבוי מופעים](./concepts/multi-instance.md).
4. **התאמה מחדש אחרי נפילה.** מסירת וובהוקים נעשית בניסיונות חוזרים במשך כחמש
   דקות. אם היית למטה יותר מזה, שאל את ה-API מה עדיין חי במקום להניח שראית הכל:

   ```ts
   for (const session of await voice.reconcile()) {
     // החלט מה לעשות עם שיחה ששרדה את התהליך שלך
   }
   ```

---

## הלאה

- [פקודות אסינכרוניות](./concepts/async-commands.md) - המודל שהכל נשען עליו
- [וובהוקים](./concepts/webhooks.md) - אימות, בסדר הנדרש
- [מלכודות](./pitfalls.md) - הדברים שעלו זמן ניפוי אמיתי
