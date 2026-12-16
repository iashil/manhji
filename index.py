import json
import logging
import os
import re
from pathlib import Path
from typing import Any, Dict, List
from urllib.parse import parse_qs, urlencode, urlparse

import httpx
import wikipedia
from bs4 import BeautifulSoup
from dotenv import load_dotenv
from duckduckgo_search import DDGS
from flask import Flask, jsonify, request, send_from_directory
from openai import AuthenticationError, OpenAI, RateLimitError

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR
load_dotenv(BASE_DIR / ".env")

OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "").strip()
OPENAI_CHAT_MODEL = os.getenv("OPENAI_CHAT_MODEL", "gpt-4o-mini").strip()
OPENAI_VISION_MODEL = os.getenv("OPENAI_VISION_MODEL", "gpt-4o-mini").strip()
OPENAI_EMBEDDING_MODEL = os.getenv("OPENAI_EMBEDDING_MODEL", "text-embedding-3-small").strip()

OUTSIDE_NOTICE_AR = "ملاحظة: هذه المعلومة غير موجودة في الكتاب الدراسي. تم الحصول عليها من مصدر خارجي."
OUTSIDE_NOTICE_EN = "Note: This information is not in the textbook. It was obtained from an external source."
NOT_FOUND_AR = "لم أجد إجابة مؤكدة لهذا السؤال في الكتاب أو في المصادر الخارجية المتاحة."
NOT_FOUND_EN = "I could not find a confirmed answer to this question in the textbook or in available external sources."

_JUNK_DOMAINS = {
    "youtube.com",
    "www.youtube.com",
    "music.youtube.com",
    "facebook.com",
    "www.facebook.com",
    "instagram.com",
    "www.instagram.com",
    "tiktok.com",
    "www.tiktok.com",
}

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("minhaj-api")

app = Flask(__name__, static_folder=None)
ALLOWED_ORIGINS = {
    origin.strip().rstrip("/")
    for origin in os.getenv("CORS_ORIGINS", "https://iashil.github.io").split(",")
    if origin.strip()
}


@app.before_request
def handle_api_preflight():
    if request.method == "OPTIONS" and request.path.startswith("/api/"):
        return "", 204
    return None


@app.after_request
def add_cors_headers(response):
    origin = request.headers.get("Origin", "").rstrip("/")
    if origin in ALLOWED_ORIGINS:
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = "Content-Type"
        response.headers["Vary"] = "Origin"
    return response


class _VercelPathMiddleware:
    """Restore original /api/<subpath> when Vercel rewrites /api/* -> /api/index?__path=*."""

    def __init__(self, wsgi_app):
        self.wsgi_app = wsgi_app

    def __call__(self, environ, start_response):
        qs = environ.get("QUERY_STRING", "")
        if "__path=" in qs:
            params = parse_qs(qs, keep_blank_values=True)
            sub = params.pop("__path", [""])[0].lstrip("/")
            if sub:
                environ["PATH_INFO"] = f"/api/{sub}"
                environ["QUERY_STRING"] = urlencode(params, doseq=True)
        return self.wsgi_app(environ, start_response)


app.wsgi_app = _VercelPathMiddleware(app.wsgi_app)


def _get_client() -> OpenAI:
    if not OPENAI_API_KEY:
        raise RuntimeError("مفتاح OPENAI_API_KEY غير مضبوط في متغيرات البيئة.")
    return OpenAI(api_key=OPENAI_API_KEY)


def _has_arabic(text: str) -> bool:
    ar_count = sum(1 for ch in (text or "") if "\u0600" <= ch <= "\u06FF")
    en_count = sum(1 for ch in (text or "") if "a" <= ch.lower() <= "z")
    return ar_count >= en_count


def _is_identity_question(text: str) -> bool:
    normalized = re.sub(r"[\s؟?!.,،]+", "", (text or "").strip().lower())
    return any(
        phrase in normalized
        for phrase in (
            "منأنت",
            "منانت",
            "مينأنت",
            "مينانت",
            "انتمين",
            "مااسمك",
            "ماهواسمك",
            "عرفعننفسك",
            "عرفنفسك",
            "whoareyou",
            "whatisyourname",
        )
    )


