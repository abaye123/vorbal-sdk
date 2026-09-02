# מדריך: תא קולי

הקלטת הודעה נשמעת פשוטה, ויש לה שלוש פינות חדות: לדעת מתי המחייג סיים, להשיג את
האודיו לפני שהכתובת פגה, ולא לדלוף מאזינים בשיחה ארוכה.

---

## הצורה הכללית

```ts
const call = voice.call(sessionUuid)

await call.answer()
await call.play([audio('leave-a-message-after-the-tone'), audio('beep')])

const rec = await call.record({
  enableVoiceActivityEvents: true,
  voiceActivity: {
    sensitivity: 50,
    speechDurationMs: 200,
    silenceDurationMs: 2500,
  },
})

const finished = await waitForCallerToFinish(rec, sessionUuid)

await download(finished.mediaUrl, `./messages/${finished.recordingUuid}.wav`)
await call.play([audio('message-saved')])
await call.hangup()
```

`record()` מסתיים על `recording.became_available`, לא על ה-`202`. זה חשוב: ברגע
שהוא חוזר, מובטח ש-`mediaUrl` ניתן למשיכה ולא כתובת שקיימת אבל עוד אין מאחוריה
כלום.

הידית שהוא מחזיר:

```ts
{
  recordingUuid: string
  mediaUrl: string        // כל מה שהוקלט עד כה, ניתן למשיכה בזמן שההקלטה נמשכת
  liveUrl?: string       // זנב חי שמצטרף במיקום הנוכחי
  expiresAt: string
  stop(): Promise<RecordingEndedEvent>
  mask(): Promise<void>
  unmask(): Promise<void>
}
```

---

## לדעת מתי המחייג סיים

זו הבעיה האמיתית. הקלטה קבועה של 30 שניות נותנת לך 25 שניות שקט ממחייגים קצרים
וקוטעת ארוכים באמצע משפט.

אירועי זיהוי דיבור פותרים את זה, ושווה להבין את ההגדרות:

| הגדרה | משמעות | ערך לתא קולי |
|---|---|---|
| `sensitivity` | 25 רועש, 50 רגיל, 75 שקט | `50` |
| `speechDurationMs` | דיבור רצוף לפני `speech.started` | `200` |
| `silenceDurationMs` | שקט רצוף לפני `speech.ended` | `2000`-`3000` |

`silenceDurationMs` הוא זה שמגדיר את החוויה. מתחת לבערך 1500 מילישניות אתה קוטע
אנשים כשהם עוצרים לחשוב. מעל בערך 4000 המחייג מתחיל לתהות אם המערכת עדיין שם.

שים לב שהפלטפורמה יורה `recording.speech.ended` אחרי שהשקט הזה חלף. הוספת טיימר
משלך מעליו, כמו למטה, אומרת שההמתנה הכוללת היא הסכום של שניהם. בחר מקום אחד
שמחזיק את ההשהיה ושמור על השני קצר.

```ts
function waitForCallerToFinish(rec: RecordingHandle, sessionUuid: string) {
  let silenceTimer: ReturnType<typeof setTimeout> | undefined

  const armed = events.on('recording.speech.ended', (event) => {
    if (event.sessionUuid !== sessionUuid) return
    silenceTimer = setTimeout(() => void rec.stop(), 1500)
  })

  const cancelled = events.on('recording.speech.started', (event) => {
    if (event.sessionUuid !== sessionUuid) return
    clearTimeout(silenceTimer)
  })

  const tooLong = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('recording exceeded the cap')), 120_000),
  )

  return Promise.race([rec.stop(), tooLong]).finally(() => {
    clearTimeout(silenceTimer)
    armed()
    cancelled()
  })
}
```

שלושה פרטים:

**סינון לפי השיחה הוא חובה.** `events.on()` הוא גלובלי. בלי
`event.sessionUuid !== sessionUuid`, מחייג אחד שמשתתק עוצר את ההקלטה של מחייג
אחר.

**הניקוי הולך ב-`.finally`.** שתי הקריאות ל-`on()` מחזירות פונקציית ביטול.
אפליקציית קול שרצה שבועות צוברת אותן, ואופן הכשל אינו קריסה אלא גלישה איטית למצב
שבו כל אירוע עושה יותר עבודה משצריך.

**תמיד יש תקרה מוחלטת.** זיהוי דיבור אפשר להביס עם קו רועש, טלוויזיה ברקע, או
מחייג שפשוט לא מנתק. בלי התקרה, ההקלטה הזו רצה עד ה-`maxDurationSec` של השיחה
עצמה.

