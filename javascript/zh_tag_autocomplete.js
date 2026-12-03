// 中文标签补全：输入中文/英文弹出 Danbooru 标签候选，选择后插入英文标签；
// 支持一键把提示词中的中文翻译为标签，并在提示词框下方显示中文预览。
(() => {
    "use strict";

    const DATA_URL = "./zh_tag_autocomplete/tags.json";
    const CAT_NAME = { 0: "通用", 1: "画师", 3: "作品", 4: "角色", 5: "元" };
    const CJK = /[㐀-鿿豈-﫿]/;
    const SEP = /[,，、\n]/;
    // 输入法拼写中途失焦会把拼音残留上屏（如 "chu初音"）
    const PINYIN_RESIDUE = /^[a-z']+\s*(?=[㐀-鿿])/;
    // 这些颜文字类标签保留下划线
    const KEEP_UNDERSCORE = new Set(["0_0", "(o)_(o)", "+_+", "+_-", "._.", "<o>_<o>", "<|>_<|>", "=_=", ">_<", "3_3", "6_9", ">_o", "@_@", "^_^", "o_o", "u_u", "x_x", "|_|", "||_||"]);

    // 数据：每条为 {tag, cat, count, zh, syn[], alias[], note, zhAll, tagL}
    let entries = null;
    let byTag = new Map();
    let byZh = new Map();
    let loading = null;
    let loadError = ""; // 词库加载失败的原因，显示在提示词框下方

    let popup = null;
    // dismissed：按 Esc 关掉了当前词的候选，异步返回的翻译不再把弹窗打开
    let state = { textarea: null, results: [], index: 0, tokenStart: 0, tokenEnd: 0, dismissed: false };
    let suppressInput = false;
    const lastSeen = new WeakMap(); // 文本框 → 上次处理过的内容和光标位置
    let searchTimer = null;

    const opt = (key, dflt) => (typeof opts !== "undefined" && opts[key] !== undefined ? opts[key] : dflt);

    // ---------- 开关 ----------

    // 快捷键切换总开关，并存进 WebUI 的设置
    let toggleSeq = 0;
    async function toggleEnabled() {
        const on = !opt("zhtac_enabled", true);
        const seq = ++toggleSeq;
        opts.zhtac_enabled = on;
        clearTimeout(searchTimer);
        hidePopup();
        if (on) loadData().then(previewAll);
        else removePreviews();
        const key = opt("zhtac_toggle_hotkey", "Alt+Q");
        showToast(on ? "中文标签补全：已开启" : `中文标签补全：已关闭（按 ${key} 再打开）`);
        // 设置页里的勾选框也同步，否则之后点“保存设置”会把开关改回去
        const root = typeof gradioApp === "function" ? gradioApp() : document;
        const box = root.querySelector("#setting_zhtac_enabled input[type=checkbox]");
        if (box && box.checked !== on) box.click();
        try {
            const r = await fetch("./zh_tag_autocomplete/enabled", {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: on }),
            });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const j = await r.json();
            if (!j.saved) throw new Error(j.error || "not saved");
        } catch (err) {
            console.error("[zh-tag-autocomplete] failed to save setting", err);
            if (seq === toggleSeq) showToast(`中文标签补全：已${on ? "开启" : "关闭"}，但没能存进设置，刷新页面后会还原`);
        }
    }

    let toastEl = null;
    let toastTimer = null;
    function showToast(text) {
        if (!toastEl) {
            toastEl = document.createElement("div");
            toastEl.id = "zhtac-toast";
            toastEl.setAttribute("role", "status");
            document.body.appendChild(toastEl);
        }
        toastEl.textContent = text;
        toastEl.style.display = "block";
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toastEl.style.display = "none"; }, 2500);
    }

    // ---------- 数据加载与索引 ----------

    function loadData() {
        if (loading) return loading;
        loadError = "";
        loading = fetch(DATA_URL)
            .then((r) => {
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                return r.json();
            })
            .then((rows) => {
                entries = rows.map(([tag, cat, count, zh, syn, alias, note]) => {
                    const synArr = syn ? syn.split("|") : [];
                    const aliasArr = alias ? alias.split("|") : [];
                    const e = {
                        tag, cat, count, zh, note,
                        syn: synArr,
                        alias: aliasArr,
                        zhAll: [zh, ...synArr].join("|"),
                        tagL: tag.toLowerCase(),
                        aliasL: aliasArr.join("|").toLowerCase(),
                    };
                    byTag.set(tag, e);
                    for (const term of [zh, ...synArr]) {
                        if (!term) continue;
                        const list = byZh.get(term);
                        if (list) list.push(e);
                        else byZh.set(term, [e]);
                    }
                    return e;
                });
                console.log(`[zh-tag-autocomplete] loaded ${entries.length} tags`);
            })
            .catch((err) => {
                console.error("[zh-tag-autocomplete] failed to load tags", err);
                loadError = (err && err.message) || String(err);
                loading = null;
            });
        return loading;
    }

    // ---------- 搜索 ----------

    // 返回 [{e, score, hit}]，score 越小越靠前；hit 为命中的中文词（用于显示）
    function search(query, limit) {
        if (!entries || !query) return [];
        const includeArtists = opt("zhtac_include_artists", true);
        const out = [];
        if (CJK.test(query)) {
            for (const e of entries) {
                if (e.zhAll.indexOf(query) === -1) continue;
                if (e.cat === 1 && !includeArtists) continue;
                let score = 9, hit = "";
                const terms = [e.zh, ...e.syn];
                for (let i = 0; i < terms.length; i++) {
                    const t = terms[i];
                    if (!t) continue;
                    const s = t === query ? (i === 0 ? 0 : 1) : t.startsWith(query) ? 2 : t.includes(query) ? 3 : 9;
                    if (s < score) { score = s; hit = t; }
                }
                out.push({ e, score, hit });
            }
            if (out.length < limit) out.push(...fuzzySearch(query, new Set(out.map((r) => r.e)), includeArtists));
        } else {
            if (!englishSearchEnabled()) return [];
            out.push(...searchEnglish(query, includeArtists));
        }
        out.sort((a, b) => a.score - b.score || b.e.count - a.e.count);
        return out.slice(0, limit);
    }

    // 模糊匹配：子串找不到时（如“头部在画面外” vs “头部出画框”），按字与相邻两字的重合度打分
    function fuzzySearch(query, exclude, includeArtists) {
        const q = query.trim();
        if (q.length < 3) return [];
        const grams = [...new Set(Array.from({ length: q.length - 1 }, (_, i) => q.slice(i, i + 2)))];
        const chars = [...new Set(q)];
        const out = [];
        for (const e of entries) {
            if (exclude.has(e) || !e.zhAll || (e.cat === 1 && !includeArtists)) continue;
            if (!grams.some((g) => e.zhAll.includes(g))) continue; // 快速排除
            let best = 0, hit = "";
            for (const t of [e.zh, ...e.syn]) {
                if (!t) continue;
                const gc = grams.filter((g) => t.includes(g)).length / grams.length;
                const cc = chars.filter((c) => t.includes(c)).length / chars.length;
                // 词本身也要大部分被查询覆盖，避免长词因包含常见字而入选
                const back = [...new Set(t)].filter((c) => q.includes(c)).length / new Set(t).size;
                const s = (gc + cc + back) / 3;
                if (s > best) { best = s; hit = t; }
            }
            if (best >= 0.5) out.push({ e, score: 5 - best, hit });
        }
        return out;
    }

    function searchEnglish(query, includeArtists) {
        const out = [];
        const q = query.toLowerCase().trim().replace(/\s+/g, "_").replace(/\\([()])/g, "$1");
        if (!q) return out;
        for (const e of entries) {
            if (e.cat === 1 && !includeArtists) continue;
            let score = 9, hit = "";
            if (e.tagL === q) score = 0;
            else if (e.tagL.startsWith(q)) score = 1;
            else if (e.aliasL && ("|" + e.aliasL + "|").includes("|" + q + "|")) { score = 1; hit = q; }
            else if (e.tagL.includes("_" + q) || e.tagL.includes("(" + q)) score = 2;
            else if (e.aliasL && e.aliasL.includes(q)) {
                const a = e.alias.find((x) => x.toLowerCase().includes(q));
                const al = a ? a.toLowerCase() : "";
                score = al === q ? 1 : al.startsWith(q) ? 2 : 3;
                hit = a || "";
            } else if (q.length >= 3 && e.tagL.includes(q)) score = 3;
            if (score < 9) out.push({ e, score, hit });
        }
        return out;
    }

    // ---------- 机器翻译（经后端转发） ----------

    const gtCache = new Map(); // 中文 → Promise<译文|null>
    const gtDone = new Map(); // 中文 → 译文（已完成的，供同步读取）
    let offlineUntil = 0;
    let networkStatus = null;

    function browserOffline() {
        return typeof navigator !== "undefined" && navigator.onLine === false;
    }

    function isOffline() {
        return browserOffline() || Date.now() < offlineUntil;
    }

    function updateNetworkStatus() {
        if (typeof document === "undefined" || !document.body) return;
        if (!isOffline()) {
            if (networkStatus) networkStatus.style.display = "none";
            return;
        }
        if (!networkStatus) {
            networkStatus = document.createElement("div");
            networkStatus.id = "zhtac-network-status";
            networkStatus.setAttribute("role", "status");
            document.body.appendChild(networkStatus);
        }
        networkStatus.textContent = "无网络连接，已切换本地翻译，不影响出图";
        networkStatus.style.display = "block";
    }

    function setOffline(offline, retryAfter = 60) {
        offlineUntil = offline ? Date.now() + Math.max(1, retryAfter) * 1000 : 0;
        updateNetworkStatus();
    }

    function requestTranslation(url) {
        if (isOffline()) {
            updateNetworkStatus();
            return Promise.resolve(null);
        }
        return fetch(url)
            .then((r) => {
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                return r.json();
            })
            .then((j) => {
                setOffline(!!(j && j.offline), j && j.retry_after);
                return j;
            })
            .catch(() => {
                setOffline(true);
                return null;
            });
    }

    function googleTranslate(text) {
        text = text.trim();
        if (!text || !opt("zhtac_google_translate", true) || isOffline()) {
            updateNetworkStatus();
            return Promise.resolve(null);
        }
        if (gtCache.has(text)) return gtCache.get(text);
        const p = requestTranslation(`./zh_tag_autocomplete/translate?q=${encodeURIComponent(text)}`)
            .then((j) => {
                const t = j && j.text ? j.text.trim().replace(/[.。]+$/, "").toLowerCase() : null;
                if (t) gtDone.set(text, t);
                else gtCache.delete(text); // 失败不缓存，恢复网络后再试
                return t;
            });
        gtCache.set(text, p);
        return p;
    }

    // 译文 → 标签：译文恰好是标签/别名时（如 "head out of frame"）直接用标签
    function tagForEnglish(en) {
        const e = byTag.get(normalizeTag(en));
        if (e) return e;
        const r = searchEnglish(en, true).filter((x) => x.score === 0 || (x.score === 1 && x.hit))
            .sort((a, b) => a.score - b.score || b.e.count - a.e.count)[0];
        return r ? r.e : null;
    }

    function formatPhrase(text) {
        return opt("zhtac_escape_parentheses", true) ? text.replace(/([()])/g, "\\$1") : text;
    }

    // 已装 tagcomplete 时英文补全交给它，避免两个弹窗抢 Enter/Tab
    function englishSearchEnabled() {
        const mode = opt("zhtac_english_search", "自动");
        if (mode === true || mode === "开启") return true;
        if (mode === false || mode === "关闭") return false;
        return !(typeof TAC_CFG !== "undefined" && TAC_CFG && TAC_CFG.activeIn && TAC_CFG.activeIn.global !== false);
    }

    // 中文词 → 最佳标签（用于一键翻译）
    // 预览每次输入都会刷新，查过的词缓存起来，避免反复全表搜索
    const bestCache = new Map();
    function bestTagFor(term) {
        const exact = byZh.get(term);
        if (exact) return exact.reduce((a, b) => (b.count > a.count ? b : a));
        const key = opt("zhtac_include_artists", true) + "|" + term;
        if (!bestCache.has(key)) {
            const r = search(term, 1)[0];
            bestCache.set(key, r && r.score <= 2 ? r.e : null);
        }
        return bestCache.get(key);
    }

    // ---------- 标签格式化 ----------

    function formatTag(tag) {
        let t = tag;
        if (opt("zhtac_replace_underscores", true) && !KEEP_UNDERSCORE.has(t)) t = t.replace(/_/g, " ");
        if (opt("zhtac_escape_parentheses", true)) t = t.replace(/([()])/g, "\\$1");
        return t;
    }

    function normalizeTag(text) {
        return text.trim().replace(/\\([()])/g, "$1").replace(/ /g, "_").toLowerCase();
    }

    // 拆出权重语法：(xxx:1.2) / [xxx] / {xxx}
    // 转义的 \) 和标签自带的括号（如 ariko_(aaaaarik)）不算权重括号
    function splitWeight(seg) {
        const m = seg.match(/^(\s*[(\[{]*)(.*?)((?<!\\)(?::[\d.]+)?[)\]}]*\s*)$/s);
        if (!m) return ["", seg, ""];
        let [, pre, core, post] = m;
        let open = (core.match(/(?<!\\)\(/g) || []).length - (core.match(/(?<!\\)\)/g) || []).length;
        while (open > 0 && post[0] === ")") { core += ")"; post = post.slice(1); open--; }
        return [pre, core, post];
    }

    function formatCount(n) {
        if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
        if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
        return String(n);
    }

    // ---------- 当前输入词 ----------

    function currentToken(textarea) {
        const pos = textarea.selectionStart;
        if (pos !== textarea.selectionEnd) return null;
        const text = textarea.value;
        let start = pos;
        while (start > 0 && !SEP.test(text[start - 1])) start--;
        let raw = text.slice(start, pos);
        // 跳过前导空格与权重括号
        const lead = raw.match(/^[\s(\[{]*/)[0];
        start += lead.length;
        raw = raw.slice(lead.length);
        if (!raw || /[:<>]/.test(raw)) return null; // 权重/LoRA 语法中不补全
        // 有拼音残留时只用中文部分搜索，替换范围仍从残留开头算起，选中后一并替换掉
        const m = raw.match(PINYIN_RESIDUE);
        return { start, end: pos, text: m ? raw.slice(m[0].length) : raw };
    }

    // ---------- 弹窗 ----------

    function ensurePopup() {
        if (popup) return popup;
        popup = document.createElement("div");
        popup.id = "zhtac-popup";
        popup.addEventListener("mousedown", (ev) => {
            ev.preventDefault(); // 不让 textarea 失焦
            const item = ev.target.closest(".zhtac-item");
            if (item) choose(Number(item.dataset.i));
        });
        document.body.appendChild(popup);
        return popup;
    }

    function hidePopup() {
        if (popup) popup.style.display = "none";
        state.results = [];
    }

    function escapeHtml(s) {
        return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    }

    function renderPopup() {
        const p = ensurePopup();
        if (!state.results.length) return hidePopup();
        p.innerHTML = state.results
            .map(({ e, hit, gt, src }, i) => {
                if (gt) {
                    return `<div class="zhtac-item${i === state.index ? " zhtac-active" : ""}" data-i="${i}" title="谷歌翻译，插入译文原文">
                        <span class="zhtac-cat zhtac-cat-gt">翻译</span>
                        <span class="zhtac-tag">${escapeHtml(gt)}</span>
                        <span class="zhtac-zh">${escapeHtml(src)}</span>
                    </div>`;
                }
                const extra = hit && hit !== e.zh ? `<span class="zhtac-hit">≈${escapeHtml(hit)}</span>` : "";
                const title = e.note ? ` title="${escapeHtml(e.note)}"` : "";
                return `<div class="zhtac-item${i === state.index ? " zhtac-active" : ""}" data-i="${i}"${title}>
                    <span class="zhtac-cat zhtac-cat-${e.cat}">${CAT_NAME[e.cat] || ""}</span>
                    <span class="zhtac-tag">${escapeHtml(e.tag)}</span>
                    <span class="zhtac-zh">${escapeHtml(e.zh)}</span>${extra}
                    <span class="zhtac-count">${formatCount(e.count)}</span>
                </div>`;
            })
            .join("");
        positionPopup();
        p.style.display = "block";
        const active = p.querySelector(".zhtac-active");
        if (active) active.scrollIntoView({ block: "nearest" });
    }

    // 用镜像 div 计算光标在页面中的坐标
    function caretCoords(textarea, pos) {
        const style = getComputedStyle(textarea);
        const div = document.createElement("div");
        for (const prop of ["boxSizing", "width", "fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing",
            "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderLeftWidth",
            "borderRightWidth", "borderBottomWidth", "textTransform", "wordSpacing", "tabSize"]) {
            div.style[prop] = style[prop];
        }
        div.style.position = "absolute";
        div.style.visibility = "hidden";
        div.style.whiteSpace = "pre-wrap";
        div.style.wordWrap = "break-word";
        div.style.overflow = "hidden";
        div.textContent = textarea.value.slice(0, pos);
        const span = document.createElement("span");
        span.textContent = "​";
        div.appendChild(span);
        document.body.appendChild(div);
        const rect = textarea.getBoundingClientRect();
        const top = rect.top + span.offsetTop - textarea.scrollTop + parseFloat(style.lineHeight || 20);
        const left = rect.left + span.offsetLeft - textarea.scrollLeft;
        document.body.removeChild(div);
        return { top, left };
    }

    function positionPopup() {
        const { top, left } = caretCoords(state.textarea, state.tokenStart);
        const maxLeft = window.innerWidth - popup.offsetWidth - 8;
        popup.style.top = `${top + window.scrollY + 4}px`;
        popup.style.left = `${Math.max(4, Math.min(left, maxLeft)) + window.scrollX}px`;
    }

    // ---------- 插入 ----------

    // 把 [start, end) 换成 insert。优先用 execCommand：浏览器会记入撤销栈，Ctrl+Z 能恢复；
    // 文本框没有焦点时（译文晚到）不抢焦点，直接改 value
    function replaceRange(textarea, start, end, insert, caret) {
        const v = textarea.value;
        const next = v.slice(0, start) + insert + v.slice(end);
        const scroll = textarea.scrollTop;
        suppressInput = true;
        try {
            let done = false;
            if (document.activeElement === textarea && document.execCommand) {
                textarea.setSelectionRange(start, end);
                done = insert ? document.execCommand("insertText", false, insert) : document.execCommand("delete");
                done = done && textarea.value === next;
            }
            if (!done) textarea.value = next;
            textarea.dispatchEvent(new Event("input", { bubbles: true })); // 通知界面更新
            textarea.selectionStart = textarea.selectionEnd = caret;
            textarea.scrollTop = scroll;
        } finally {
            suppressInput = false;
        }
        lastSeen.set(textarea, textarea.value + "|" + textarea.selectionStart); // 自己改的不再触发搜索
        updatePreview(textarea);
    }

    // ---------- 撤回 ----------

    const HISTORY_LIMIT = 50;
    const undoHistory = new WeakMap(); // 文本框 → [{start, before, after}]

    function record(textarea, start, before, after) {
        if (!before || !after || before === after) return;
        if (!undoHistory.has(textarea)) undoHistory.set(textarea, []);
        const list = undoHistory.get(textarea);
        list.push({ start, before, after });
        if (list.length > HISTORY_LIMIT) list.shift();
    }

    // 在文本里找到当初换进去的那段：前后都要是片段边界（不会误伤 "long hair" 里的 "hair"），有多处时取离原位置最近的
    function locate(text, after, start) {
        let best = -1;
        for (let i = text.indexOf(after); i !== -1; i = text.indexOf(after, i + 1)) {
            const left = text.slice(0, i).replace(/[^\S\n]+$/, "");
            const right = text.slice(i + after.length).replace(/^[^\S\n]+/, "");
            const okLeft = !left || /[,，、\n(\[{<>]$/.test(left) || /^[,，、\n]/.test(after);
            const okRight = !right || /^[,，、\n)\]}:<>]/.test(right) || /[,，、\n\s]$/.test(after);
            if (okLeft && okRight && (best === -1 || Math.abs(i - start) < Math.abs(best - start))) best = i;
        }
        return best;
    }

    // 撤回这个文本框的最后一次翻译 / 插入；那段之后又被手改过、找不到了，就继续往前找
    function undoLast(textarea) {
        const list = undoHistory.get(textarea) || [];
        while (list.length) {
            const r = list.pop();
            const v = textarea.value;
            let { before, after } = r;
            let at = locate(v, after, r.start);
            if (at === -1) {
                // 只是末尾的逗号、空格被改过
                const tail = /[,，、\s]+$/;
                before = before.replace(tail, "");
                after = after.replace(tail, "");
                if (before && after) at = locate(v, after, r.start);
            }
            if (at === -1) continue;
            const end = at + after.length;
            const caret = textarea.selectionStart;
            const delta = before.length - after.length;
            replaceRange(textarea, at, end, before, caret >= end ? caret + delta : Math.min(caret, at + before.length));
            return r;
        }
        return null;
    }

    function undoInBox(textarea) {
        clearTimeout(searchTimer);
        hidePopup();
        if (!undoLast(textarea)) showToast("没有可以撤回的翻译");
    }

    // 用户按了 Ctrl+Z：浏览器会选中恢复出来的那段，接着打字就把它盖掉了，所以把光标放到末尾
    function onNativeUndo(textarea) {
        const { selectionStart: s, selectionEnd: e, value } = textarea;
        if (s !== e && (undoHistory.get(textarea) || []).some((r) => r.before === value.slice(s, e))) textarea.setSelectionRange(e, e);
    }

    // 整框翻译：只替换真正变了的那几段，光标和其余内容不动
    function applyTranslation(textarea, next) {
        const v = textarea.value;
        let start = 0;
        while (start < v.length && start < next.length && v[start] === next[start]) start++;
        while (start > 0 && !SEP.test(v[start - 1])) start--;
        let tail = 0;
        while (tail < v.length - start && tail < next.length - start && v[v.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
        while (tail > 0 && !SEP.test(v[v.length - tail])) tail--;
        const end = v.length - tail;
        const insert = next.slice(start, next.length - tail);
        record(textarea, start, v.slice(start, end), insert);
        replaceRange(textarea, start, end, insert, start + insert.length);
    }

    function choose(i) {
        const r = state.results[i];
        const ta = state.textarea;
        if (!r || !ta) return;
        const text = ta.value;
        let insert = r.gt ? formatPhrase(r.gt) : formatTag(r.e.tag);
        let after = text.slice(state.tokenEnd);
        // 吃掉光标后同一词的剩余部分
        const rest = after.match(/^[^,，、\n()\[\]{}:<>]*/)[0];
        after = after.slice(rest.length);
        if (opt("zhtac_append_comma", true) && !/^\s*[,，)\]}:]/.test(after)) insert += ", ";
        const before = text.slice(0, state.tokenStart);
        hidePopup();
        ta.focus();
        record(ta, state.tokenStart, text.slice(state.tokenStart, state.tokenEnd) + rest, insert);
        replaceRange(ta, state.tokenStart, text.length - after.length, insert, before.length + insert.length);
    }

    // ---------- 一键翻译 ----------

    // 字典优先；查不到的中文用 translations（中文 → 译文）替换，没有译文则原样保留
    function translateText(text, translations = gtDone) {
        return text
            .split("\n")
            .map((line) => {
                if (!CJK.test(line)) return line;
                return line
                    .split(/[,，、]/)
                    .map((seg) => {
                        if (!CJK.test(seg) || /<[^>]*>/.test(seg)) return seg.trim();
                        const [pre, core, post] = splitWeight(seg);
                        const term = core.trim().replace(PINYIN_RESIDUE, "");
                        const e = bestTagFor(term);
                        if (e) return (pre + formatTag(e.tag) + post).trim();
                        const en = translations.get(term);
                        if (!en) return seg.trim();
                        const te = tagForEnglish(en);
                        return (pre + (te ? formatTag(te.tag) : formatPhrase(en)) + post).trim();
                    })
                    .join(", ")
                    .trimEnd(); // 行尾的逗号保留为 ","，不留多余空格
            })
            .join("\n");
    }

    // 字典里找不到的中文片段（送去谷歌翻译）
    function untranslatedTerms(text) {
        const out = new Set();
        for (const seg of text.split(/[,，、\n]/)) {
            if (!CJK.test(seg) || /<[^>]*>/.test(seg)) continue;
            const term = splitWeight(seg)[1].trim().replace(PINYIN_RESIDUE, "");
            if (term && !bestTagFor(term)) out.add(term);
        }
        return [...out];
    }

    async function translateTextarea(textarea) {
        await loadData();
        if (!entries) return;
        const v = textarea.value;
        await Promise.all(untranslatedTerms(v).map(googleTranslate));
        if (textarea.value !== v || !opt("zhtac_enabled", true)) return; // 等翻译期间用户又改了内容或关了插件，放弃本次
        const t = translateText(v);
        if (t !== v) applyTranslation(textarea, t);
    }

    // ---------- 中文预览 ----------

    // 不在 Danbooru 里、但提示词常用的质量/分级/年代词
    const META_ZH = {
        masterpiece: "杰作", best_quality: "最佳质量", amazing_quality: "极佳质量", great_quality: "很好的质量",
        high_quality: "高质量", good_quality: "良好质量", normal_quality: "普通质量", medium_quality: "中等质量",
        low_quality: "低质量", bad_quality: "差质量", worst_quality: "最差质量",
        very_aesthetic: "非常美观", aesthetic: "美观", displeasing: "不美观", very_displeasing: "非常不美观",
        very_awa: "非常美观(awa)", ultra_detailed: "超精细", extremely_detailed: "极其精细", best_aesthetic: "最佳美感",
        safe: "分级:安全", general: "分级:全年龄", sensitive: "分级:敏感", questionable: "分级:存疑",
        explicit: "分级:露骨", nsfw: "成人内容", sfw: "非成人内容",
        rating_safe: "分级:安全", rating_general: "分级:全年龄", rating_sensitive: "分级:敏感",
        rating_questionable: "分级:存疑", rating_explicit: "分级:露骨",
        newest: "年代:最新", recent: "年代:近期", mid: "年代:中期", early: "年代:早期", old: "年代:久远",
        source_anime: "来源:动画", source_cartoon: "来源:卡通", source_manga: "来源:漫画",
        source_furry: "来源:兽人", source_pony: "来源:小马",
    };

    // 英文片段 → {label, cls, title}；返回 null 表示需要机器翻译
    function describeEnglish(core) {
        let text = core.replace(/[.。!！?？;；]+$/, "").trim(); // 自然语言句末标点
        let artist = false;
        if (text.startsWith("@")) { artist = true; text = text.slice(1).trim(); } // Anima 等模型的画师写法
        const key = normalizeTag(text);
        if (META_ZH[key]) return { label: META_ZH[key], cls: "zhtac-meta", title: core };
        let m = key.match(/^score_(\d)(_up)?$/);
        if (m) return { label: `评分${m[1]}${m[2] ? "以上" : ""}`, cls: "zhtac-meta", title: core };
        m = key.match(/^year_(\d{4})$/);
        if (m) return { label: `${m[1]}年`, cls: "zhtac-meta", title: core };
        const e = byTag.get(key) || aliasTag(key, artist);
        if (e && (e.cat === 1 || artist)) {
            return { label: `画师 ${e.zh || readableTag(e.tag)}`, cls: "zhtac-artist", title: e.note || e.tag };
        }
        if (e && e.zh) return { label: e.zh, cls: "", title: e.note || e.tag };
        if (artist) return { label: `画师 ${text}`, cls: "zhtac-artist", title: core };
        return null;
    }

    function readableTag(tag) {
        return tag.replace(/_/g, " ");
    }

    // 别名 → 标签（如 hires → highres），结果缓存；画师别名太杂（"a" 都是某画师的别名），只在 @ 写法时查
    const aliasCache = new Map();
    function aliasTag(key, artist) {
        const ck = (artist ? "@" : "") + key;
        if (!aliasCache.has(ck)) {
            const r = searchEnglish(key, true).filter((x) => x.score === 1 && x.hit === key && (x.e.cat === 1) === artist)
                .sort((a, b) => b.e.count - a.e.count)[0];
            aliasCache.set(ck, r ? r.e : null);
        }
        return aliasCache.get(ck);
    }

    // 预览用的英译中（经后端，引擎与中译英相同），最多同时 3 个请求
    const zhDone = new Map(); // 英文 → 中文
    const zhPending = new Set();
    const zhFailed = new Map(); // 英文 → 失败时间，30 秒后再试
    const zhQueue = [];
    let zhActive = 0;

    function previewTranslateEnabled() {
        return opt("zhtac_preview_translate", true);
    }

    function requestZh(text) {
        if (zhDone.has(text) || zhPending.has(text) || Date.now() - (zhFailed.get(text) || 0) < 30000) return;
        zhPending.add(text);
        zhQueue.push(text);
        pumpZh();
    }

    function pumpZh() {
        while (zhActive < 3 && zhQueue.length) {
            const text = zhQueue.shift();
            zhActive++;
            requestTranslation(`./zh_tag_autocomplete/translate?to=zh&q=${encodeURIComponent(text)}`)
                .then((j) => {
                    const t = j && j.text ? j.text.trim().replace(/[。.]+$/, "") : "";
                    if (t) zhDone.set(text, t);
                    else zhFailed.set(text, Date.now());
                    zhPending.delete(text);
                    zhActive--;
                    pumpZh();
                    if (t) refreshPreviews();
                });
        }
    }

    // 把提示词拆成片段，记录每段在原文中的位置，供显示和删除使用
    // item: {start, end, delStart, delEnd, core, kind: "text" | "extra", afterExtra}
    function parsePrompt(text) {
        const items = [];
        const segRe = /[^,，、\n]+/g;
        let m;
        while ((m = segRe.exec(text))) {
            const segStart = m.index, seg = m[0];
            const pushText = (from, to, afterExtra) => {
                const piece = seg.slice(from, to);
                if (!piece.trim()) return;
                const s = segStart + from + (piece.length - piece.trimStart().length);
                const e = segStart + from + piece.trimEnd().length;
                const [pre, core, post] = splitWeight(text.slice(s, e));
                const cs = s + pre.length + (core.length - core.trimStart().length);
                const ce = cs + core.trim().length;
                // 权重括号在本段内配对时连括号一起删，否则（如 "(a, b:1.2)" 被逗号拆开）只删词本身
                const opens = (pre.match(/[(\[{]/g) || []).length, closes = (post.match(/[)\]}]/g) || []).length;
                const whole = opens === closes;
                items.push({ kind: "text", core: core.trim(), start: s, end: e, delStart: whole ? s : cs, delEnd: whole ? e : ce, afterExtra });
            };
            const blockRe = /<[^<>]*>/g;
            let last = 0, b;
            while ((b = blockRe.exec(seg))) {
                pushText(last, b.index);
                const s = segStart + b.index, e = s + b[0].length;
                items.push({ kind: "extra", core: b[0], start: s, end: e, delStart: s, delEnd: e });
                last = b.index + b[0].length;
            }
            pushText(last, seg.length, last > 0);
        }
        return items;
    }

    function chipFor(item) {
        const core = item.core.replace(PINYIN_RESIDUE, "");
        if (item.kind === "extra") {
            const m = core.match(/^<\s*([^:>]+):([^:>]*)(?::([^>]*))?>$/);
            const type = m ? m[1].trim().toLowerCase() : "";
            const name = type === "lora" || type === "lyco" ? "LoRA" : m ? m[1].trim() : "";
            return { label: m ? `${name} ${m[2].trim()}${m[3] ? " ×" + m[3].trim() : ""}` : core, cls: "zhtac-extra", title: core };
        }
        if (core.toUpperCase() === "BREAK") return { label: "分段 BREAK", cls: "zhtac-extra", title: "BREAK" };
        if (CJK.test(core)) {
            const e = bestTagFor(core);
            const target = e ? e.tag : gtDone.get(core) || (opt("zhtac_google_translate", true) ? "机器翻译" : "?");
            return { label: `${core} → ${target}`, cls: "zhtac-pending", title: `点“中→英”或按 ${opt("zhtac_translate_hotkey", "Alt+T")} 转换` };
        }
        const d = describeEnglish(core);
        if (d) return d;
        // 紧跟在 LoRA 后面的词（如 "<lora:x:1>Kani2reR"）是触发词，不翻译
        if (item.afterExtra) return { label: `触发词 ${core}`, cls: "zhtac-extra", title: core };
        // 字典里没有：数字、语法片段原样显示，其余交给机器翻译
        if (/[a-z]{2}/i.test(core) && !/[<>:]/.test(core) && previewTranslateEnabled()) {
            const zh = zhDone.get(core);
            if (zh) return { label: zh, cls: "zhtac-mt", title: `机器翻译：${core}` };
            requestZh(core);
            return { label: `${core} …`, cls: "zhtac-unknown", title: "正在翻译" };
        }
        return { label: core, cls: "zhtac-unknown", title: "" };
    }

    // 删除 [s, e) 并顺带删掉一侧的分隔符，保持 "a, b, c" 的格式
    // [ps, pe) 是整段（含权重括号）；被逗号拆开的 "(a, b:1.2)" 只删词本身时，
    // 分隔符只能从没有括号的一侧删
    function removalRange(text, s, e, ps = s, pe = e) {
        const isSep = (c) => c === "," || c === "，" || c === "、";
        const isSpace = (c) => c === " " || c === "\t" || c === "　";
        let r = e;
        while (r < text.length && isSpace(text[r])) r++;
        let l = s;
        while (l > 0 && isSpace(text[l - 1])) l--;
        let pr = pe;
        while (pr < text.length && isSpace(text[pr])) pr++;
        let pl = ps;
        while (pl > 0 && isSpace(text[pl - 1])) pl--;
        const leftEdge = pl === 0 || text[pl - 1] === "\n" || isSep(text[pl - 1]);
        const rightEdge = pr >= text.length || text[pr] === "\n" || isSep(text[pr]);
        let range;
        if (!leftEdge || !rightEdge) {
            // 和 LoRA 等挤在同一段里（如 "<lora:x:1>触发词"），只删自己，不动逗号
            range = [s, rightEdge ? e : r];
        } else {
            const rightSep = e === pe && isSep(text[r]);
            const leftSep = s === ps && l > 0 && isSep(text[l - 1]);
            let r2 = r + 1;
            while (r2 < text.length && isSpace(text[r2])) r2++;
            // 行尾的 "x, y," 删 y 时删前面的逗号，保留行尾逗号
            if (rightSep && !(leftSep && (r2 >= text.length || text[r2] === "\n"))) range = [s, r2];
            else if (leftSep) range = [l - 1, e];
            else range = [s === ps ? l : s, e === pe ? r : e];
        }
        // 删完整行都空了，把换行也删掉
        const ls = text.lastIndexOf("\n", range[0] - 1) + 1;
        let le = text.indexOf("\n", range[1]);
        if (le === -1) le = text.length;
        if (!(text.slice(ls, range[0]) + text.slice(range[1], le)).trim()) {
            if (le < text.length) return [ls, le + 1];
            if (ls > 0) return [ls - 1, le];
            return [0, text.length];
        }
        return range;
    }

    // 用 execCommand 删除，浏览器会把它记入撤销栈（Ctrl+Z 可恢复）
    function deleteRange(textarea, s, e) {
        suppressInput = true;
        try {
            textarea.focus({ preventScroll: true });
            textarea.setSelectionRange(s, e);
            if (!document.execCommand("delete")) {
                const v = textarea.value;
                textarea.value = v.slice(0, s) + v.slice(e);
                textarea.selectionStart = textarea.selectionEnd = s;
                textarea.dispatchEvent(new Event("input", { bubbles: true }));
            }
        } finally {
            suppressInput = false;
        }
        hidePopup();
        updatePreview(textarea);
    }

    function onChipClick(textarea, ev) {
        const chip = ev.target.closest(".zhtac-chip");
        const el = chip && chip.closest(".zhtac-preview");
        if (!chip || !el) return;
        if (chip.classList.contains("zhtac-status")) { // 点状态条重试
            loadData().then(previewAll);
            return previewAll(); // 先显示“正在加载”
        }
        // 预览与文本框不一致（理论上不会发生）时先刷新，不按旧位置操作
        if (el._zhtacValue !== textarea.value) return updatePreview(textarea, true);
        const item = el._zhtacItems[Number(chip.dataset.i)];
        if (!item) return;
        if (ev.target.closest(".zhtac-del")) {
            const [s, e] = removalRange(textarea.value, item.delStart, item.delEnd, item.start, item.end);
            deleteRange(textarea, s, e);
        } else {
            // 点标签本身：在文本框中选中对应的英文
            textarea.focus({ preventScroll: true });
            textarea.setSelectionRange(item.start, item.end);
        }
    }

    function previewEl(textarea) {
        const block = textarea.closest("[id$='_prompt'], [id$='_neg_prompt']") || textarea.parentElement;
        let el = block.querySelector(":scope > .zhtac-preview");
        if (!el) {
            el = document.createElement("div");
            el.className = "zhtac-preview";
            el.innerHTML = '<button type="button" class="zhtac-translate" title="把提示词中的中文翻译为标签">中→英</button>'
                + '<button type="button" class="zhtac-translate zhtac-undo" title="撤回上一次翻译 / 插入">撤回</button><div class="zhtac-chips"></div>';
            el.querySelector(".zhtac-translate").addEventListener("click", () => translateTextarea(textarea));
            el.querySelector(".zhtac-undo").addEventListener("click", () => {
                textarea.focus({ preventScroll: true });
                undoInBox(textarea);
            });
            // 点按钮时光标留在文本框里，翻译后 Ctrl+Z 才能恢复
            el.querySelectorAll(".zhtac-translate").forEach((b) => b.addEventListener("mousedown", (ev) => ev.preventDefault()));
            const chips = el.querySelector(".zhtac-chips");
            chips.addEventListener("mousedown", (ev) => { if (ev.target.closest(".zhtac-chip")) ev.preventDefault(); });
            chips.addEventListener("click", (ev) => onChipClick(textarea, ev));
            block.appendChild(el);
        }
        return el;
    }

    const watched = new Set();

    // Gradio、其他扩展（读取图片信息、样式、tagcomplete…）直接改 value 时不一定触发 input 事件，
    // 拦截这个文本框的 value 赋值，保证预览始终和文本框同步
    function watchValue(textarea) {
        if (watched.has(textarea)) return;
        watched.add(textarea);
        const desc = Object.getOwnPropertyDescriptor(textarea, "value")
            || Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
        Object.defineProperty(textarea, "value", {
            configurable: true,
            enumerable: desc.enumerable,
            get() { return desc.get.call(this); },
            set(v) { desc.set.call(this, v); schedulePreview(this); },
        });
    }

    // 同一轮里多次赋值只刷新一次；不用 requestAnimationFrame，页面在后台时它不会触发
    function schedulePreview(textarea) {
        if (textarea._zhtacQueued) return;
        textarea._zhtacQueued = true;
        queueMicrotask(() => {
            textarea._zhtacQueued = false;
            updatePreview(textarea);
        });
    }

    function refreshPreviews() {
        for (const ta of watched) {
            if (ta.isConnected) updatePreview(ta, true);
            else watched.delete(ta);
        }
    }

    // 词库没加载好时在提示词框下方说明原因，否则用户只会看到“打中文没反应”
    const statusBoxes = new Set(); // 显示着状态条的文本框，加载好后要刷新

    function showLoadStatus(textarea) {
        statusBoxes.add(textarea);
        const el = previewEl(textarea);
        el._zhtacValue = null; // 加载好后要重画
        el.querySelector(".zhtac-chips").innerHTML = loadError
            ? `<span class="zhtac-chip zhtac-status zhtac-status-error" title="按 F12 打开控制台可看详细报错">`
                + `中文标签补全：词库加载失败（${escapeHtml(loadError)}），点这里重试</span>`
            : '<span class="zhtac-chip zhtac-status">中文标签补全：正在加载词库…</span>';
    }

    const PROMPT_BOXES = "#txt2img_prompt textarea, #txt2img_neg_prompt textarea, #img2img_prompt textarea, #img2img_neg_prompt textarea";

    function removePreviews() {
        const root = typeof gradioApp === "function" ? gradioApp() : document;
        root.querySelectorAll(".zhtac-preview").forEach((el) => el.remove());
    }

    function previewAll() {
        if (!opt("zhtac_enabled", true)) return;
        const root = typeof gradioApp === "function" ? gradioApp() : document;
        const boxes = new Set([...root.querySelectorAll(PROMPT_BOXES), ...statusBoxes]);
        if (entries) statusBoxes.clear();
        if (entries && !opt("zhtac_show_preview", true)) {
            removePreviews(); // 去掉加载时的状态条
            return;
        }
        for (const ta of watched) boxes.add(ta); // ADetailer 等扩展里用过的提示词框
        boxes.forEach((ta) => { if (ta.isConnected) updatePreview(ta); });
    }

    function updatePreview(textarea, force) {
        if (!isPromptBox(textarea) || !opt("zhtac_enabled", true)) return;
        if (!entries) return showLoadStatus(textarea);
        if (!opt("zhtac_show_preview", true)) return;
        watchValue(textarea);
        const el = previewEl(textarea);
        const value = textarea.value;
        if (!force && el._zhtacValue === value) return;
        const items = parsePrompt(value);
        el._zhtacValue = value;
        el._zhtacItems = items;
        el.querySelector(".zhtac-chips").innerHTML = items
            .map((item, i) => {
                const { label, cls, title } = chipFor(item);
                return `<span class="zhtac-chip ${cls}" data-i="${i}" title="${escapeHtml(title || item.core)}">${escapeHtml(label)}`
                    + `<button type="button" class="zhtac-del" title="删除（同时从提示词中删掉）">×</button></span>`;
            })
            .join("");
    }

    // ---------- 事件 ----------

    function isPromptBox(el) {
        return el && el.tagName === "TEXTAREA" && !!el.closest("[id*='prompt']") && !el.closest("#zhtac-popup");
    }

    function scheduleSearch(textarea) {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(async () => {
            await loadData();
            const tok = currentToken(textarea);
            if (!tok) return hidePopup();
            state.textarea = textarea;
            state.dismissed = false;
            state.tokenStart = tok.start;
            state.tokenEnd = tok.end;
            const limit = opt("zhtac_max_results", 12);
            state.results = search(tok.text, limit);
            state.index = 0;
            renderPopup();
            if (CJK.test(tok.text)) addTranslation(textarea, tok.text.trim(), limit);
        }, 60);
    }

    // 谷歌译文异步返回后并入候选：译文本身是标签时置顶该标签，另附一条“翻译”候选插入译文原文
    function addTranslation(textarea, query, limit) {
        googleTranslate(query).then((en) => {
            if (!en || state.textarea !== textarea || state.dismissed) return;
            const tok = currentToken(textarea);
            if (!tok || tok.text.trim() !== query || document.activeElement !== textarea) return;
            const results = state.results.filter((r) => !r.gt);
            const te = tagForEnglish(en);
            if (te && !results.some((r) => r.e === te)) results.unshift({ e: te, score: 0, hit: `译:${en}` });
            const gtItem = { gt: en, src: query };
            if (!te || normalizeTag(en) !== te.tag) {
                const strong = results.some((r) => r.score <= 1);
                if (strong) results.splice(Math.min(results.length, limit - 1), 0, gtItem);
                else results.unshift(gtItem);
            }
            state.results = results.slice(0, limit);
            renderPopup();
        });
    }

    function hotkeyMatches(ev, id, dflt) {
        const parts = String(opt(id, dflt)).toLowerCase().split("+").map((s) => s.trim());
        const key = parts.pop();
        // Mac 上按 Option+字母，ev.key 会变成特殊字符，所以也看物理键位
        return !!key && !!ev.key && (ev.key.toLowerCase() === key || ev.code === `Key${key.toUpperCase()}`)
            && ev.altKey === parts.includes("alt") && ev.ctrlKey === parts.includes("ctrl")
            && ev.shiftKey === parts.includes("shift");
    }

    // 输入法兼容：不同输入法/浏览器触发 input、compositionend 的顺序和次数不一致，
    // 有的拼写中途失焦不会触发 compositionend，有的根本不发 composition 事件。
    // 因此不维护“正在拼写”的状态，而是在多个时机检查文本是否变化，变了就重新搜索；
    // 只在事件本身标明处于拼写中（isComposing / keyCode 229）时跳过。

    function isImeEvent(ev) {
        return ev.isComposing || ev.keyCode === 229;
    }

    function checkChanged(ta) {
        if (suppressInput || !isPromptBox(ta) || !opt("zhtac_enabled", true)) return;
        const sig = ta.value + "|" + ta.selectionStart;
        if (lastSeen.get(ta) === sig) return;
        lastSeen.set(ta, sig);
        scheduleSearch(ta);
        schedulePreview(ta);
    }

    function onInput(ev) {
        if (isImeEvent(ev)) return; // 拼写中（文本框里是拼音），等上屏后再搜
        if (isPromptBox(ev.target) && /^history/.test(ev.inputType || "")) onNativeUndo(ev.target);
        checkChanged(ev.target);
    }

    // 不改变文本的按键，弹窗打开时由 onKeyDown 处理，keyup 不应重新搜索
    const NAV_KEYS = new Set(["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Enter", "Tab", "Escape", "Shift", "Control", "Alt", "Meta"]);

    function onKeyUp(ev) {
        if (isImeEvent(ev) || NAV_KEYS.has(ev.key)) return;
        checkChanged(ev.target); // 兜底：部分输入法上屏后不触发 input
    }

    function onKeyDown(ev) {
        const ta = ev.target;
        if (!isPromptBox(ta) || isImeEvent(ev)) return; // 拼写中的按键交给输入法
        if (hotkeyMatches(ev, "zhtac_undo_hotkey", "Alt+W")) { // 关掉插件后仍能撤回之前的翻译
            ev.preventDefault();
            undoInBox(ta);
            return;
        }
        if (!opt("zhtac_enabled", true)) return;
        if (hotkeyMatches(ev, "zhtac_translate_hotkey", "Alt+T")) {
            ev.preventDefault();
            hidePopup();
            translateTextarea(ta);
            return;
        }
        if (ev.key === "Escape") {
            // 弹窗还没出来（搜索在等延迟）或翻译还没回来时按 Esc，也算关掉了这个词的候选
            clearTimeout(searchTimer);
            state.dismissed = true;
        }
        if (!state.results.length || state.textarea !== ta || popup.style.display === "none") return;
        const n = state.results.length;
        let handled = true;
        switch (ev.key) {
            case "ArrowDown": state.index = (state.index + 1) % n; renderPopup(); break;
            case "ArrowUp": state.index = (state.index - 1 + n) % n; renderPopup(); break;
            case "PageDown": state.index = Math.min(n - 1, state.index + 5); renderPopup(); break;
            case "PageUp": state.index = Math.max(0, state.index - 5); renderPopup(); break;
            case "Enter":
                if (ev.ctrlKey || ev.metaKey || ev.shiftKey) { handled = false; break; } // Ctrl+Enter 仍为生成
                choose(state.index); break;
            case "Tab": choose(state.index); break;
            case "Escape": hidePopup(); break;
            default: handled = false;
        }
        if (handled) {
            ev.preventDefault();
            ev.stopPropagation();
        }
    }

    function install() {
        const root = typeof gradioApp === "function" ? gradioApp() : document;
        root.addEventListener("input", onInput, true);
        root.addEventListener("keydown", onKeyDown, true);
        // 开关快捷键挂在整个网页上，焦点不在提示词框里也能用
        document.addEventListener("keydown", (ev) => {
            if (isImeEvent(ev) || !hotkeyMatches(ev, "zhtac_toggle_hotkey", "Alt+Q")) return;
            ev.preventDefault();
            if (!ev.repeat) toggleEnabled();
        }, true);
        // 网页刚打开时拿到的是旧设置，稍后才更新；在设置页里改了开关也会走这里
        if (typeof onOptionsChanged === "function") {
            onOptionsChanged(() => {
                if (opt("zhtac_enabled", true)) loadData().then(previewAll);
                else removePreviews();
            });
        }
        root.addEventListener("keyup", onKeyUp, true);
        root.addEventListener("compositionstart", (ev) => { if (isPromptBox(ev.target)) hidePopup(); }, true);
        root.addEventListener("compositionend", (ev) => {
            const ta = ev.target;
            // Chrome 在 compositionend 时文本已上屏；Firefox 随后还会再发一次 input，checkChanged 会自动去重
            setTimeout(() => checkChanged(ta), 0);
        }, true);
        root.addEventListener("focusout", (ev) => {
            if (isPromptBox(ev.target)) setTimeout(() => { if (document.activeElement !== state.textarea) hidePopup(); }, 150);
        }, true);
        root.addEventListener("focusin", (ev) => {
            if (isPromptBox(ev.target) && opt("zhtac_enabled", true)) loadData().then(() => updatePreview(ev.target));
        }, true);
        window.addEventListener("resize", hidePopup);
        window.addEventListener("offline", () => setOffline(true));
        window.addEventListener("online", () => setOffline(false));
        updateNetworkStatus();
        loadData().then(previewAll);
        // 词库约 18MB，网络慢时要等一会儿；超过 1 秒还没好就先显示“正在加载”
        setTimeout(() => { if (!entries) previewAll(); }, 1000);
    }

    if (typeof onUiLoaded === "function") onUiLoaded(install);
    else document.addEventListener("DOMContentLoaded", install);

    // 供调试/其他脚本使用
    window.zhTagAutocomplete = { search, record, locate, undoLast, toggleEnabled, translateText, loadData, googleTranslate, untranslatedTerms, parsePrompt, removalRange, chipFor };
})();
