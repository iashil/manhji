# مِنهاج AI — منصة تعليمية تعتمد على الكتب الدراسية

منصة ويب عامة تتيح لأي طالب رفع كتابه الدراسي بصيغة PDF والدراسة معه عبر الذكاء الاصطناعي، مع التزام صارم بالكتاب كمرجع أول وشفافية تامة عند اللجوء لمصادر خارجية.

## هيكل المشروع المبسط
```text
minhaj-ai/
├── index.html         # الواجهة الرئيسية ومساحة الدراسة
├── styles.css         # التصميم والوضع النهاري/الليلي
├── app.js             # تحليل PDF في المتصفح + IndexedDB + RAG الهجين
├── config.js          # عنوان API العام (ليس مكاناً لمفتاح سري)
├── index.py           # خادم Flask محلي
├── api/index.py       # مدخل خادم Vercel
├── vercel.json        # إعدادات التوجيه لـ Vercel
├── requirements.txt   # مكتبات Python الخفيفة
└── .env.example       # قالب متغيرات البيئة
```

## التطوير المحلي
1. ثبّت المتطلبات: `python -m pip install -r requirements.txt`.
2. أضف `OPENAI_API_KEY` إلى ملف `.env` المحلي، ولا تضعه في ملفات الواجهة.
3. شغّل الخادم: `python index.py`، ثم افتح `http://127.0.0.1:5050`.

## النشر على Vercel مع واجهة GitHub Pages
GitHub Pages يستضيف HTML وCSS وJavaScript فقط؛ لا يشغّل Python ولا يوفر مسارات API. لذلك تُنشر الواجهة على Pages والخلفية على Vercel:

1. انشر المستودع على Vercel، وأضف `OPENAI_API_KEY` في إعدادات البيئة السرية لـ Vercel.
2. في `config.js` ضع عنوان نشر Vercel العام، مثلاً:
   `window.MINHAJ_API_BASE_URL = "https://your-project.vercel.app";`
3. تأكد أن `CORS_ORIGINS` في Vercel يسمح بأصل GitHub Pages، مثل `https://iashil.github.io`، ثم انشر الواجهة من جذر المستودع عبر GitHub Pages.

تعمل روابط ملفات الواجهة نسبياً كي تعمل داخل مسار مستودع GitHub Pages. من دون عنوان API منشور ومضبوط في `config.js` سيظهر التصميم، لكن رفع الكتب والمحادثة لن يتصلا بالخلفية.
