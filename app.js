(() => {
  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
      "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js";
  }

  const uid = (len = 12) =>
    Array.from(crypto.getRandomValues(new Uint8Array(len)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, len);

  // ================= API CLIENT =================
  const API_BASE_URL = String(window.MINHAJ_API_BASE_URL || "").trim().replace(/\/+$/, "");
  const apiUrl = (path) => {
    if (!API_BASE_URL && location.hostname.endsWith(".github.io")) {
      throw new Error("اربط الواجهة بخادم API في ملف config.js لاستخدام المحادثة ورفع الكتب.");
    }
    return `${API_BASE_URL}${path}`;
  };
  const API = {
    async post(url, payload) {
      const resp = await fetch(apiUrl(url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || `خطأ في الخادم (${resp.status})`);
      return data;
    },
    async health() {
      const resp = await fetch(apiUrl("/api/health"));
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return resp.json();
    },
  };

  // ================= INDEXEDDB STORAGE =================
  const Store = (() => {
    const DB_NAME = "minhaj_db_v1";
    const DB_VERSION = 1;
    let dbPromise = null;

    function openDB() {
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains("books")) {
            db.createObjectStore("books", { keyPath: "id" });
          }
          if (!db.objectStoreNames.contains("chunks")) {
            const cs = db.createObjectStore("chunks", { keyPath: "id" });
            cs.createIndex("by_book", "book_id", { unique: false });
          }
          if (!db.objectStoreNames.contains("conversations")) {
            db.createObjectStore("conversations", { keyPath: "id" });
          }
          if (!db.objectStoreNames.contains("messages")) {
            const ms = db.createObjectStore("messages", { keyPath: "id" });
            ms.createIndex("by_conv", "conversation_id", { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return dbPromise;
    }

    async function tx(storeName, mode, fn) {
      const db = await openDB();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction(storeName, mode);
        const store = transaction.objectStore(storeName);
        const result = fn(store);
        transaction.oncomplete = () => resolve(result?._res ?? result);
        transaction.onerror = () => reject(transaction.error);
      });
    }

    function reqPromise(req) {
      return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }

    return {
      async listBooks() {
        const db = await openDB();
        const items = await reqPromise(db.transaction("books", "readonly").objectStore("books").getAll());
        return items.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
      },
      async saveBook(book) {
        const db = await openDB();
        await reqPromise(db.transaction("books", "readwrite").objectStore("books").put(book));
      },
      async saveChunks(chunks) {
        const db = await openDB();
        return new Promise((resolve, reject) => {
          const t = db.transaction("chunks", "readwrite");
          const s = t.objectStore("chunks");
          chunks.forEach((c) => s.put(c));
          t.oncomplete = () => resolve();
          t.onerror = () => reject(t.error);
        });
      },
      async getBookChunks(bookId) {
        const db = await openDB();
        const idx = db.transaction("chunks", "readonly").objectStore("chunks").index("by_book");
        const items = await reqPromise(idx.getAll(bookId));
        return items.sort((a, b) => a.chunk_index - b.chunk_index);
      },
      async deleteBook(bookId) {
        const db = await openDB();
        const chunks = await this.getBookChunks(bookId);
        await new Promise((resolve, reject) => {
          const t = db.transaction(["books", "chunks"], "readwrite");
          t.objectStore("books").delete(bookId);
          const cs = t.objectStore("chunks");
          chunks.forEach((c) => cs.delete(c.id));
          t.oncomplete = () => resolve();
          t.onerror = () => reject(t.error);
        });
      },
      async listConversations() {
        const db = await openDB();
        const items = await reqPromise(
          db.transaction("conversations", "readonly").objectStore("conversations").getAll()
        );
        return items.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
      },
      async saveConversation(conv) {
        const db = await openDB();
        await reqPromise(db.transaction("conversations", "readwrite").objectStore("conversations").put(conv));
      },
      async deleteConversation(convId) {
        const db = await openDB();
        const msgs = await this.getMessages(convId);
        await new Promise((resolve, reject) => {
          const t = db.transaction(["conversations", "messages"], "readwrite");
          t.objectStore("conversations").delete(convId);
          const ms = t.objectStore("messages");
          msgs.forEach((m) => ms.delete(m.id));
          t.oncomplete = () => resolve();
          t.onerror = () => reject(t.error);
        });
      },
      async getMessages(convId) {
        const db = await openDB();
        const idx = db.transaction("messages", "readonly").objectStore("messages").index("by_conv");
        const items = await reqPromise(idx.getAll(convId));
        return items.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
      },
      async saveMessage(msg) {
        const db = await openDB();
        await reqPromise(db.transaction("messages", "readwrite").objectStore("messages").put(msg));
      },
    };
  })();

  // ================= MARKDOWN + KATEX =================
  const MarkdownRenderer = (() => {
    function escapeHtml(str) {
      return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    function extractMathBlocks(text) {
      const tokens = [];
      const pushToken = (expr, displayMode) => {
        const id = `@@MATH_TOKEN_${tokens.length}@@`;
        tokens.push({ id, expr: expr.trim(), displayMode });
        return id;
      };
      const codeTokens = [];
      let working = text.replace(/```[\s\S]*?```|`[^`\n]+`/g, (match) => {
        const cid = `@@CODE_TOKEN_${codeTokens.length}@@`;
        codeTokens.push({ cid, match });
        return cid;
      });

      working = working.replace(/\$\$([\s\S]+?)\$\$/g, (_, expr) => pushToken(expr, true));
      working = working.replace(/\\\[([\s\S]+?)\\\]/g, (_, expr) => pushToken(expr, true));
      working = working.replace(/\\\(([\s\S]+?)\\\)/g, (_, expr) => pushToken(expr, false));
      working = working.replace(/(?<!\\)\$([^\s$\n][^$\n]*?)(?<!\\)\$/g, (_, expr) =>
        pushToken(expr, false)
      );

      for (const item of codeTokens) {
        working = working.replace(item.cid, item.match);
      }
      return { working, tokens };
    }

    function renderMathHtml(expr, displayMode) {
      if (window.katex && typeof window.katex.renderToString === "function") {
        try {
          return window.katex.renderToString(expr, { displayMode, throwOnError: false, strict: false });
        } catch (_) {
          return `<code>${escapeHtml(expr)}</code>`;
        }
      }
      return displayMode ? `<pre>${escapeHtml(expr)}</pre>` : `<code>${escapeHtml(expr)}</code>`;
    }

    function render(markdownText) {
      const raw = String(markdownText || "");
      const { working, tokens } = extractMathBlocks(raw);
      let html =
        window.marked && typeof window.marked.parse === "function"
          ? (window.marked.setOptions({ gfm: true, breaks: true }), window.marked.parse(working))
          : `<p>${escapeHtml(working).replace(/\n/g, "<br>")}</p>`;

      if (window.DOMPurify && typeof window.DOMPurify.sanitize === "function") {
        html = window.DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
      }
      for (const tok of tokens) {
        html = html.split(tok.id).join(renderMathHtml(tok.expr, tok.displayMode));
      }
      return html;
    }

    function enhanceElement(el) {
      if (window.hljs && typeof window.hljs.highlightElement === "function") {
        el.querySelectorAll("pre code").forEach((block) => {
          try {
            window.hljs.highlightElement(block);
          } catch (_) {}
        });
      }
      el.querySelectorAll("a[href]").forEach((a) => {
        a.setAttribute("target", "_blank");
        a.setAttribute("rel", "noopener noreferrer");
      });
    }

    return { render, enhanceElement, escapeHtml };
  })();

  // ================= HYBRID RAG ENGINE (CLIENT VECTOR + BM25) =================
  const HybridRAG = (() => {
    const AR_DIACRITICS = /[\u064B-\u065F\u0670\u0640]/g;
    const PAGE_REF_RE = /(?:صفحة|صفحه|ص\.?|page|pg\.?|p\.?)\s*[:#]?\s*(\d{1,4})/gi;
    const STOP_WORDS = new Set([
      "في", "من", "على", "إلى", "الى", "عن", "مع", "هذا", "هذه", "ذلك", "تلك",
      "التي", "الذي", "ما", "ماذا", "كيف", "لماذا", "أين", "اين", "هل", "متى",
      "كم", "هو", "هي", "هم", "ان", "أن", "إن", "كان", "كانت", "لي", "لك",
      "اشرح", "لخص", "بسط", "اعطني", "حل", "سؤال", "الكتاب", "الدرس", "الفصل",
      "the", "is", "are", "was", "were", "what", "how", "why", "where", "when",
      "which", "who", "in", "on", "at", "to", "for", "of", "and", "or", "a", "an",
      "explain", "summarize", "solve", "book", "chapter", "lesson", "page",
    ]);

    function normalizeText(text) {
      return String(text || "")
        .replace(AR_DIACRITICS, "")
        .replace(/[أإآ]/g, "ا")
        .replace(/ى/g, "ي")
        .replace(/ة/g, "ه")
        .replace(/ؤ/g, "و")
        .replace(/ئ/g, "ي")
        .toLowerCase();
    }

    function tokenize(text) {
      const norm = normalizeText(text);
      const matches = norm.match(/[\u0600-\u06FFa-z0-9]+/g) || [];
      return matches.filter((t) => t.length > 1 && !STOP_WORDS.has(t));
    }

    function extractPageRefs(query) {
      const pages = [];
      let m;
      const re = new RegExp(PAGE_REF_RE.source, "gi");
      while ((m = re.exec(query || "")) !== null) {
        const num = parseInt(m[1], 10);
        if (num >= 1 && num <= 5000 && !pages.includes(num)) pages.push(num);
      }
      return pages;
    }

    function cosineSim(a, b) {
      if (!a || !b || a.length !== b.length) return 0;
      let dot = 0, na = 0, nb = 0;
      for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
      }
      const denom = Math.sqrt(na) * Math.sqrt(nb);
      return denom > 0 ? dot / denom : 0;
    }

    async function retrieve(bookId, query, queryEmbedding, topK = 8) {
      const chunks = await Store.getBookChunks(bookId);
      if (!chunks.length) return [];

      const requestedPages = extractPageRefs(query);
      const qTokens = tokenize(query);
      const df = new Map();
      const docTokens = chunks.map((ch) => {
        const toks = tokenize(`${ch.chapter || ""} ${ch.lesson || ""} ${ch.content}`);
        new Set(toks).forEach((t) => df.set(t, (df.get(t) || 0) + 1));
        return toks;
      });
      const nDocs = chunks.length;
      const avgDl = docTokens.reduce((s, t) => s + t.length, 0) / Math.max(nDocs, 1);

      const lexRaw = new Float32Array(nDocs);
      const k1 = 1.5, b = 0.75;
      if (qTokens.length) {
        for (let i = 0; i < nDocs; i++) {
          const toks = docTokens[i];
          if (!toks.length) continue;
          const tfMap = new Map();
          toks.forEach((t) => tfMap.set(t, (tfMap.get(t) || 0) + 1));
          let score = 0;
          for (const qt of qTokens) {
            const tf = tfMap.get(qt);
            if (!tf) continue;
            const docFreq = df.get(qt) || 0;
            const idf = Math.log((nDocs - docFreq + 0.5) / (docFreq + 0.5) + 1.0);
            score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (toks.length / Math.max(avgDl, 1)))));
          }
          lexRaw[i] = score;
        }
      }

      let maxLex = 0;
      for (let i = 0; i < nDocs; i++) if (lexRaw[i] > maxLex) maxLex = lexRaw[i];
      if (maxLex === 0) maxLex = 1;

      const qTokenSet = new Set(qTokens);
      const scored = chunks.map((ch, idx) => {
        const sem = queryEmbedding && ch.embedding ? cosineSim(queryEmbedding, ch.embedding) : 0;
        const lex = lexRaw[idx] / maxLex;
        let combined = 0.72 * sem + 0.28 * lex;

        for (const p of requestedPages) {
          if (ch.page_start <= p && p <= ch.page_end) combined += 1.25;
          else if (Math.abs(ch.page_start - p) <= 1 || Math.abs(ch.page_end - p) <= 1) combined += 0.35;
        }

        if (qTokens.length) {
          const metaToks = tokenize(`${ch.chapter || ""} ${ch.lesson || ""}`);
          let overlap = 0;
          metaToks.forEach((t) => { if (qTokenSet.has(t)) overlap++; });
          if (overlap > 0) combined += Math.min(0.25, 0.08 * overlap);
        }

        return { ch, combined };
      });

      scored.sort((a, b) => b.combined - a.combined);
      return scored.slice(0, topK).map(({ ch, combined }) => ({
        chunk_index: ch.chunk_index,
        page_start: ch.page_start,
        page_end: ch.page_end,
        chapter: ch.chapter || "",
        lesson: ch.lesson || "",
        content: ch.content,
        score: Number(combined.toFixed(4)),
      }));
    }

    return { retrieve };
  })();

  // ================= PDF ANALYZER (PDF.JS + VISION OCR + CHUNKING) =================
  const PdfAnalyzer = (() => {
    const CHAPTER_RE = [
      /^\s*((?:الفصل|الوحدة|الباب|القسم|المحور)\s+[^\n]{1,70})\s*$/,
      /^\s*((?:Chapter|Unit|Module|Part)\s+\d*[:.\-\s]*[^\n]{0,70})\s*$/i,
    ];
    const LESSON_RE = [
      /^\s*((?:الدرس|الموضوع|المبحث)\s+[^\n]{1,70})\s*$/,
      /^\s*((?:Lesson|Section|Topic)\s+[\d.]*[:.\-\s]*[^\n]{0,70})\s*$/i,
    ];

    function isGarbledText(text) {
      const s = (text || "").trim();
      if (s.length < 40) return true;
      const bad = (s.match(/[\ufffd□]/g) || []).length;
      if (bad / s.length > 0.08) return true;
      const meaningful = (s.match(/[\u0600-\u06FFa-zA-Z0-9]/g) || []).length;
      return meaningful / s.length < 0.25;
    }

    function detectHeading(text, patterns) {
      const lines = (text || "").split(/\r?\n/).slice(0, 15);
      for (const rawLine of lines) {
        const line = rawLine.replace(/\s+/g, " ").trim();
        if (!line || line.length > 85) continue;
        for (const pat of patterns) {
          const m = line.match(pat);
          if (m) return m[1].trim();
        }
      }
      return "";
    }

    async function extractOutline(pdf) {
      const pageMeta = new Map();
      const chapters = [];
      try {
        const outline = await pdf.getOutline();
        if (!outline || !outline.length) return { pageMeta, chapters };

        let curChapter = "";
        let curLesson = "";
        async function walk(items, level) {
          for (const item of items) {
            let pageNum = null;
            try {
              let dest = item.dest;
              if (typeof dest === "string") dest = await pdf.getDestination(dest);
              if (Array.isArray(dest) && dest[0]) {
                const idx = await pdf.getPageIndex(dest[0]);
                pageNum = idx + 1;
              }
            } catch (_) {}

            const title = String(item.title || "").replace(/\s+/g, " ").trim();
            if (title && pageNum) {
              if (level === 1) {
                curChapter = title;
                curLesson = "";
              } else {
                curLesson = title;
                if (!curChapter) curChapter = title;
              }
              chapters.push({ title, page: pageNum, level });
              pageMeta.set(pageNum, { chapter: curChapter, lesson: curLesson });
            }
            if (item.items && item.items.length) await walk(item.items, level + 1);
          }
        }
        await walk(outline, 1);
      } catch (_) {}
      return { pageMeta, chapters };
    }

    function extractLinesFromTextContent(tc) {
      const linesMap = new Map();
      for (const item of tc.items || []) {
        if (!item.str) continue;
        const y = Math.round((item.transform?.[5] || 0) / 4);
        if (!linesMap.has(y)) linesMap.set(y, []);
        linesMap.get(y).push(item.str);
      }
      const ys = Array.from(linesMap.keys()).sort((a, b) => b - a);
      return ys.map((y) => linesMap.get(y).join(" ").replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
    }

    async function pageHasImages(page) {
      try {
        const ops = await page.getOperatorList();
        const OPS = window.pdfjsLib.OPS;
        return ops.fnArray.some(
          (fn) => fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject
        );
      } catch (_) {
        return false;
      }
    }

    async function renderPageDataUrl(page) {
      const viewport = page.getViewport({ scale: 1.45 });
      const canvas = document.createElement("canvas");
      canvas.width = Math.min(viewport.width, 1600);
      canvas.height = Math.round(viewport.height * (canvas.width / viewport.width));
      const scaleFactor = canvas.width / viewport.width;
      const vp = page.getViewport({ scale: 1.45 * scaleFactor });
      const ctx = canvas.getContext("2d");
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      return canvas.toDataURL("image/jpeg", 0.82);
    }

    function splitIntoChunks(bookId, pagesData, chunkSize = 1000, overlap = 160) {
      const chunks = [];
      let chunkIndex = 0;

      const pushChunk = (p, content) => {
        chunks.push({
          id: `${bookId}_${chunkIndex}`,
          book_id: bookId,
          chunk_index: chunkIndex,
          page_start: p.page,
          page_end: p.page,
          chapter: p.chapter,
          lesson: p.lesson,
          content,
          has_images: p.hasImages,
          embedding: null,
        });
        chunkIndex++;
      };

      for (const p of pagesData) {
        const text = (p.text || "").trim();
        if (!text) continue;
        if (text.length <= chunkSize) {
          pushChunk(p, text);
          continue;
        }
        const paras = text.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
        let buffer = "";
        for (const para of paras) {
          if (para.length > chunkSize) {
            if (buffer) { pushChunk(p, buffer.trim()); buffer = ""; }
            let start = 0;
            while (start < para.length) {
              const end = Math.min(start + chunkSize, para.length);
              const piece = para.slice(start, end).trim();
              if (piece) pushChunk(p, piece);
              if (end >= para.length) break;
              start = Math.max(0, end - overlap);
            }
            continue;
          }
          const cand = buffer ? `${buffer}\n\n${para}` : para;
          if (cand.length <= chunkSize) {
            buffer = cand;
          } else {
            pushChunk(p, buffer.trim());
            const tail = buffer.length > overlap ? buffer.slice(-overlap).trim() : "";
            buffer = tail ? `${tail}\n\n${para}` : para;
          }
        }
        if (buffer.trim()) pushChunk(p, buffer.trim());
      }
      return chunks;
    }

    async function processFile({ file, customTitle, enableVision, onProgress }) {
      if (!window.pdfjsLib) throw new Error("مكتبة قراءة PDF غير محملة، تحقق من اتصال الإنترنت.");

      onProgress(5, "جارٍ فتح ملف PDF وقراءة الفهرس...");
      const buf = await file.arrayBuffer();
      const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
      const pageCount = pdf.numPages;
      if (!pageCount) throw new Error("ملف PDF فارغ.");

      const { pageMeta, chapters } = await extractOutline(pdf);
      const detectedChapters = [...chapters];
      const pagesData = [];
      let curChapter = "";
      let curLesson = "";
      let visionUsed = 0;
      const maxVisionPages = 15;

      for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
        const page = await pdf.getPage(pageNum);
        if (pageMeta.has(pageNum)) {
          const m = pageMeta.get(pageNum);
          if (m.chapter) curChapter = m.chapter;
          if (m.lesson) curLesson = m.lesson;
        }

        const tc = await page.getTextContent();
        let text = extractLinesFromTextContent(tc);
        const hasImgs = await pageHasImages(page);

        const needsVision =
          enableVision &&
          visionUsed < maxVisionPages &&
          (isGarbledText(text) || (hasImgs && text.trim().length < 220));

        if (needsVision) {
          try {
            onProgress(
              10 + Math.round((pageNum / pageCount) * 45),
              `تحليل الصفحة ${pageNum}/${pageCount} بالرؤية الذكية (صور/معادلات/جداول)...`
            );
            const dataUrl = await renderPageDataUrl(page);
            const ocrRes = await API.post("/api/vision-ocr", { image_base64: dataUrl, page_num: pageNum });
            if (ocrRes.text) {
              if (isGarbledText(text) || ocrRes.text.length > text.length) text = ocrRes.text;
              else text = `${text}\n\n[محتوى مرئي/معادلات مستخرجة من الصفحة]:\n${ocrRes.text}`;
              visionUsed++;
            }
          } catch (err) {
            if (String(err.message).includes("429") || String(err.message).includes("رصيد")) throw err;
          }
        }

        if (!chapters.length) {
          const chHit = detectHeading(text, CHAPTER_RE);
          if (chHit && chHit !== curChapter) {
            curChapter = chHit;
            curLesson = "";
            detectedChapters.push({ title: chHit, page: pageNum, level: 1 });
          }
          const lsHit = detectHeading(text, LESSON_RE);
          if (lsHit && lsHit !== curLesson) {
            curLesson = lsHit;
            detectedChapters.push({ title: lsHit, page: pageNum, level: 2 });
          }
        }

        pagesData.push({ page: pageNum, chapter: curChapter, lesson: curLesson, text, hasImages: hasImgs });

        if (pageNum % 4 === 0 || pageNum === pageCount) {
          onProgress(10 + Math.round((pageNum / pageCount) * 45), `تمت قراءة الصفحة ${pageNum} من ${pageCount}...`);
        }
      }

      const bookId = uid(12);
      const chunks = splitIntoChunks(bookId, pagesData);
      if (!chunks.length) throw new Error("تعذر استخراج نصوص قابلة للقراءة من ملف PDF.");

      onProgress(60, `جارٍ بناء فهرس البحث الذكي (${chunks.length} مقطع)...`);
      const batchSize = 32;
      for (let i = 0; i < chunks.length; i += batchSize) {
        const batch = chunks.slice(i, i + batchSize);
        const texts = batch.map((c) => {
          const hdr = [`صفحة ${c.page_start}`];
          if (c.chapter) hdr.push(`الفصل: ${c.chapter}`);
          if (c.lesson) hdr.push(`الدرس: ${c.lesson}`);
          return `[${hdr.join(" | ")}]\n${c.content.slice(0, 6000)}`;
        });
        const embRes = await API.post("/api/embed", { texts });
        embRes.embeddings.forEach((vec, idx) => {
          batch[idx].embedding = new Float32Array(vec);
        });
        const pct = 60 + Math.round((Math.min(i + batchSize, chunks.length) / chunks.length) * 35);
        onProgress(pct, `فهرسة المقاطع (${Math.min(i + batchSize, chunks.length)}/${chunks.length})...`);
      }

      const rawName = file.name.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ").trim();
      const book = {
        id: bookId,
        title: (customTitle || rawName || "كتاب دراسي").slice(0, 160),
        filename: file.name,
        page_count: pageCount,
        chunk_count: chunks.length,
        chapters: detectedChapters.slice(0, 150),
        vision_pages_used: visionUsed,
        created_at: new Date().toISOString(),
      };

      onProgress(98, "جارٍ حفظ الكتاب في مكتبتك...");
      await Store.saveBook(book);
      await Store.saveChunks(chunks);
      onProgress(100, "الكتاب جاهز للدراسة!");
      return book;
    }

    return { processFile };
  })();

  // ================= UI STATE & CONTROLLER =================
  const state = {
    books: [],
    conversations: [],
    activeBookId: null,
    activeConversationId: null,
    messages: [],
    isSending: false,
    isUploading: false,
    thinkingLabel: "جارٍ البحث في صفحات الكتاب والتحقق من المرجع...",
    modalMode: "new",
    modalSelectedFile: null,
  };

  const $ = (id) => document.getElementById(id);
  const landingView = $("landing-view");
  const workspaceView = $("workspace-view");
  const landingWorkspaceBtn = $("landing-workspace-btn");
  const landingGeneralChatBtn = $("landing-general-chat-btn");
  const landingDropzone = $("landing-dropzone");
  const landingFileInput = $("landing-file-input");
  const landingBookTitle = $("landing-book-title");
  const landingVisionToggle = $("landing-vision-toggle");
  const landingProgressBox = $("landing-progress-box");
  const landingProgressStatus = $("landing-progress-status");
  const landingProgressPct = $("landing-progress-pct");
  const landingProgressBar = $("landing-progress-bar");
  const landingLibrarySection = $("landing-library-section");
  const landingBooksGrid = $("landing-books-grid");

  const sidebar = $("sidebar");
  const sidebarBackdrop = $("sidebar-backdrop");
  const activeBookSelect = $("active-book-select");
  const activeBookMeta = $("active-book-meta");
  const sidebarBookProgress = $("sidebar-book-progress");
  const sidebarProgressStatus = $("sidebar-progress-status");
  const sidebarProgressPct = $("sidebar-progress-pct");
  const sidebarProgressBar = $("sidebar-progress-bar");
  const conversationsList = $("conversations-list");
  const topbarBookName = $("topbar-book-name");
  const chatMessages = $("chat-messages");
  const chatForm = $("chat-form");
  const chatInput = $("chat-input");
  const sendBtn = $("send-btn");

  const chaptersModalBody = $("chapters-modal-body");
  const uploadModalTitle = $("upload-modal-title");
  const modalDropzone = $("modal-dropzone");
  const modalFileInput = $("modal-file-input");
  const modalSelectedFile = $("modal-selected-file");
  const modalBookTitle = $("modal-book-title");
  const modalVisionToggle = $("modal-vision-toggle");
  const modalUploadSubmit = $("modal-upload-submit");

  function showToast(msg, isError = false) {
    const toast = document.createElement("div");
    toast.className = `toast ${isError ? "error" : ""}`;
    toast.textContent = msg;
    $("toast-container").appendChild(toast);
    setTimeout(() => toast.remove(), 4500);
  }

  function initTheme() {
    document.documentElement.setAttribute("data-theme", localStorage.getItem("minhaj_theme") || "light");
  }
  function toggleTheme() {
    const next = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("minhaj_theme", next);
  }
  $("theme-toggle-landing").addEventListener("click", toggleTheme);
  $("theme-toggle-workspace").addEventListener("click", toggleTheme);

  function openModal(id) { $(id).classList.remove("hidden"); }
  function closeModal(id) { $(id).classList.add("hidden"); }
  document.querySelectorAll("[data-close-modal]").forEach((el) => {
    el.addEventListener("click", () => closeModal(el.getAttribute("data-close-modal")));
  });

  function closeSidebarMobile() {
    sidebar.classList.remove("open");
    sidebarBackdrop.classList.add("hidden");
  }
  $("mobile-menu-btn").addEventListener("click", () => {
    sidebar.classList.add("open");
    sidebarBackdrop.classList.remove("hidden");
  });
  sidebarBackdrop.addEventListener("click", closeSidebarMobile);
  $("go-home-btn").addEventListener("click", showLanding);
  landingWorkspaceBtn.addEventListener("click", showWorkspace);

  async function openGeneralChat() {
    state.activeBookId = null;
    const conversation = state.conversations.find((item) => !item.book_id);
    if (conversation) await loadConversation(conversation.id);
    else await createNewConversationForActiveBook();
    showWorkspace();
  }
  landingGeneralChatBtn.addEventListener("click", openGeneralChat);
  $("general-chat-btn").addEventListener("click", async () => {
    await openGeneralChat();
    closeSidebarMobile();
    chatInput.focus();
  });

  function getActiveBook() {
    return state.books.find((b) => b.id === state.activeBookId) || null;
  }

  async function refreshLibrary() {
    state.books = await Store.listBooks();
    state.conversations = await Store.listConversations();
    if (!state.activeBookId && state.books.length) state.activeBookId = state.books[0].id;
    else if (state.activeBookId && !state.books.some((b) => b.id === state.activeBookId)) {
      state.activeBookId = state.books[0]?.id || null;
    }
    landingWorkspaceBtn.classList.toggle("hidden", state.books.length === 0);
  }

  function showLanding() {
    landingView.classList.remove("hidden");
    workspaceView.classList.add("hidden");
    renderLandingLibrary();
  }
  function showWorkspace() {
    landingView.classList.add("hidden");
    workspaceView.classList.remove("hidden");
    renderWorkspaceState();
  }

  function renderLandingLibrary() {
    if (!state.books.length) {
      landingLibrarySection.classList.add("hidden");
      return;
    }
    landingLibrarySection.classList.remove("hidden");
    landingBooksGrid.innerHTML = "";
    state.books.forEach((book) => {
      const tile = document.createElement("div");
      tile.className = "book-tile";
      tile.innerHTML = `
        <div>
          <div class="book-tile-title">${MarkdownRenderer.escapeHtml(book.title)}</div>
          <div class="book-tile-meta">${book.page_count} صفحة • ${book.chunk_count} مقطع معرفي</div>
        </div>
        <div class="book-tile-actions">
          <button class="btn btn-primary open-book-btn" type="button" style="flex:1; padding:8px 12px; font-size:0.84rem;">الدراسة من الكتاب</button>
          <button class="btn btn-ghost del-book-tile-btn" type="button" style="padding:8px 12px; font-size:0.84rem;">حذف</button>
        </div>
      `;
      tile.querySelector(".open-book-btn").addEventListener("click", async () => {
        state.activeBookId = book.id;
        const conv = state.conversations.find((c) => c.book_id === book.id);
        if (conv) await loadConversation(conv.id);
        else await createNewConversationForActiveBook();
        showWorkspace();
      });
      tile.querySelector(".del-book-tile-btn").addEventListener("click", async () => {
        if (!confirm(`هل تريد حذف كتاب "${book.title}"؟`)) return;
        await Store.deleteBook(book.id);
        await refreshLibrary();
        renderLandingLibrary();
        showToast("تم حذف الكتاب.");
      });
      landingBooksGrid.appendChild(tile);
    });
  }

  async function handlePdfUpload({ file, title, enableVision, replaceBookId = "", fromLanding = false }) {
    if (!file || state.isUploading) return;
    if (!file.name.toLowerCase().endsWith(".pdf")) {
      showToast("يرجى اختيار ملف بصيغة PDF فقط.", true);
      return;
    }

    state.isUploading = true;
    const updateProg = (pct, msg) => {
      if (fromLanding) {
        landingProgressBox.classList.remove("hidden");
        landingProgressStatus.textContent = msg;
        landingProgressPct.textContent = `${pct}%`;
        landingProgressBar.style.width = `${pct}%`;
      } else {
        sidebarBookProgress.classList.remove("hidden");
        sidebarProgressStatus.textContent = msg;
        sidebarProgressPct.textContent = `${pct}%`;
        sidebarProgressBar.style.width = `${pct}%`;
      }
    };

    try {
      const book = await PdfAnalyzer.processFile({
        file,
        customTitle: title,
        enableVision,
        onProgress: updateProg,
      });

      if (replaceBookId) {
        await Store.deleteBook(replaceBookId);
      }
      await refreshLibrary();
      state.activeBookId = book.id;
      await createNewConversationForActiveBook();
      showToast(`الكتاب "${book.title}" جاهز للدراسة!`);

      if (fromLanding) {
        landingProgressBox.classList.add("hidden");
        landingBookTitle.value = "";
        showWorkspace();
      } else {
        sidebarBookProgress.classList.add("hidden");
        renderWorkspaceState();
      }
    } catch (err) {
      if (err.message === "نفذ الرصيد") {
        showToast("نفذ الرصيد", true);
        await openGeneralChat();
      } else {
        showToast(err.message || "تعذر تحليل ملف PDF.", true);
      }
      landingProgressBox.classList.add("hidden");
      sidebarBookProgress.classList.add("hidden");
    } finally {
      state.isUploading = false;
    }
  }

  landingDropzone.addEventListener("click", () => landingFileInput.click());
  landingDropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); landingFileInput.click(); }
  });
  landingDropzone.addEventListener("dragover", (e) => { e.preventDefault(); landingDropzone.classList.add("dragover"); });
  landingDropzone.addEventListener("dragleave", () => landingDropzone.classList.remove("dragover"));
  landingDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    landingDropzone.classList.remove("dragover");
    const file = e.dataTransfer?.files?.[0];
    if (file) handlePdfUpload({ file, title: landingBookTitle.value.trim(), enableVision: landingVisionToggle.checked, fromLanding: true });
  });
  landingFileInput.addEventListener("change", () => {
    const file = landingFileInput.files?.[0];
    if (file) {
      handlePdfUpload({ file, title: landingBookTitle.value.trim(), enableVision: landingVisionToggle.checked, fromLanding: true });
      landingFileInput.value = "";
    }
  });

  function renderBookPanel() {
    activeBookSelect.innerHTML = "";
    const generalOption = document.createElement("option");
    generalOption.value = "";
    generalOption.textContent = "محادثة عامة بدون كتاب";
    generalOption.selected = !state.activeBookId;
    activeBookSelect.appendChild(generalOption);
    if (!state.books.length) {
      activeBookMeta.textContent = "يمكنك طرح أي سؤال عام";
      topbarBookName.textContent = "محادثة عامة";
      return;
    }
    state.books.forEach((b) => {
      const opt = document.createElement("option");
      opt.value = b.id;
      opt.textContent = b.title;
      if (b.id === state.activeBookId) opt.selected = true;
      activeBookSelect.appendChild(opt);
    });
    const book = getActiveBook();
    if (!book) {
      activeBookMeta.textContent = "يمكنك طرح أي سؤال عام";
      topbarBookName.textContent = "محادثة عامة";
      return;
    }
    topbarBookName.textContent = book.title;
    const visionNote = book.vision_pages_used > 0 ? ` • رؤية ذكية (${book.vision_pages_used} ص)` : "";
    activeBookMeta.textContent = `${book.page_count} صفحة • ${book.chunk_count} مقطع${visionNote}`;
  }

  function renderConversationsList() {
    conversationsList.innerHTML = "";
    if (!state.conversations.length) {
      conversationsList.innerHTML = `<div class="muted-note" style="padding:10px; font-size:0.82rem;">لا توجد محادثات بعد.</div>`;
      return;
    }
    const bookMap = new Map(state.books.map((b) => [b.id, b.title]));
    state.conversations.forEach((conv) => {
      const item = document.createElement("div");
      item.className = `conv-item ${conv.id === state.activeConversationId ? "active" : ""}`;
      item.innerHTML = `
        <div class="conv-info">
          <div class="conv-title">${MarkdownRenderer.escapeHtml(conv.title)}</div>
          <div class="conv-book">${MarkdownRenderer.escapeHtml(bookMap.get(conv.book_id) || conv.book_title || "بدون كتاب")}</div>
        </div>
        <button class="conv-del-btn" type="button" title="حذف المحادثة">&times;</button>
      `;
      item.addEventListener("click", async (e) => {
        if (e.target.closest(".conv-del-btn")) return;
        await loadConversation(conv.id);
        closeSidebarMobile();
      });
      item.querySelector(".conv-del-btn").addEventListener("click", async (e) => {
        e.stopPropagation();
        await Store.deleteConversation(conv.id);
        state.conversations = await Store.listConversations();
        if (state.activeConversationId === conv.id) {
          state.activeConversationId = null;
          state.messages = [];
          if (state.conversations.length) await loadConversation(state.conversations[0].id);
          else if (state.activeBookId) await createNewConversationForActiveBook();
        }
        renderWorkspaceState();
      });
      conversationsList.appendChild(item);
    });
  }

  function renderMessages() {
    chatMessages.innerHTML = "";
    const book = getActiveBook();
    if (!state.messages.length) {
      const empty = document.createElement("div");
      empty.className = "chat-empty";
      const starters = book
        ? [
            "ما هي الفصول والمواضيع الرئيسية في هذا الكتاب؟",
            "اشرح لي الدرس الأول من الكتاب بأسلوب مبسط مع أمثلة",
            "لخّص لي أهم الأفكار والمصطلحات في بداية الكتاب",
            "اعطني أسئلة تدريبية مع حلولها استناداً إلى الكتاب",
          ]
        : ["من أنت؟", "اشرح لي ظاهرة الاحتباس الحراري", "ما عاصمة اليابان؟", "لخص لي أهمية القراءة"];
      empty.innerHTML = `
        <div class="chat-empty-badge">${book ? `المرجع الأساسي: ${MarkdownRenderer.escapeHtml(book.title)}` : "محادثة عامة • منهجي AI"}</div>
        <h2>${book ? "مرحباً بك في جلسة الدراسة" : "اسأل منهجي AI أي سؤال"}</h2>
        <p>${book ? "اسأل عن محتوى الكتاب أو اطلب شرحاً وتلخيصاً. وإذا لم تتوفر المعلومة فيه، سنبحث عن مصادر خارجية." : "يمكنك طرح أسئلة عامة أو العودة لكتابك. عند تعذر الإجابة الذكية، يعرض لك الموقع نتائج بحث ومصادرها."}</p>
        <div class="starter-grid">
          ${starters.map((item) => `<button class="starter-chip" type="button">${MarkdownRenderer.escapeHtml(item)}</button>`).join("")}
        </div>
      `;
      empty.querySelectorAll(".starter-chip").forEach((chip) => {
        chip.addEventListener("click", () => {
          chatInput.value = chip.textContent.trim();
          updateSendBtnState();
          sendCurrentMessage();
        });
      });
      chatMessages.appendChild(empty);
      return;
    }

    state.messages.forEach((msg) => {
      if (msg.role === "user") {
        const row = document.createElement("div");
        row.className = "msg-row user";
        row.innerHTML = `<div class="user-bubble"></div>`;
        row.querySelector(".user-bubble").textContent = msg.content;
        chatMessages.appendChild(row);
        return;
      }

      const sourceType = msg.source_type || "book";
      const row = document.createElement("div");
      row.className = "msg-row assistant";
      let badgeLabel = "موثّق من الكتاب الدراسي";
      if (sourceType === "external") badgeLabel = "مصدر خارجي — خارج الكتاب";
      else if (sourceType === "general") badgeLabel = "منهجي AI • إجابة عامة";
      else if (sourceType === "not_found") badgeLabel = "لم يتم العثور على إجابة مؤكدة";

      const citationPills = (msg.citations || [])
        .map((c) => {
          const pg = c.page_start === c.page_end ? `ص ${c.page_start}` : `ص ${c.page_start}-${c.page_end}`;
          return `<span class="citation-pill">${MarkdownRenderer.escapeHtml([c.chapter, c.lesson, pg].filter(Boolean).join(" • "))}</span>`;
        })
        .join("");

      const card = document.createElement("div");
      card.className = `assistant-card source-${sourceType}`;
      const extWarning =
        sourceType === "external"
          ? `<div class="external-warning-banner">تنبيه: هذه المعلومة غير موجودة في الكتاب الدراسي، وتم الحصول عليها من مصدر خارجي.</div>`
          : "";

      card.innerHTML = `
        <div class="provenance-bar">
          <span class="prov-badge ${sourceType}">${badgeLabel}</span>
          ${citationPills}
        </div>
        ${extWarning}
        <div class="markdown-body"></div>
      `;

      const bodyEl = card.querySelector(".markdown-body");
      bodyEl.innerHTML = MarkdownRenderer.render(msg.content);
      MarkdownRenderer.enhanceElement(bodyEl);

      if (msg.external_sources && msg.external_sources.length) {
        const extBox = document.createElement("div");
        extBox.className = "ext-sources-box";
        extBox.innerHTML = `<div class="ext-sources-title">المصادر الخارجية المستخدمة:</div>`;
        const list = document.createElement("div");
        list.className = "ext-sources-list";
        msg.external_sources.forEach((src) => {
          const a = document.createElement("a");
          a.className = "ext-source-link";
          a.href = src.url;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.innerHTML = `<span>${MarkdownRenderer.escapeHtml(src.title || src.url)}</span> ↗`;
          list.appendChild(a);
        });
        extBox.appendChild(list);
        card.appendChild(extBox);
      }

      if (msg.retrieved_chunks && msg.retrieved_chunks.length) {
        const details = document.createElement("details");
        details.className = "excerpts-details";
        details.innerHTML = `<summary>عرض المقاطع المرجعية من الكتاب (${msg.retrieved_chunks.length})</summary>`;
        const list = document.createElement("div");
        list.className = "excerpts-list";
        msg.retrieved_chunks.forEach((ch) => {
          const pg = ch.page_start === ch.page_end ? `صفحة ${ch.page_start}` : `صفحة ${ch.page_start}-${ch.page_end}`;
          const item = document.createElement("div");
          item.className = "excerpt-item";
          item.innerHTML = `
            <div class="excerpt-head">${MarkdownRenderer.escapeHtml([pg, ch.chapter, ch.lesson].filter(Boolean).join(" • "))}</div>
            <div>${MarkdownRenderer.escapeHtml(ch.excerpt)}</div>
          `;
          list.appendChild(item);
        });
        details.appendChild(list);
        card.appendChild(details);
      }

      const actions = document.createElement("div");
      actions.className = "msg-actions";
      actions.innerHTML = `
        <button class="msg-action-btn copy-btn" type="button">نسخ الإجابة</button>
        <button class="msg-action-btn simplify-btn" type="button">تبسيط الإجابة أكثر</button>
      `;
      const copyBtn = actions.querySelector(".copy-btn");
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(msg.content);
          copyBtn.textContent = "تم النسخ ✓";
          setTimeout(() => (copyBtn.textContent = "نسخ الإجابة"), 1800);
        } catch (_) {
          showToast("تعذر النسخ إلى الحافظة.", true);
        }
      });
      actions.querySelector(".simplify-btn").addEventListener("click", () => {
        if (state.isSending) return;
        chatInput.value = "أعد شرح إجابتك السابقة بطريقة أبسط وأسهل للفهم مع مثال توضيحي.";
        updateSendBtnState();
        sendCurrentMessage();
      });

      card.appendChild(actions);
      row.appendChild(card);
      chatMessages.appendChild(row);
    });

    if (state.isSending) {
      const thinking = document.createElement("div");
      thinking.className = "thinking-card";
      thinking.innerHTML = `
        <div class="pulse-dots"><span></span><span></span><span></span></div>
        <span>${MarkdownRenderer.escapeHtml(state.thinkingLabel)}</span>
      `;
      chatMessages.appendChild(thinking);
    }
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }

  function renderWorkspaceState() {
    renderBookPanel();
    renderConversationsList();
    renderMessages();
    updateSendBtnState();
  }

  async function createNewConversationForActiveBook() {
    const book = getActiveBook();
    const now = new Date().toISOString();
    const conv = {
      id: uid(12),
      book_id: book ? book.id : null,
      book_title: book ? book.title : "",
      title: book ? `دراسة: ${book.title}`.slice(0, 75) : "محادثة دراسية جديدة",
      created_at: now,
      updated_at: now,
    };
    await Store.saveConversation(conv);
    state.conversations = await Store.listConversations();
    state.activeConversationId = conv.id;
    state.messages = [];
    renderWorkspaceState();
  }

  async function loadConversation(convId) {
    const conv = state.conversations.find((c) => c.id === convId);
    if (!conv) return;
    state.activeConversationId = convId;
    state.activeBookId = conv.book_id && state.books.some((b) => b.id === conv.book_id) ? conv.book_id : null;
    state.messages = await Store.getMessages(convId);
    renderWorkspaceState();
  }

  function updateSendBtnState() {
    sendBtn.disabled = state.isSending || !chatInput.value.trim();
  }

  async function sendCurrentMessage() {
    const text = chatInput.value.trim();
    const book = getActiveBook();
    if (!text || state.isSending) return;

    if (!state.activeConversationId) await createNewConversationForActiveBook();
    const convId = state.activeConversationId;
    const priorMessages = [...state.messages];

    const userMsg = {
      id: uid(14),
      conversation_id: convId,
      role: "user",
      content: text,
      created_at: new Date().toISOString(),
    };

    state.messages.push(userMsg);
    chatInput.value = "";
    chatInput.style.height = "auto";
    state.isSending = true;
    state.thinkingLabel = book
      ? "جارٍ فهم السؤال والبحث في صفحات الكتاب..."
      : "جارٍ إعداد الإجابة العامة والبحث عن المصادر...";
    renderWorkspaceState();

    try {
      const prep = book
        ? await API.post("/api/search-prepare", {
            message: text,
            history: priorMessages.slice(-6),
            book_title: book.title,
          })
        : {
            standalone_query: text,
            is_pure_greeting: false,
            is_book_overview: false,
            response_language: /[\u0600-\u06FF]/.test(text) ? "ar" : "en",
          };

      let retrievedChunks = [];
      if (book && !prep.is_pure_greeting) {
        retrievedChunks = await HybridRAG.retrieve(
          book.id,
          prep.standalone_query || text,
          prep.query_embedding,
          8
        );
      }

      state.thinkingLabel = book ? "جارٍ التحقق من الكتاب وصياغة الإجابة..." : "جارٍ صياغة الإجابة...";
      renderMessages();

      const res = await API.post("/api/chat", {
        book: book ? { title: book.title, page_count: book.page_count, chapters: book.chapters || [] } : null,
        history: priorMessages.slice(-8),
        message: text,
        standalone_query: prep.standalone_query || text,
        response_language: prep.response_language || "ar",
        is_pure_greeting: Boolean(prep.is_pure_greeting),
        is_book_overview: Boolean(prep.is_book_overview),
        retrieved_chunks: retrievedChunks,
      });
      if (res.balance_exhausted) showToast("نفذ الرصيد", true);

      const assistantMsg = {
        id: uid(14),
        conversation_id: convId,
        role: "assistant",
        content: res.content,
        source_type: res.source_type,
        citations: res.citations || [],
        external_sources: res.external_sources || [],
        retrieved_chunks: res.retrieved_chunks || [],
        created_at: new Date().toISOString(),
      };

      await Store.saveMessage(userMsg);
      await Store.saveMessage(assistantMsg);
      state.messages.push(assistantMsg);

      const conv = state.conversations.find((c) => c.id === convId);
      if (conv) {
        if (priorMessages.length === 0) {
          conv.title = text.replace(/\s+/g, " ").trim().slice(0, 52) + (text.length > 52 ? "..." : "");
        }
        conv.book_id = book ? book.id : null;
        conv.book_title = book ? book.title : "";
        conv.updated_at = new Date().toISOString();
        await Store.saveConversation(conv);
        state.conversations = await Store.listConversations();
      }
    } catch (err) {
      state.messages.pop();
      chatInput.value = text;
      if (err.message === "نفذ الرصيد" && book) {
        showToast("نفذ الرصيد", true);
        state.activeBookId = null;
        await createNewConversationForActiveBook();
      } else {
        showToast(err.message || "تعذر توليد الإجابة.", true);
      }
    } finally {
      state.isSending = false;
      renderWorkspaceState();
      chatInput.focus();
    }
  }

  chatForm.addEventListener("submit", (e) => { e.preventDefault(); sendCurrentMessage(); });
  chatInput.addEventListener("input", () => {
    chatInput.style.height = "auto";
    chatInput.style.height = Math.min(chatInput.scrollHeight, 160) + "px";
    updateSendBtnState();
  });
  chatInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!sendBtn.disabled) sendCurrentMessage();
    }
  });

  $("new-chat-btn").addEventListener("click", async () => {
    await createNewConversationForActiveBook();
    closeSidebarMobile();
    chatInput.focus();
  });

  activeBookSelect.addEventListener("change", async () => {
    const newId = activeBookSelect.value;
    if (!newId) {
      await openGeneralChat();
      return;
    }
    state.activeBookId = newId;
    const match = state.conversations.find((c) => c.book_id === newId);
    if (match) await loadConversation(match.id);
    else await createNewConversationForActiveBook();
    renderWorkspaceState();
  });

  $("chapters-btn").addEventListener("click", () => {
    const book = getActiveBook();
    if (!book) return;
    chaptersModalBody.innerHTML = "";
    const chaps = book.chapters || [];
    if (!chaps.length) {
      chaptersModalBody.innerHTML = `<p class="muted-note">لم يحتوي ملف PDF على فهرس فصول صريح، ويمكنك سؤال المساعد عن أي موضوع أو رقم صفحة مباشرة.</p>`;
    } else {
      chaps.forEach((ch) => {
        const row = document.createElement("div");
        row.className = `chapter-row ${ch.level > 1 ? "sub" : ""}`;
        row.innerHTML = `<span>${MarkdownRenderer.escapeHtml(ch.title)}</span><span class="citation-pill">ص ${ch.page}</span>`;
        row.addEventListener("click", () => {
          closeModal("chapters-modal");
          chatInput.value = `اشرح لي "${ch.title}" الموجود في صفحة ${ch.page} من الكتاب.`;
          updateSendBtnState();
          chatInput.focus();
        });
        chaptersModalBody.appendChild(row);
      });
    }
    openModal("chapters-modal");
  });

  $("delete-book-btn").addEventListener("click", async () => {
    const book = getActiveBook();
    if (!book || !confirm(`هل أنت متأكد من حذف كتاب "${book.title}"؟`)) return;
    await Store.deleteBook(book.id);
    await refreshLibrary();
    showToast("تم حذف الكتاب.");
    if (!state.books.length) showLanding();
    else { await createNewConversationForActiveBook(); renderWorkspaceState(); }
  });

  function openUploadModal(mode) {
    state.modalMode = mode;
    state.modalSelectedFile = null;
    modalFileInput.value = "";
    modalBookTitle.value = "";
    modalSelectedFile.textContent = "لم يتم اختيار ملف بعد";
    modalUploadSubmit.disabled = true;
    uploadModalTitle.textContent = mode === "replace" ? "استبدال الكتاب الدراسي الحالي" : "رفع كتاب دراسي جديد";
    openModal("upload-modal");
  }
  $("upload-new-book-btn").addEventListener("click", () => openUploadModal("new"));
  $("replace-book-btn").addEventListener("click", () => openUploadModal("replace"));
  $("attach-pdf-btn").addEventListener("click", () => openUploadModal("new"));

  modalDropzone.addEventListener("click", () => modalFileInput.click());
  modalDropzone.addEventListener("dragover", (e) => { e.preventDefault(); modalDropzone.classList.add("dragover"); });
  modalDropzone.addEventListener("dragleave", () => modalDropzone.classList.remove("dragover"));
  modalDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    modalDropzone.classList.remove("dragover");
    const file = e.dataTransfer?.files?.[0];
    if (file) setModalFile(file);
  });
  modalFileInput.addEventListener("change", () => {
    const file = modalFileInput.files?.[0];
    if (file) setModalFile(file);
  });
  function setModalFile(file) {
    if (!file.name.toLowerCase().endsWith(".pdf")) {
      showToast("يرجى اختيار ملف PDF صالح.", true);
      return;
    }
    state.modalSelectedFile = file;
    modalSelectedFile.textContent = `${file.name} (${(file.size / (1024 * 1024)).toFixed(2)} MB)`;
    modalUploadSubmit.disabled = false;
  }
  modalUploadSubmit.addEventListener("click", async () => {
    if (!state.modalSelectedFile) return;
    const file = state.modalSelectedFile;
    const title = modalBookTitle.value.trim();
    const enableVision = modalVisionToggle.checked;
    const replaceBookId = state.modalMode === "replace" ? (state.activeBookId || "") : "";
    closeModal("upload-modal");
    await handlePdfUpload({ file, title, enableVision, replaceBookId, fromLanding: false });
  });

  async function bootstrap() {
    initTheme();
    try {
      const h = await API.health();
      if (!h.openai_configured) showToast("خدمات تحليل الكتب غير متاحة حالياً؛ يمكنك استخدام المحادثة العامة.", true);
    } catch (err) {
      showToast(err.message || "تعذر الاتصال بالخادم الخلفي.", true);
    }
    try {
      await refreshLibrary();
      renderLandingLibrary();
    } catch (err) {
      showToast(err.message || "تعذر تحميل مكتبتك المحلية.", true);
    }
  }
  bootstrap();
})();
