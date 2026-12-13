# מדריך: שיחות יוצאות

חיוג החוצה הופך את המודל. בשיחה נכנסת הפלטפורמה מודיעה לך שהשיחה קיימת. בשיחה
יוצאת אתה יוצר אותה ואז צריך להבין אם היא הגיעה לאנשהו.

---

## יצירת השיחה

```ts
const { sessionUuid } = await voice.sessions.dial({
  to: '+972501234567',
  from: '+97239999999',       // חייב להיות ברשימת ההיתר של זיהוי המתקשר
  ringTimeoutSec: 30,
  maxDurationSec: 600,
})
```

זה חוזר ברגע שהחיוג התקבל. הטלפון עוד לא צלצל.

`from` חייב להיות ברשימת ההיתר של האפליקציה. מספר שאינו שם נדחה מיד עם `403`,
וזה אחד הכשלים הסינכרוניים הבודדים ב-API הזה - כך שטעות קונפיגורציה צפה מיד ולא
כאי-מסירה שקטה.

---

## `ringTimeoutSec` נמדד מרגע הקבלה

לא מהצלצול הראשון. הקמת השיחה - ניתוב, מסירה לספק, הרשת של הנמען שמאתרת את
המכשיר - קורית בתוך התקציב הזה.

לכן `ringTimeoutSec: 20` נותן לנמען משמעותית פחות מ-20 שניות של צלצול בפועל, וכמה
פחות תלוי בספק וביעד. תן יותר ממה שמרגיש נחוץ: 30 שניות זו רצפה סבירה לנייד,
ויעדים בינלאומיים רוצים יותר.

`maxDurationSec` הוא תקרה שאחרי המענה על כל השיחה. זו רשת ביטחון מול שיחה שלא
מנתקת לעולם, לא כלל עסקי.

---

## מעקב אחרי השיחה

שלושה אירועים מספרים את הסיפור:

```ts
const wait = events.waitFor({
  sessionUuid,
  resolveOn: ['session.established'],
  rejectOn: ['session.ended'],
  timeoutMs: (30 + 15) * 1000,     // זמן הצלצול ועוד מרווח להקמה
})

try {
  await wait.promise
  // נענתה. השיחה חיה.
} catch (error) {
  // לא נענתה, ו-error נושא את הסיבה.
}
```

`session.ringing_started` יושב באמצע ושימושי ללוח מחוונים, אבל נדיר שצריך
להסתעף עליו.

`rejectOn: ['session.ended']` הוא מה שהופך שיחה שנדחתה להסתעפות מיידית במקום
להמתנה מלאה עד לטיים-אאוט. בלעדיו אתה יושב שם 45 שניות אחרי שהנמען כבר לחץ דחייה.

ה-`timeoutMs` הוא רשת ביטחון למקרה שאף אירוע לא מגיע בכלל. קבע אותו מעל
`ringTimeoutSec` ועוד ההקמה, אחרת הוא נורה בזמן שהטלפון עדיין מצלצל.

---

## לא כל כשל מצדיק ניסיון חוזר

`session.ended` נושא את `hangupCause`, וזה השדה להסתעף עליו.
`hangupDescription` קריא לבני אדם ומוצהר במפורש כנתון לשינוי.

```ts
import { HANGUP_CAUSES, type HangupCause } from '@abaye123/vorbal-sdk'
```

| סיבה | לנסות שוב? | למה |
|---|---|---|
| `completed` | לא רלוונטי | השיחה התקיימה |
| `busy` | מאוחר יותר | באמת תפוס, נסה בעוד כמה דקות |
| `rejected` | **לא** | הם לחצו דחייה. להתקשר מיד בחזרה זו הטרדה |
| `not_answered` | מאוחר יותר | אף אחד לא ענה |
| `timeout` | מאוחר יותר | זמן הצלצול חלף |
| `invalid_number` | **לא** | זה לעולם לא יעבוד. תקן את הנתונים |
| `cancelled` | לא רלוונטי | אתה ביטלת |
| `carrier_congested` | **כן, בקרוב** | עומס רשת חולף, בטוח לנסות שוב |
| `carrier_unreachable` | **לא** | תקלת ספק או קונפיגורציה קבועה |
| `failed` | בזהירות | לא מפורט. התייחס כאל ניסיון חוזר חסום |

השתיים שנראות דומות והן הפוכות:

- **`carrier_congested`** חולפת. הספק עמוס לרגע. השהיה של כמה שניות וניסיון חוזר
  זה בדיוק נכון.