def _is_greeting(text: str) -> bool:
    normalized = re.sub(r"[!؟?.،,\s]+", "", (text or "").strip().lower())
    return normalized in {"مرحبا", "مرحباً", "اهلا", "أهلا", "السلامعليكم", "hi", "hello", "hey"}


def _identity_answer(response_language: str = "ar") -> str:
    if response_language == "en":
        return (
            "I’m **منهجي AI**, your study assistant. I help explain and summarize textbooks "
            "and answer general questions using available sources."
        )
    return (
        "أنا **منهجي AI**، مساعدك الدراسي. أساعدك في شرح وتلخيص المناهج والكتب، "
        "وأجيب عن الأسئلة العامة بالاستناد إلى المصادر المتاحة."
    )


def _general_search_response(
    user_message: str, response_language: str, balance_exhausted: bool = False
):
    results = _search_external_sources(user_message, user_text=user_message)
    if results:
        if response_language == "en":
            content = "## Search results\n\n" + "\n\n".join(
                f"### {item['title']}\n{item.get('snippet', '')}" for item in results[:4]
            )
        else:
            content = "## نتائج البحث\n\n" + "\n\n".join(
                f"### {item['title']}\n{item.get('snippet', '')}" for item in results[:4]
            )
        return jsonify(
            {
                "content": content,
                "source_type": "general",
                "citations": [],
                "external_sources": [
                    {"title": item["title"], "url": item["url"], "provider": item.get("provider", "web")}
                    for item in results[:4]
                ],
                "retrieved_chunks": [],
                "balance_exhausted": balance_exhausted,
            }
        )

    content = "نفذ الرصيد" if balance_exhausted else (
        "لم أتمكن من العثور على نتائج موثوقة لهذا السؤال حالياً."
        if response_language == "ar"
        else "I couldn't find reliable results for this question right now."
    )
    return jsonify(
        {
            "content": content,
            "source_type": "general",
            "citations": [],
            "external_sources": [],
            "retrieved_chunks": [],
            "balance_exhausted": balance_exhausted,
        }
    )


def _is_balance_exhausted(exc: Exception) -> bool:
    details = f"{exc} {getattr(exc, 'code', '')}".lower()
    return any(marker in details for marker in ("credit", "quota", "insufficient_quota"))


def _format_openai_error(exc: Exception):
    if isinstance(exc, AuthenticationError):
        return jsonify({"error": "الخدمة غير متاحة حالياً."}), 401
    if isinstance(exc, RateLimitError):
        if _is_balance_exhausted(exc):
            return jsonify({"error": "نفذ الرصيد"}), 429
        friendly = "تعذر تنفيذ الطلب حالياً. حاول مرة أخرى لاحقاً."
        return jsonify({"error": friendly}), 429
    logger.exception("API Error")
    return jsonify({"error": str(exc)}), 500


def _format_history(history: List[Dict[str, Any]], limit: int = 8) -> List[Dict[str, str]]:
    trimmed = history[-limit:] if len(history) > limit else history
    formatted: List[Dict[str, str]] = []
    for msg in trimmed:
        role = msg.get("role")
        if role not in ("user", "assistant"):
            continue
        content = (msg.get("content") or "").strip()
        if not content:
            continue
        if role == "assistant" and msg.get("source_type") == "external":
            content = f"[إجابة سابقة من مصدر خارجي]\n{content}"
        elif role == "assistant" and msg.get("source_type") == "book":
            content = f"[إجابة سابقة من الكتاب]\n{content}"
        formatted.append({"role": role, "content": content[:2200]})
    return formatted


def _is_useful_result(url: str, title: str, snippet: str) -> bool:
    if not url or not url.startswith(("http://", "https://")):
        return False
    try:
        parsed = urlparse(url)
        host = (parsed.netloc or "").lower()
        path = (parsed.path or "").strip("/")
        if any(d in host for d in ("facebook.com", "instagram.com", "tiktok.com")):
            return False
        if host in _JUNK_DOMAINS and not path:
            return False
        if not path or path.lower() in ("en", "en-us", "ar", "feed", "users/sign_in", "login.php"):
            return False
    except Exception:
        pass
    return bool(title or snippet)