---

## להשיג את האודיו לפני שהוא פג

`expiresAt` הוא אמיתי, והכתובת חתומה. ברגע שהוא עובר, ההקלטה אבודה מבחינתך.

```ts
const finished = await rec.stop()

// עכשיו, לא במשימת לילה
const response = await fetch(finished.mediaUrl)
if (!response.ok) throw new Error(`fetch failed: ${response.status}`)
await pipeline(response.body!, createWriteStream(path))
```

הורד אותו כחלק מתסריט השיחה, בזמן שהמחייג עדיין על הקו ויש מקום טבעי להגיד
"מצטערים, משהו השתבש" אם זה נכשל.

הפורמט קבוע: **WAV מונו ב-8 קילוהרץ עם שתי הרגליים ממוקסות**. לא ניתן להגדרה.
לתא קולי זה בדיוק נכון; אם אתה צריך את הרגל של המחייג בנפרד, הפלטפורמה לא יכולה
לתת לך את זה ו-relay הוא המסלול היחיד.

### `mediaUrl` מול `liveUrl`

| | משמש ל |
|---|---|
| `mediaUrl` | כל מה שהוקלט עד כה. ניתן למשיכה **תוך כדי** ההקלטה |
| `liveUrl` | זנב חי שמצטרף במיקום הנוכחי, לא מההתחלה |

`mediaUrl` באמצע הקלטה שימושי למפקח שרוצה לשמוע מה נאמר עד כה בלי לחכות.
`liveUrl` הוא לניטור חי, והוא אופציונלי - אל תניח שהוא קיים.

---

## `mask()` ו-`unmask()`

השהיית כתיבה בלי לסיים את ההקלטה:

```ts
await rec.mask()
const pin = await call.gather({ promptFiles: [audio('enter-your-pin')], maxDigits: 4 })
await rec.unmask()
```

ככה שומרים קודים סודיים, מספרי זהות וסודות אחרים מחוץ להקלטה שמורה. ההקלטה
ממשיכה, והמקטע המוסתר פשוט לא נכתב.

> **אל תשתמש בזה למספרי כרטיס.** ההסתרה אמנם מוציאה את הספרות מההקלטה, אבל
> `gather()` עדיין מוסר אותן לשרת שלך, וזה בדיוק מכניס אותך לתחום שה-API הזה
> נועד להשאיר אותך מחוצה לו. מאז 31.8.2026 יש `payments.collectCard()`
> ו-`payments.collectCvv()`: הספרות נאספות בתוך המסלול המהימן של הפלטפורמה,
> ואתה מקבל הפניה אטומה וארבע ספרות אחרונות, לעולם לא את המספר. שים לב שאיסוף
> מאובטח פעיל חוסם הקלטות חדשות ו-`unmask` ומחזיר `409` - זו האכיפה עובדת, לא
> תקלה.

עדיף על עצירה והתחלה מחדש: הקלטה שנייה היא קובץ שני עם UUID שני, ותצטרך לתפור
אותם.

---

## מסלולי כשל ששווה לטפל בהם

```ts
try {
  const rec = await call.record({ ... })
} catch (error) {
  // record() נדחה על recording.failed ועל session.ended
}
```

`record()` נדחה במקום להיתקע כשהמחייג מנתק לפני שההקלטה אושרה, וזה המקרה הנפוץ
של מי שמחייג, שומע "השאירו הודעה", ומתחרט.

מחייג שמנתק **תוך כדי** ההקלטה זה מקרה אחר: ההקלטה נגמרת מעצמה ו-
`recording.ended` עדיין מגיע עם מה שנקלט. הודעה שנקטעת באמצע היא עדיין הודעה, אז
תשמור אותה.

---

## הערה על חדרים

`room.record()` מקליט את המיקס, והוא ממשיך לרוץ גם כשהחדר ריק. זה שימושי לוועידה
ושגוי לתא קולי - חדר ריק שמקליט שקט בשקט עדיין צורך אחסון ועדיין פג באותו שעון.
מחק את החדר כשסיימת איתו.

---

## קשור

- [תפריט IVR](./ivr-menu.md) - איפה זה משתלב בתסריט מלא
- [אודיו](../concepts/audio.md) - פורמטים ותפוגה באופן כללי
- [מלכודות](../pitfalls.md)
