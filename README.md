# مِنهاج AI — منصة تعليمية تعتمد على الكتب الدراسية (جاهزة للنشر على Vercel)

منصة ويب عامة تتيح لأي طالب رفع كتابه الدراسي بصيغة PDF والدراسة معه عبر الذكاء الاصطناعي، مع التزام صارم بالكتاب كمرجع أول وشفافية تامة عند اللجوء لمصادر خارجية.

## هيكل المشروع المبسط
```text
minhaj-ai/
├── api/
│   └── index.py       # خادم Flask Serverless للاتصال الآمن بـ OpenAI والبحث الخارجي
├── public/
│   ├── index.html     # الواجهة الرئيسية ومساحة الدراسة
│   ├── styles.css     # التصميم والوضع النهاري/الليلي
│   └── app.js         # تحليل PDF في المتصفح + IndexedDB + RAG الهجين + Markdown/KaTeX
├── vercel.json        # إعدادات التوجيه لـ Vercel
├── requirements.txt   # مكتبات Python الخفيفة
└── .env.example       # قالب متغيرات البيئة
```

## النشر على Vercel
1. ارفع المجلد إلى GitHub أو عبر Vercel CLI (`vercel --prod`).
2. في إعدادات المشروع على Vercel (**Environment Variables**)، أضف:
   - `OPENAI_API_KEY` (مفتاح OpenAI الخاص بك)
   - اختيارياً: `OPENAI_CHAT_MODEL=gpt-4o-mini` و`OPENAI_VISION_MODEL=gpt-4o-mini` و`OPENAI_EMBEDDING_MODEL=text-embedding-3-small`
3. بعد النشر، سيتمكن الجميع من فتح الرابط، رفع كتبهم (تُحفظ محلياً في متصفح كل مستخدم عبر IndexedDB دون تداخل بين المستخدمين)، والدراسة فوراً.