def _fetch_page_excerpt(url: str, max_chars: int = 1600) -> str:
    if not url or not url.startswith(("http://", "https://")):
        return ""
    try:
        headers = {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36"
            )
        }
        with httpx.Client(timeout=4.0, follow_redirects=True, headers=headers) as client:
            resp = client.get(url)
            if resp.status_code != 200:
                return ""
            ctype = resp.headers.get("content-type", "")
            if "text/html" not in ctype and "application/xhtml" not in ctype:
                return ""
            soup = BeautifulSoup(resp.text, "html.parser")
            for tag in soup(["script", "style", "nav", "footer", "header", "aside", "noscript"]):
                tag.decompose()
            paragraphs = [
                re.sub(r"\s+", " ", p.get_text(" ", strip=True))
                for p in soup.find_all(["p", "li"])
            ]
            useful = [p for p in paragraphs if len(p) > 45]
            return "\n".join(useful[:10])[:max_chars].strip()
    except Exception:
        return ""


def _search_external_sources(query: str, user_text: str = "") -> List[Dict[str, Any]]:
    seen_urls = set()
    collected: List[Dict[str, Any]] = []

    # 1. Reliable Encyclopedia (Wikipedia API) first
    lang = "ar" if _has_arabic(user_text or query) else "en"
    try:
        wikipedia.set_lang(lang)
        titles = wikipedia.search(query, results=3)
        if not titles and lang == "ar":
            wikipedia.set_lang("en")
            lang = "en"
            titles = wikipedia.search(query, results=2)
        for title in titles[:2]:
            try:
                page = wikipedia.page(title, auto_suggest=False)
                summary = (page.summary or "")[:1500].strip()
                if summary and page.url not in seen_urls:
                    seen_urls.add(page.url)
                    collected.append(
                        {
                            "title": f"ويكيبيديا: {page.title}" if lang == "ar" else f"Wikipedia: {page.title}",
                            "url": page.url,
                            "snippet": summary,
                            "provider": "wikipedia",
                        }
                    )
            except Exception:
                continue
    except Exception:
        pass

    # 2. Web Search (DuckDuckGo)
    for backend in ("lite", "html", "auto"):
        try:
            with DDGS() as ddgs:
                hits = list(ddgs.text(query, max_results=5, backend=backend))
            added = 0
            for item in hits:
                url = (item.get("href") or item.get("link") or "").strip()
                title = (item.get("title") or "").strip()
                snippet = (item.get("body") or item.get("snippet") or "").strip()
                if _is_useful_result(url, title, snippet) and url not in seen_urls:
                    seen_urls.add(url)
                    collected.append(
                        {"title": title or url, "url": url, "snippet": snippet, "provider": "web"}
                    )
                    added += 1
            if added:
                break
        except Exception as exc:
            logger.warning("DuckDuckGo (%s) error: %s", backend, exc)

    enriched = 0
    for item in collected:
        if item["provider"] == "web" and enriched < 2:
            excerpt = _fetch_page_excerpt(item["url"])
            item["content"] = f"{item['snippet']}\n\n{excerpt}".strip() if excerpt else item["snippet"]
            enriched += 1
        else:
            item["content"] = item["snippet"]

    return collected[:6]


def _build_chapters_summary(chapters: List[Dict[str, Any]]) -> str:
    if not chapters:
        return "لم يتم رصد فهرس فصول صريح داخل ملف PDF."
    lines = []
    for ch in chapters[:60]:
        indent = "  - " if ch.get("level", 1) > 1 else "- "
        lines.append(f"{indent}{ch.get('title', '')} (صفحة {ch.get('page', '?')})")
    return "\n".join(lines)


@app.route("/")
def serve_root():
    return send_from_directory(str(PUBLIC_DIR), "index.html")


@app.route("/styles.css")
@app.route("/app.js")
@app.route("/config.js")
def serve_frontend_asset():
    return send_from_directory(str(PUBLIC_DIR), request.path.lstrip("/"))


@app.route("/api/index", methods=["GET"])
@app.route("/api/health", methods=["GET"])
def api_health():
    return jsonify(
        {
            "ok": True,
            "openai_configured": bool(OPENAI_API_KEY),
            "chat_model": OPENAI_CHAT_MODEL,
        }
    )