- **`carrier_unreachable`** קבועה. הניתוב ליעד הזה שבור או לא מוגדר. ניסיון חוזר
  לא משיג כלום חוץ משריפת מגבלת הקצב, וזה סימן ששווה להתריע עליו ולא לבלוע אותו.

התייחס לכל מה שאתה לא מזהה כאל `failed`. `HangupCause` מורחב בכוונה עם
`(string & {})` כדי שסיבה חדשה תזרום דרך הקוד שלך במקום לשבור את הבנייה - מה
שאומר שסעיף ה-`default` שלך חייב להיות בטוח.

```ts
function shouldRetry(cause: HangupCause): boolean {
  switch (cause) {
    case 'carrier_congested':
      return true
    case 'busy':
    case 'not_answered':
    case 'timeout':
      return true            // אבל עם השהיה ארוכה בהרבה
    case 'rejected':
    case 'invalid_number':
    case 'carrier_unreachable':
      return false
    default:
      return false           // סיבות לא מוכרות לא מקבלות ניסיון חוזר עיוור
  }
}
```

`answered: false` על האירוע מבדיל בין "מעולם לא התחבר" לבין "התחבר ואז הסתיים",
ו-`durationSeconds` הוא אפס לכל מה שלפני המענה.

---

## לעשות משהו ברגע שעונים

הטעות המתבקשת:

```ts
// שגוי. השנייה הראשונה של ההודעה שלך אבודה.
await wait.promise
await voice.call(sessionUuid).play([announcement])
```

יש השהיית אודיו אמיתית בין המענה ב-SIP לבין הרגע שבו הנמען באמת מצמיד את הטלפון
לאוזן, במיוחד בנייד. פתיח קצר מתקן את זה:

```ts
await wait.promise
await voice.call(sessionUuid).play([audio('chime'), announcement])
```

משיבונים הם החצי השני של הבעיה. לפלטפורמה אין זיהוי משיבון, ולכן ברכת תא קולי
נראית לקוד שלך בדיוק כמו אדם. אם זה משנה, האפשרות המעשית היא לדרוש הקשה לפני
מסירת התוכן:

```ts
const confirm = await voice.call(sessionUuid).gather({
  promptFiles: [audio('press-1-to-hear-this-message')],
  minDigits: 1,
  maxDigits: 1,
  regex: '^1$',
  firstDigitTimeoutMs: 8000,
  retries: 1,
})

if (confirm.status !== 'success') {
  await voice.call(sessionUuid).hangup()
  return
}
```

משיבון לעולם לא לוחץ 1. זה גם נותן לך אישור מסירה, שזה לרוב מה שבאמת רצית.

---

## קמפיינים

שתי מגבלות מעצבות כל חיוג המוני:

- **מגבלות הקצב הן פר-פקודה.** לחיוג יש דלי משלו. `429` נושא כותרת
  `Retry-After`, ושכבת התעבורה מכבדת אותה אוטומטית - כך שפרץ לא נכשל, הוא מאט.
- **תקרות כמות אינן מגבלות קצב.** תקרת השיחות המקבילות ותקרת החדרים נפרדות מקצב
  הבקשות. להישאר מתחת למגבלת הקצב לא מונע ממך להיתקל בתקרת המקביליות.

קצוב את הקמפיין מול מקביליות, לא מול קצב הבקשות:

```ts
const IN_FLIGHT = 10
const live = new Set<string>()

async function dialNext(number: string) {
  const { sessionUuid } = await voice.sessions.dial({ ... })
  live.add(sessionUuid)

  events.on('session.ended', (event) => {
    if (event.sessionUuid === sessionUuid) live.delete(sessionUuid)
  })
}
```

קמפיין אמיתי רוצה את המצב הזה בבסיס נתונים ולא ב-`Set`, כי הפעלה מחדש מפילה
אותו. ראה [ריבוי מופעים](../concepts/multi-instance.md).

---

## ביטול שיחה באמצע

```ts
await voice.sessions.hangup(sessionUuid)
```

עובד גם לפני מענה, וזה מבטל את החיוג. ה-`session.ended` שנוצר נושא
`hangupCause: 'cancelled'`, ולכן הביטולים שלך ניתנים להבחנה מפעולות הנמען
בדיווחים.

---

## קשור

- [תפריט IVR](./ivr-menu.md) - `transferToAgent` הוא שיחה יוצאת בתוך תסריט נכנס
- [חדרים](./rooms.md) - גישור שתי הרגליים
- [פקודות אסינכרוניות](../concepts/async-commands.md)
