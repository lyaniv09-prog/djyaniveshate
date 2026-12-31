# DJ YANIV ESHATE — VOCAL REMOVER ב־Render (חינם)

האתר בדיוק כמו שהוא: אותו עיצוב, אותם טקסטים, אותן אפשרויות
(אקפלה / אינסטרומנטל / ביט, BPM, MP3 320kbps). רק השרת עצמאי,
כדי שכל אחד יוכל לפתוח את הקישור בלי חשבון: `https://djyaniveshate.onrender.com`

## האמת על החינמי של Render (חשוב לדעת לפני)

- **Free = 0.1 CPU ו־512MB RAM**, נרדם אחרי 15 דקות בלי כניסות,
  והכניסה הראשונה אחרי שינה לוקחת כדקה.
- 0.1 CPU זה חלש מאוד להפרדת AI: שיר של 2:33 ייקח שם **דקות ארוכות**
  (לא שניות). זה יעבוד וייפתח לכולם בלי חשבון — אבל לאט.
- שירים עד **6 דקות** וקובץ עד **60MB** (מגבלה של השרת החינמי).
- אין דיסק קבוע: קבצים שהועלו נמחקים אוטומטית אחרי כשעתיים / בהפעלה מחדש.

## שלב 1 — להעלות את הקוד ל־GitHub (פעם אחת, מהמחשב)

אין לי גישה לחשבון GitHub שלך, אז את השלב הזה אתה עושה — 3 דקות:

1. פתח https://github.com/new (אם אין חשבון — הירשם בחינם).
2. Repository name: `djyaniveshate` · בחר **Public** · אל תסמן שום דבר נוסף · **Create repository**.
3. במסך שנפתח לחץ **uploading an existing file**.
4. חלץ את קובץ ה־ZIP שקיבלת, וגרור פנימה את **כל התוכן** של התיקייה
   (הקבצים `Dockerfile`, `render.yaml`, `package.json`, `package-lock.json`
   והתיקיות `src`, `scripts`, `public` — לא את התיקייה עצמה מבחוץ).
   חשוב: `Dockerfile` ו־`render.yaml` חייבים להיות בשורש הריפו.
5. למטה לחץ **Commit changes**.

## שלב 2 — לחבר ל־Render (מהמסך שאתה נמצא בו עכשיו)

אתה במסך **New Web Service → Configure → Source Code**.
**אל תדביק כלום ב־Public Git Repository** — אין עדיין כתובת ציבורית
של האתר שלך, וזו בדיוק הסיבה שעושים קודם את שלב 1.

אחרי שלב 1, הדרך הכי קלה (ההגדרות כבר כתובות ב־`render.yaml`):

1. ב־Render לחץ **New → Blueprint**.
2. בחר **Git Provider → GitHub**, חבר את החשבון ובחר את הריפו `djyaniveshate`.
3. Render יקרא את `render.yaml` לבד: שם `djyaniveshate`, תוכנית **Free**,
   אזור Frankfurt, בדיקת תקינות `/health`. לחץ **Apply / Create**.
4. מחכים לבנייה הראשונה (כמה דקות — מוריד את מודל ה־AI ובונה).
5. כשהסטטוס **Live** — האתר באוויר: `https://djyaniveshate.onrender.com`
   (אם השם תפוס, Render יוסיף סיומת; אפשר לשנות שם ב־Settings).

### אם אתה מעדיף ידני (New Web Service, בלי Blueprint)

במסך Source Code בחר **Git Provider → GitHub** → הריפו `djyaniveshate`, ואז:

| הגדרה | ערך |
|---|---|
| Name | `djyaniveshate` |
| Region | Frankfurt (EU Central) |
| Branch | `main` |
| Root Directory | (ריק) |
| Runtime / Language | **Docker** |
| Dockerfile Path | `./Dockerfile` |
| Build Command | (אין — Docker בונה לבד) |
| Start Command | (אין — מוגדר ב־Dockerfile, מאזין ל־`PORT`) |
| Instance Type | **Free** |
| Health Check Path | `/health` |
| Environment Variables | `NODE_ENV=production`, `MAX_SONG_SECONDS=360`, `MAX_UPLOAD_MB=60` |

לחץ **Create Web Service** וחכה ל־Live. אל תבחר שום תוכנית בתשלום.

## בדיקה אחרי העלייה

1. פתח `https://djyaniveshate.onrender.com/health` — צריך להופיע `{"ok":true,...}`.
   (בכניסה ראשונה אחרי שינה זה לוקח כדקה — זה תקין בחינמי.)
2. פתח את האתר, העלה שיר קצר, ובדוק אקפלה + הורדה.
3. שלח את הקישור לחבר — הוא נפתח בלי חשבון ובלי התחברות.

## פיתוח מקומי

```bash
npm install
npm run build   # בונה לקוח+שרת ומוריד את המודל (sha256 מאומת)
npm start       # http://localhost:10000
```