@app.route("/api/embed", methods=["POST"])
def api_embed():
    data = request.get_json(silent=True) or {}
    texts = data.get("texts") or []
    if not isinstance(texts, list) or not texts:
        return jsonify({"error": "يرجى إرسال مصفوفة نصوص صالحة."}), 400
    if len(texts) > 64:
        return jsonify({"error": "الحد الأقصى للدفعة الواحدة 64 مقطعاً."}), 400

    cleaned = [str(t or "")[:6000] for t in texts]
    try:
        client = _get_client()
        resp = client.embeddings.create(model=OPENAI_EMBEDDING_MODEL, input=cleaned)
        return jsonify({"embeddings": [item.embedding for item in resp.data]})
    except Exception as exc:
        return _format_openai_error(exc)


@app.route("/api/vision-ocr", methods=["POST"])
def api_vision_ocr():
    data = request.get_json(silent=True) or {}
    image_b64 = (data.get("image_base64") or "").strip()
    page_num = int(data.get("page_num") or 1)
    if not image_b64.startswith("data:image/"):
        return jsonify({"error": "صيغة صورة الصفحة غير صالحة."}), 400

    try:
        client = _get_client()
        resp = client.chat.completions.create(
            model=OPENAI_VISION_MODEL,
            temperature=0.0,
            max_tokens=1600,
            messages=[
                {
                    "role": "system",
                    "content": (
                        "أنت أداة دقيقة لاستخراج محتوى صفحات الكتب الدراسية كما هو تماماً. "
                        "استخرج كل النصوص العربية أو الإنجليزية بدقة، وحوّل الجداول إلى Markdown، "
                        "واكتب المعادلات الرياضية بصيغة LaTeX ($...$ أو $$...$$)، "
                        "وصف أي رسومات أو مخططات أو صور علمية باختصار دقيق بناءً على ما يظهر في الصفحة فقط. "
                        "لا تضف أي معلومات من خارج الصفحة."
                    ),
                },
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": f"استخرج كامل محتوى صفحة الكتاب رقم {page_num}:"},
                        {"type": "image_url", "image_url": {"url": image_b64, "detail": "high"}},
                    ],
                },
            ],
        )
        return jsonify({"text": (resp.choices[0].message.content or "").strip()})
    except Exception as exc:
        return _format_openai_error(exc)


@app.route("/api/search-prepare", methods=["POST"])
def api_search_prepare():
    data = request.get_json(silent=True) or {}
    user_message = (data.get("message") or "").strip()
    if not user_message:
        return jsonify({"error": "لا يمكن إرسال رسالة فارغة."}), 400

    history = data.get("history") or []
    book_title = (data.get("book_title") or "").strip()
    if _is_identity_question(user_message):
        return jsonify(
            {
                "standalone_query": user_message,
                "is_pure_greeting": True,
                "is_book_overview": False,
                "response_language": "ar" if _has_arabic(user_message) else "en",
                "query_embedding": [],
            }
        )

    try:
        client = _get_client()
        recent_turns = _format_history(history, limit=4)
        schema = {
            "type": "json_schema",
            "json_schema": {
                "name": "query_context",
                "strict": True,
                "schema": {
                    "type": "object",
                    "properties": {
                        "standalone_query": {"type": "string"},
                        "is_pure_greeting": {"type": "boolean"},
                        "is_book_overview": {"type": "boolean"},
                        "response_language": {"type": "string", "enum": ["ar", "en"]},
                    },
                    "required": [
                        "standalone_query",
                        "is_pure_greeting",
                        "is_book_overview",
                        "response_language",
                    ],
                    "additionalProperties": False,
                },
            },
        }

        messages: List[Dict[str, str]] = [
            {
                "role": "system",
                "content": (
                    "أنت محلل استعلامات تعليمي. مهمتك:\n"
                    "1. تحويل سؤال الطالب الحالي (مع الاستفادة من سياق المحادثة السابقة إن وجد) إلى استعلام بحث مستقل وواضح للبحث داخل الكتاب الدراسي.\n"
                    "2. تحديد هل الرسالة مجرد تحية خالصة (مثل: مرحبا / السلام عليكم / hi) بدون أي سؤال دراسي.\n"
                    "3. تحديد هل يسأل الطالب عن نظرة عامة أو فهرس أو محتويات الكتاب ككل.\n"
                    "4. تحديد لغة رد الطالب المفضلة ('ar' للعربية أو 'en' للإنجليزية)."
                ),
            }
        ]
        if recent_turns:
            hist_text = "\n".join(f"{t['role']}: {t['content'][:450]}" for t in recent_turns)
            messages.append(
                {
                    "role": "user",
                    "content": (
                        f"اسم الكتاب: {book_title}\n"
                        f"سياق المحادثة السابقة:\n{hist_text}\n\n"
                        f"سؤال الطالب الحالي:\n{user_message}"
                    ),
                }
            )
        else:
            messages.append(
                {"role": "user", "content": f"اسم الكتاب: {book_title}\nسؤال الطالب الحالي:\n{user_message}"}
            )

        ctx_resp = client.chat.completions.create(
            model=OPENAI_CHAT_MODEL,
            temperature=0.0,
            response_format=schema,
            messages=messages,
        )
        ctx = json.loads(ctx_resp.choices[0].message.content)

        query_embedding: List[float] = []
        if not ctx.get("is_pure_greeting"):
            q_text = (ctx.get("standalone_query") or user_message)[:6000]
            emb_resp = client.embeddings.create(model=OPENAI_EMBEDDING_MODEL, input=[q_text])
            query_embedding = emb_resp.data[0].embedding

        return jsonify({**ctx, "query_embedding": query_embedding})
    except Exception as exc:
        return _format_openai_error(exc)


