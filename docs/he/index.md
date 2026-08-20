# @telekesher/voice

לקוח Node מוטפס ל-API הטלפוניה של Voice Platform.

[English](../en/index.md) · [README](https://github.com/abaye123/telekesher-voice/blob/main/README.he.md)

---

## מתחילים כאן

- **[צעדים ראשונים](./getting-started.md)** - מתיקייה ריקה ועד שיחה שנענית,
  מברכת ומתנתקת
- **[מלכודות](./pitfalls.md)** - כל ערך שם עלה זמן ניפוי אמיתי. שווה לרפרף לפני
  שכותבים שורה, ושווה לחזור אליו כשמשהו פשוט לא עובד בשקט

## מושגים

ארבעה רעיונות שכל שאר ה-API נשען עליהם.

- **[פקודות אסינכרוניות](./concepts/async-commands.md)** - `202` אומר התקבל, לא
  הצליח. כל השאר נובע מזה
- **[וובהוקים](./concepts/webhooks.md)** - חמשת שלבי האימות, בסדר שהופך אותם
  למשמעותיים
- **[אודיו](./concepts/audio.md)** - WAV בלבד, נמשך מהכתובת שלך, בלי דיבור
  מובנה. מה זה אומר בפועל
- **[ריבוי מופעים](./concepts/multi-instance.md)** - מה נשבר עם תהליך שני, ומה
  Redis כן ולא פותר

## מדריכים

- **[תפריט IVR](./guides/ivr-menu.md)** - הדוגמה שנשלחת עם הספרייה, מוסברת
  שורה אחר שורה
- **[תא קולי](./guides/voicemail.md)** - זיהוי שקט, הסתרה, והשגת הקובץ לפני
  שהוא פג
- **[שיחות יוצאות](./guides/outbound.md)** - חיוג החוצה, ואילו סיבות ניתוק שוות
  ניסיון חוזר
- **[חדרים](./guides/rooms.md)** - ועידות, העברות, שני סולמות עוצמה
- **[סוכן AI](./guides/ai-agent.md)** - ה-relay ב-WebSocket, קצב, והתפרצות
  לדיבור

## ייחוס

ייחוס API שנוצר אוטומטית עוד לא פורסם. בינתיים הקוד נושא TSDoc מלא, והעורך שלך
יציג אותו בתוך הקוד.

---

## שתי השכבות, במסך אחד

```ts
// שכבה 1: מתודה אחת לכל endpoint, בלי קסמים
await voice.sessions.answer(uuid)
await voice.playback.play(uuid, { type: 'files', urls: [file] })

// שכבה 2: אותו דבר, בהמתנה לתוצאה האמיתית
const call = voice.call(uuid)
await call.answer()
await call.play([file])
```

שכבה 2 דורשת `EventRouter` שמוזן מנקודת הקצה של הוובהוקים שלך. בלעדיו, המתודות
שממתינות זורקות `MissingRouterError` שההודעה שלו מכילה בדיוק את החיווט החסר.
