# מדריך: תפריט IVR

תפריט שלם שעונה, מציע שלוש אפשרויות, ומנתב לפי הספרה שנלחצה. הקוד המלא נמצא ב-
[`examples/ivr-menu.ts`](https://github.com/abaye123/vorbal-sdk/blob/main/examples/ivr-menu.ts) והוא מתקמפל כחלק
מהבנייה, ולכן הוא לא יכול להתרחק מה-API.

העמוד הזה עובר עליו ומסביר את החלקים שהם החלטה ולא שגרה.

```bash
npx tsx examples/ivr-menu.ts
```

---

## התשתית

```ts
const events = new EventRouter()
const voice = new VoiceClient({ appUuid: APP_UUID, apiKey: API_KEY, events })

const app = express()
app.post(
  '/webhooks/voice',
  express.raw({ type: 'application/json' }),
  expressWebhooks({ appUuid: APP_UUID, router: events }),
)
```

שלושה דברים כאן נושאים משקל:

- `events` שמועבר ללקוח הוא מה שמאפשר ל-`await call.answer()` להסתיים
- `express.raw` שומר על הבתים שהחתימה מכסה
- אותו מופע ראוטר מופיע בשני המקומות

תטעה באחד מהם והתסמין זהה: הכל נתקע. ראה [וובהוקים](../concepts/webhooks.md).

---

## אל תמתין לתסריט השיחה בתוך ה-handler

```ts
events.on('session.created', (event) => {
  void handleCall(event.sessionUuid).catch((error) => {
    console.error(`Call ${event.sessionUuid} failed:`, error.message)
  })
})
```

`void`, בכוונה.

ה-handler של הוובהוק חייב לחזור מהר. `handleCall` הוא שיחה שלמה שעשויה להימשך
דקות; המתנה לו בתוך המאזין הייתה משאירה את הפלטפורמה מחזיקה בקשת HTTP פתוחה לכל
אורך הזמן, ובסוף הבקשה הייתה פגה והמסירה הייתה חוזרת - ומתחילה את השיחה בפעם
השנייה.

גם ה-`.catch` אינו אופציונלי. דחייה לא מטופלת ב-promise מנותק מפילה את התהליך
בגרסאות נוד מודרניות.

---

## תענה לפני שאתה מדבר

```ts
await call.answer()
await call.play([audio('welcome')])
```

`answer()` מסתיים על `session.established` (שנקרא `session.answered` עד
5.11.2026), שהוא SIP 200 OK אמיתי. השמעה לפני זה
מושמעת לשיחה שעדיין מצלצלת, והמחייג לא שומע כלום.

זה כל הטיעון בעד שכבה 2 בשורה אחת. המקבילה בשכבה 1 היא `sessions.answer()`
שמחזיר `202`, שאומר שהבקשה התקבלה ולא אומר דבר על כך שהשיחה למעלה.

---

## התפריט עצמו

```ts
const choice = await call.gather({
  promptFiles: [audio('menu')],
  minDigits: 1,
  maxDigits: 1,
  regex: '^[123]$',
  firstDigitTimeoutMs: 6000,
  retries: 2,
  onInvalid: [audio('not-an-option')],
  onNoInput: [audio('still-there')],
})
```

**`regex` דוחה בצד הפלטפורמה.** `^[123]$` אומר ש-`4` חוזר כ-`status: 'invalid'`
ולא כאיסוף מוצלח שאתה צריך לאמת בעצמך אחר כך. תחביר RE2, בלי רווחים, עד 256
תווים.

**`retries` הוא של הספרייה, לא של הפלטפורמה.** הפלטפורמה לעולם אינה חוזרת על
איסוף מיוזמתה. `gather()` מריץ את הלולאה עבורך, וההבחנה חשובה כשאתה קורא את
תיעוד ה-API ותוהה לאן נעלמה הגדרת הניסיונות החוזרים.

**`onInvalid` ו-`onNoInput` מוקדמים, לא מושמעים בנפרד.** שווה להבין את זה, כי
הדרך המתבקשת נכשלת בשקט:

```ts
// שבור. המחייג לעולם לא שומע את זה.
await call.play([audio('not-an-option')])
await call.gather({ promptFiles: [audio('menu')] })
```

השמעה חדשה מחליפה את הרצה, ולכן ההודעה של האיסוף עצמו קוטעת את ההתנצלות ברגע
שהוא מתחיל. `gather()` במקום זה בונה `[...retryPrompt, ...promptFiles]`
לפלייליסט אחד לסבב הבא.

**הודעות נפרדות לכשלים נפרדים.** מחייג שלחץ `4` ומחייג שלא לחץ כלום צריכים לשמוע
דברים שונים. לאחד את שניהם ל"נסה שוב בבקשה" זו הדרך הנפוצה ביותר שבה IVR מרגיש
שבור.

---

## הסתעפות לפי התוצאה

```ts
if (choice.status !== 'success') {
  await call.play([audio('goodbye')])
  await call.hangup()
  return
}
```

אחרי שהניסיונות נגמרו, `status` הוא מה שהניסיון האחרון הפיק. לנתק בנימוס עדיף על
לולאה אינסופית: מחייג שנכשל שלוש פעמים בדרך כלל לא יצליח ברביעית, ו-IVR שלא מרפה
גרוע יותר מאחד שמוותר.

---

## אפשרות 2: השארת הודעה

```ts
const recording = await call.record({
  enableVoiceActivityEvents: true,
  voiceActivity: { sensitivity: 50, speechDurationMs: 200, silenceDurationMs: 2500 },
})
```

אירועי זיהוי דיבור הם מה שהופך את זה לתא קולי ולא להקלטה באורך קבוע. הדוגמה דורכת
טיימר על `recording.speech.ended` ומבטלת אותו על `recording.speech.started`, כך
שמחייג שעוצר לחשוב לא נקטע, ומי שסיים כן.

יש גם תקרה מוחלטת:

```ts
await Promise.race([
  recording.stop(),
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error('too long')), 120_000)),
])
```

שני המאזינים והטיימר מנוקים ב-`.finally`. דליפת מאזינים באפליקציית קול שרצה זמן
רב היא עדינה: כלום לא נשבר, הזיכרון פשוט גדל, וכל אירוע עושה יותר עבודה משצריך.

כתובת ההקלטה חתומה ופגה. הורד כל מה שאתה רוצה לשמור. ראה [תא קולי](./voicemail.md)
לטיפול המלא.

---

## אפשרות 3: העברה לנציג

```ts
const { roomId } = await voice.rooms.create()
await voice.rooms.addMember(roomId, callerSession)

const { sessionUuid: agentSession } = await voice.sessions.dial({
  to: AGENT_NUMBER,
  from: CALLER_ID,
  ringTimeoutSec: 30,
  maxDurationSec: 3600,
})
```

**למה חדר ולא העברה ישירה.** חדר שומר את שתי הרגליים בשליטתך. אפשר להשתיק כל צד,
לכוון עוצמות בנפרד, להקליט את המיקס, או להסיר צד אחד ולהשאיר את השני. גישור ישיר
מוסר את השיחה מידיך.

**המחייג נכנס ראשון.** הוא כבר על הקו; להכניס אותו לחדר לפני החיוג אומר שיש לאן
שהאודיו ילך ברגע שהנציג עונה.

**`ringTimeoutSec` מתחיל בקבלה, לא בצלצול הראשון.** הקמת השיחה אוכלת חלק
מהתקציב, ולכן 30 שניות זה פחות צלצולים ממה שאתה מצפה. תן יותר ממה שמרגיש נחוץ.

ואז ממתינים לנציג, עם נפילה לאחור:

```ts
try {
  await events.waitFor({
    sessionUuid: agentSession,
    resolveOn: ['session.established'],
    rejectOn: ['session.ended'],
    timeoutMs: 45_000,
  }).promise

  await voice.rooms.addMember(roomId, agentSession)
  await playHoldMusic(roomId)
} catch {
  await voice.call(callerSession).play([audio('no-agent-available')])
  await voice.call(callerSession).hangup()
  await voice.rooms.delete(roomId)
}
```

`rejectOn: ['session.ended']` הוא מה שהופך את "הנציג דחה" להסתעפות מיידית במקום
להמתנה של 45 שניות. `session.ended` שייך ל-`rejectOn` כמעט בכל המתנה שתכתוב.

ה-`catch` מכסה דחייה, תפוס, לא זמין ופג-זמן במסלול אחד, כי מנקודת המבט של המחייג
אלה אותו אירוע. ניקוי החדר חשוב: חדרים נספרים מול תקרה פר-אפליקציה, והמקום מתפנה
רק כשהמחיקה מסתיימת.

השמעה בחדר הפסיקה לתמוך בלולאה ב-2.11.2026, ולכן מוזיקת ההמתנה חוזרת על עצמה
כשכל סבב שמסתיים מפעיל את הסבב הבא:

```ts
async function playHoldMusic(roomId: string) {
  const source = { type: 'files' as const, urls: [audio('hold-music')] }
  const stop = events.on('room.playback.ended', (event) => {
    if (event.roomId !== roomId || event.reason !== 'completed') return
    // Fails once the room is gone, which is the signal to stop.
    voice.rooms.playbackPlay(roomId, source).catch(() => stop())
  })
  await voice.rooms.playbackPlay(roomId, source)
}
```

המאזין נרשם לפני הבקשה הראשונה, ו-`reason: 'completed'` הוא מה שמונע מעצירה
מכוונת להפעיל את המוזיקה מחדש.

---

## התאמה מחדש בעלייה

```ts
const active = await voice.reconcile()
if (active.length) console.log(`Resuming with ${active.length} live call(s)`)
```

הפעלה מחדש מפילה כל `await` תלוי, אבל לא את השיחות עצמן. מסירת וובהוקים נעשית
בניסיונות חוזרים במשך כחמש דקות; אחרי השבתה ארוכה יותר, ככה אתה מגלה מה עדיין
למעלה.

מה לעשות איתן זה עניין של האפליקציה. להשמיע התנצלות ולנתק זה לרוב כנה יותר
מלהעמיד פנים שהתסריט שרד.

---

## הלאה

- [תא קולי](./voicemail.md) - זיהוי שקט ואחסון, כמו שצריך
- [חיוג יוצא](./outbound.md) - חיוג החוצה ואילו כשלים שווים ניסיון חוזר
- [חדרים](./rooms.md) - ועידות, עוצמות, הקלטת המיקס
- [מלכודות](../pitfalls.md)