@app.route("/api/chat", methods=["POST"])
def api_chat():
    data = request.get_json(silent=True) or {}
    user_message = (data.get("message") or "").strip()
    if not user_message:
        return jsonify({"error": "لا يمكن إرسال رسالة فارغة."}), 400

    book = data.get("book") or {}
    history = data.get("history") or []
    response_language = data.get("response_language") or ("ar" if _has_arabic(user_message) else "en")

    if _is_identity_question(user_message):
        return jsonify(
            {
                "content": _identity_answer(response_language),
                "source_type": "general",
                "citations": [],
                "external_sources": [],
                "retrieved_chunks": [],
            }
        )

    if not book.get("title"):
        if _is_greeting(user_message):
            greeting = (
                f"أهلاً بك! {_identity_answer(response_language)}"
                if response_language == "ar"
                else f"Hello! {_identity_answer(response_language)}"
            )
            return jsonify(
                {
                    "content": greeting,
                    "source_type": "general",
                    "citations": [],
                    "external_sources": [],
                    "retrieved_chunks": [],
                }
            )

        if not OPENAI_API_KEY:
            return _general_search_response(user_message, response_language)

        try:
            client = _get_client()
            messages = [
                {
                    "role": "system",
                    "content": (
                        "أنت منهجي AI، مساعد دراسي يشرح المناهج ويلخص الكتب ويجيب عن الأسئلة العامة. "
                        "عرّف بنفسك دائماً باسم منهجي AI، ولا تدّعِ أنك شخص أو خدمة أخرى. "
                        + (
                            "أجب بالعربية الواضحة."
                            if response_language == "ar"
                            else "Answer in clear English."
                        )
                    ),
                }
            ]
            messages.extend(_format_history(history, limit=8))
            messages.append({"role": "user", "content": user_message[:6000]})
            response = client.chat.completions.create(
                model=OPENAI_CHAT_MODEL,
                temperature=0.4,
                messages=messages,
            )
            answer = (response.choices[0].message.content or "").strip()
            if answer:
                return jsonify(
                    {
                        "content": answer,
                        "source_type": "general",
                        "citations": [],
                        "external_sources": [],
                        "retrieved_chunks": [],
                    }
                )
            return _general_search_response(user_message, response_language)
        except RateLimitError as exc:
            if _is_balance_exhausted(exc):
                return _general_search_response(user_message, response_language, balance_exhausted=True)
            return _format_openai_error(exc)
        except Exception as exc:
            return _format_openai_error(exc)

    retrieved_chunks = data.get("retrieved_chunks") or []
    standalone_query = (data.get("standalone_query") or user_message).strip()
    is_pure_greeting = bool(data.get("is_pure_greeting"))
    is_book_overview = bool(data.get("is_book_overview"))

    if is_pure_greeting:
        welcome = (
            f"أهلاً بك! أنا جاهز لمساعدتك في دراسة كتاب **«{book['title']}»** "
            f"({book.get('page_count', 0)} صفحة).\n\n"
            "يمكنك سؤالي عن أي درس، طلب شرح أو تبسيط، حل التمارين، أو تلخيص الفصول — وسأعتمد على كتابك كمرجع أول دائماً."
            if response_language == "ar"
            else (
                f"Welcome! I am ready to help you study **{book['title']}** "
                f"({book.get('page_count', 0)} pages).\n\n"
                "Ask me to explain lessons, simplify concepts, solve exercises, or summarize chapters—I will always prioritize your textbook first."
            )
        )
        return jsonify(
            {
                "content": welcome,
                "source_type": "book",
                "citations": [],
                "external_sources": [],
                "retrieved_chunks": [],
            }
        )

    try:
        client = _get_client()

        # Stage A: Strict Textbook Grounding
        chunk_blocks: List[str] = []
        for idx, ch in enumerate(retrieved_chunks, start=1):
            page_label = (
                f"{ch['page_start']}"
                if ch["page_start"] == ch["page_end"]
                else f"{ch['page_start']}-{ch['page_end']}"
            )
            meta_parts = [f"مقطع {idx}", f"الصفحة: {page_label}"]
            if ch.get("chapter"):
                meta_parts.append(f"الفصل: {ch['chapter']}")
            if ch.get("lesson"):
                meta_parts.append(f"الدرس: {ch['lesson']}")
            chunk_blocks.append(f"[{' | '.join(meta_parts)}]\n{ch['content']}")

        chunks_context = "\n\n---\n\n".join(chunk_blocks) if chunk_blocks else "لا توجد مقاطع مسترجعة."
        chapters_info = _build_chapters_summary(book.get("chapters") or [])
        lang_instruction = (
            "أجب باللغة العربية الفصحى التعليمية الواضحة."
            if response_language == "ar"
            else "Answer in clear, well-structured educational English."
        )

        stage_a_schema = {
            "type": "json_schema",
            "json_schema": {
                "name": "book_grounding_result",
                "strict": True,
                "schema": {
                    "type": "object",
                    "properties": {
                        "status": {"type": "string", "enum": ["IN_BOOK", "NOT_IN_BOOK"]},
                        "reasoning": {"type": "string"},
                        "answer_markdown": {"type": "string"},
                        "cited_chunk_indices": {"type": "array", "items": {"type": "integer"}},
                        "external_search_query": {"type": "string"},
                    },
                    "required": [
                        "status",
                        "reasoning",
                        "answer_markdown",
                        "cited_chunk_indices",
                        "external_search_query",
                    ],
                    "additionalProperties": False,
                },
            },
        }

        system_a = f"""أنت مساعد تعليمي ذكي متخصص في تدريس كتاب الطالب المرفوع فقط.
اسم الكتاب: {book.get('title', '')} (عدد الصفحات: {book.get('page_count', 0)}).

## القانون الأساسي الصارم (يمنع مخالفته نهائياً):
1. الكتاب الدراسي المرفق مقاطعُه أدناه هو المرجع الأساسي والأول لإجاباتك.
2. ممنوع منعاً باتاً تقديم أي معلومة من معرفتك العامة وكأنها موجودة في الكتاب.
3. متى تختار `status = "IN_BOOK"`:
   - فقط إذا كان موضوع السؤال أو المعلومة أو التمرين أو الدرس موجوداً بالفعل في مقاطع الكتاب المرفقة (أو في فهرس الكتاب المرفق إذا كان السؤال عن محتويات/فصول الكتاب).
   - إذا طلب الطالب شرح درس، تبسيط فكرة، تلخيص فصل، حل تمرين، أو إعطاء مثال إضافي لتوضيح مفهوم **موجود فعلاً في المقاطع المرفقة**: اعتبره `IN_BOOK` واشرحه بدقة اعتماداً على محتوى الكتاب (وإذا أضفت مثالاً توضيحياً لتقريب فكرة الكتاب، وضح عبارة مثل "مثال توضيحي لتقريب الفكرة:" ولا تنسب المثال للكتاب).
   - التزم بذكر أرقام الصفحات والفصول/الدروس **فقط** كما وردت حرفياً في ترويسة المقاطع المرفقة `[مقطع k | الصفحة: ... | الفصل: ...]`. لا تخترع أي رقم صفحة أو اسم فصل غير موجود في المقاطع.
   - أدرج أرقام المقاطع التي اعتمدت عليها في `cited_chunk_indices` (بدءاً من 1).
4. متى تختار `status = "NOT_IN_BOOK"`:
   - إذا كان السؤال عن معلومة أو موضوع أو مفهوم أو سؤال خارج نطاق المقاطع المرفقة من الكتاب، أو إذا كانت المقاطع لا تحتوي على الإجابة الفعلية المطلوبة، أو إذا كان الطالب يتابع سؤالاً سابقاً تمت الإجابة عليه من مصدر خارجي.
   - في هذه الحالة اجعل `answer_markdown` فارغاً، واكتب استعلام بحث دقيق ومباشر في `external_search_query` للبحث عنه في المصادر الخارجية.
5. تنسيق الإجابة:
   - {lang_instruction}
   - استخدم Markdown منظم (عناوين فرعية، نقاط، جداول عند الحاجة)، واكتب المعادلات الرياضية بصيغة LaTeX (`$...$` أو `$$...$$`)، والأكواد داخل كتل برمجية."""

        msgs_a: List[Dict[str, str]] = [{"role": "system", "content": system_a}]
        msgs_a.extend(_format_history(history, limit=6))
        overview_note = "\nملاحظة: يبدو أن الطالب يسأل عن نظرة عامة أو فهرس الكتاب." if is_book_overview else ""
        msgs_a.append(
            {
                "role": "user",
                "content": (
                    f"فهرس/بنية الكتاب المستخرجة:\n{chapters_info}\n\n"
                    f"المقاطع المسترجعة من الكتاب (للاستعلام: {standalone_query}):\n"
                    f"{chunks_context}{overview_note}\n\n"
                    f"سؤال الطالب الحالي:\n{user_message}"
                ),
            }
        )

        resp_a = client.chat.completions.create(
            model=OPENAI_CHAT_MODEL,
            temperature=0.2,
            response_format=stage_a_schema,
            messages=msgs_a,
        )
        stage_a = json.loads(resp_a.choices[0].message.content)

        if stage_a.get("status") == "IN_BOOK" and (stage_a.get("answer_markdown") or "").strip():
            citations: List[Dict[str, Any]] = []
            seen = set()
            for idx in stage_a.get("cited_chunk_indices") or []:
                if 1 <= idx <= len(retrieved_chunks):
                    ch = retrieved_chunks[idx - 1]
                    key = (ch["page_start"], ch["page_end"], ch.get("chapter", ""), ch.get("lesson", ""))
                    if key not in seen:
                        seen.add(key)
                        citations.append(
                            {
                                "page_start": ch["page_start"],
                                "page_end": ch["page_end"],
                                "chapter": ch.get("chapter", ""),
                                "lesson": ch.get("lesson", ""),
                            }
                        )

            exposed_chunks = [
                {
                    "chunk_index": ch.get("chunk_index", 0),
                    "page_start": ch["page_start"],
                    "page_end": ch["page_end"],
                    "chapter": ch.get("chapter", ""),
                    "lesson": ch.get("lesson", ""),
                    "excerpt": ch["content"][:420] + ("..." if len(ch["content"]) > 420 else ""),
                }
                for ch in retrieved_chunks[:4]
            ]

            return jsonify(
                {
                    "content": stage_a["answer_markdown"].strip(),
                    "source_type": "book",
                    "citations": citations,
                    "external_sources": [],
                    "retrieved_chunks": exposed_chunks,
                }
            )

        # Stage B: External Search
        ext_query = (stage_a.get("external_search_query") or standalone_query).strip()
        external_results = _search_external_sources(ext_query, user_text=user_message)
        if external_results:
            source_blocks = [
                f"[مصدر {i}]\nالعنوان: {s['title']}\nالرابط: {s['url']}\nالمحتوى:\n{s.get('content', s.get('snippet', ''))}"
                for i, s in enumerate(external_results, start=1)
            ]
            stage_b_schema = {
                "type": "json_schema",
                "json_schema": {
                    "name": "external_grounding_result",
                    "strict": True,
                    "schema": {
                        "type": "object",
                        "properties": {
                            "found_reliable_answer": {"type": "boolean"},
                            "answer_markdown": {"type": "string"},
                            "used_source_indices": {"type": "array", "items": {"type": "integer"}},
                        },
                        "required": ["found_reliable_answer", "answer_markdown", "used_source_indices"],
                        "additionalProperties": False,
                    },
                },
            }
            system_b = f"""أنت مساعد تعليمي أمين. لم تُوجد إجابة سؤال الطالب في كتابه الدراسي، لذا تم البحث في مصادر خارجية.
القواعد الصارمة:
1. اعتمد في إجابتك على المصادر الخارجية المرفقة أدناه فقط.
2. إذا كانت المصادر المرفقة لا تحتوي على إجابة واضحة ومؤكدة للسؤال، فاجعل `found_reliable_answer = false` ولا تخترع أي معلومة.
3. إذا وُجدت إجابة موثوقة في المصادر المرفقة، اجعل `found_reliable_answer = true` واكتب إجابة تعليمية واضحة ومنسقة بـ Markdown (مع معادلات LaTeX عند الحاجة) واذكر أرقام المصادر المستخدمة في `used_source_indices` (بدءاً من 1).
4. لا تضف سطر الملاحظة التحذيرية بنفسك لأن النظام سيضيفه تلقائياً فوق إجابتك.
5. {lang_instruction}"""

            msgs_b: List[Dict[str, str]] = [{"role": "system", "content": system_b}]
            msgs_b.extend(_format_history(history, limit=4))
            msgs_b.append(
                {
                    "role": "user",
                    "content": f"المصادر الخارجية المتاحة:\n{chr(10).join(['---' + chr(10) + b for b in source_blocks])}\n\nسؤال الطالب:\n{user_message}",
                }
            )
            resp_b = client.chat.completions.create(
                model=OPENAI_CHAT_MODEL,
                temperature=0.2,
                response_format=stage_b_schema,
                messages=msgs_b,
            )
            stage_b = json.loads(resp_b.choices[0].message.content)

            if stage_b.get("found_reliable_answer") and (stage_b.get("answer_markdown") or "").strip():
                valid_sources: List[Dict[str, str]] = []
                seen_urls = set()
                for idx in stage_b.get("used_source_indices") or []:
                    if 1 <= idx <= len(external_results):
                        src = external_results[idx - 1]
                        if src["url"] not in seen_urls:
                            seen_urls.add(src["url"])
                            valid_sources.append(
                                {"title": src["title"], "url": src["url"], "provider": src.get("provider", "web")}
                            )
                if not valid_sources:
                    valid_sources = [
                        {"title": s["title"], "url": s["url"], "provider": s.get("provider", "web")}
                        for s in external_results[:3]
                    ]

                notice_block = (
                    f"> **{OUTSIDE_NOTICE_AR}**"
                    if response_language == "ar"
                    else f"> **{OUTSIDE_NOTICE_EN}**\n> {OUTSIDE_NOTICE_AR}"
                )
                return jsonify(
                    {
                        "content": f"{notice_block}\n\n{stage_b['answer_markdown'].strip()}",
                        "source_type": "external",
                        "citations": [],
                        "external_sources": valid_sources,
                        "retrieved_chunks": [],
                    }
                )

        # Case 3: Not found anywhere
        not_found_msg = NOT_FOUND_AR if response_language == "ar" else f"{NOT_FOUND_EN}\n\n({NOT_FOUND_AR})"
        return jsonify(
            {
                "content": not_found_msg,
                "source_type": "not_found",
                "citations": [],
                "external_sources": [],
                "retrieved_chunks": [],
            }
        )
    except Exception as exc:
        return _format_openai_error(exc)


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=int(os.getenv("PORT", "5050")), debug=False, threaded=True)
