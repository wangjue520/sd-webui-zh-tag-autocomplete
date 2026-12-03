import json
import os
import threading
import time
import urllib.parse
import urllib.request
from functools import lru_cache

import gradio as gr
from fastapi import Body
from fastapi.responses import FileResponse, JSONResponse

from modules import script_callbacks, shared

EXT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_FILE = os.path.join(EXT_DIR, "data", "tags.json")
SECTION = ("zh_tag_autocomplete", "中文标签补全")

# 免 key 的谷歌翻译接口，前一个被限流时换下一个
GOOGLE_URLS = [
    ("https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl={sl}&tl={tl}&q={q}", "dict"),
    ("https://translate.googleapis.com/translate_a/single?client=gtx&sl={sl}&tl={tl}&dt=t&q={q}", "gtx"),
]
# 翻译方向 → (源语言, 目标语言)；zh 用于中文预览里把英文标签/描述译成中文
LANGS = {"en": ("zh-CN", "en"), "zh": ("en", "zh-CN")}
GOOGLE_TIMEOUT_SECONDS = 2.0
DEEPSEEK_TIMEOUT_SECONDS = 4.0
ONLINE_RETRY_SECONDS = 60


def _opener():
    proxy = (_opt("zhtac_translate_proxy", "") or "").strip()
    if proxy:
        return urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    return urllib.request.build_opener()  # 未设置时沿用系统环境变量 HTTP(S)_PROXY


DEEPSEEK_PROMPT = (
    "把下面这段 Stable Diffusion 提示词里的中文翻译成英文。"
    "如果它对应某个 Danbooru 标签，直接输出该标签（下划线换成空格，如 head out of frame）；"
    "否则输出简洁自然的英文短语。全部小写，只输出译文，不要解释、引号或句号。\n\n"
)
DEEPSEEK_PROMPT_ZH = (
    "把下面这段 Stable Diffusion 提示词（Danbooru 标签或英文描述）翻译成简洁的中文，"
    "人名、画师名、作品名用常见中文译名，没有就保留原文。只输出译文，不要解释、引号或句号。\n\n"
)


def _opt(key, default):
    return getattr(shared.opts, key, default)


def deepseek_translate(text, to="en"):
    key = (_opt("zhtac_deepseek_key", "") or "").strip() or os.environ.get("DEEPSEEK_API_KEY", "")
    if not key:
        raise RuntimeError("未设置 DeepSeek API Key")
    base = (_opt("zhtac_deepseek_base", "") or "https://api.deepseek.com").strip().rstrip("/")
    model = (_opt("zhtac_deepseek_model", "") or "deepseek-flash").strip()
    req = urllib.request.Request(
        f"{base}/chat/completions",
        data=json.dumps({
            "model": model,
            "messages": [{"role": "user", "content": (DEEPSEEK_PROMPT_ZH if to == "zh" else DEEPSEEK_PROMPT) + text}],
            "temperature": 0,
            "max_tokens": 300,
            "thinking": {"type": "disabled"},  # 不开思考：快且省，否则思考会占满 max_tokens 导致译文为空
        }).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}"},
    )
    # DeepSeek 国内可直连，不走代理设置（系统环境变量里的代理仍会生效）
    with urllib.request.urlopen(req, timeout=DEEPSEEK_TIMEOUT_SECONDS) as r:
        out = json.loads(r.read().decode("utf-8"))["choices"][0]["message"]["content"]
    out = out.strip().strip("\"'“”").strip()
    if not out:
        raise RuntimeError("DeepSeek 返回为空")
    return out


@lru_cache(maxsize=4096)
def _translate_cached(text, engine, to="en"):
    if engine == "DeepSeek":
        try:
            return deepseek_translate(text, to)
        except Exception as e:  # noqa: BLE001
            print(f"[zh-tag-autocomplete] DeepSeek 翻译失败，改用谷歌: {e}")
    return google_translate(text, to)


def google_translate(text, to="en"):
    q = urllib.parse.quote(text)
    sl, tl = LANGS[to]
    last = None
    for url, kind in GOOGLE_URLS:
        try:
            req = urllib.request.Request(url.format(q=q, sl=sl, tl=tl), headers={"User-Agent": "Mozilla/5.0"})
            with _opener().open(req, timeout=GOOGLE_TIMEOUT_SECONDS) as r:
                data = json.loads(r.read().decode("utf-8"))
            if kind == "dict":
                # ["译文"] 或 [["译文", "zh-CN"]]
                first = data[0]
                out = first[0] if isinstance(first, list) else first
            else:
                out = "".join(part[0] for part in data[0] if part and part[0])
            if out:
                return out
        except Exception as e:  # noqa: BLE001
            last = e
    raise RuntimeError(f"google translate failed: {last}")


_offline_until = 0.0
_online_lock = threading.Lock()
_online_attempt_lock = threading.Lock()


def reset_online_state():
    global _offline_until
    with _online_lock:
        _offline_until = 0.0


def _online_enabled():
    with _online_lock:
        return time.monotonic() >= _offline_until


def online_status():
    with _online_lock:
        remaining = max(0.0, _offline_until - time.monotonic())
    return {"offline": remaining > 0, "retry_after": int(remaining + 0.999)}


def _mark_online_failure(error):
    global _offline_until
    now = time.monotonic()
    with _online_lock:
        already_offline = now < _offline_until
        _offline_until = now + ONLINE_RETRY_SECONDS
    if not already_offline:
        print(f"[zh-tag-autocomplete] 在线翻译不可用，暂时使用纯本地模式"
              f"（{ONLINE_RETRY_SECONDS} 秒后重试）: {error}")


def translate(text, engine, to="en"):
    """在线失败时返回空串，由前端保留原文并继续使用本地词典。"""
    if not _online_enabled():
        return ""
    try:
        # 首个失败请求完成熔断后，其他并发请求不再逐个等待网络超时。
        with _online_attempt_lock:
            if not _online_enabled():
                return ""
            out = _translate_cached(text, engine, to)
    except Exception as e:  # noqa: BLE001
        _mark_online_failure(e)
        return ""
    if out:
        reset_online_state()
    return out


def on_app_started(_demo, app):
    # 打印到命令行，排查“没有补全”时先看这一行：没有它说明扩展没被加载
    if os.path.isfile(DATA_FILE):
        print(f"[zh-tag-autocomplete] 已启用，词库 {os.path.getsize(DATA_FILE) / 1e6:.1f} MB")
    else:
        print(f"[zh-tag-autocomplete] 找不到词库 {DATA_FILE}，中文补全不可用，请重新安装本扩展")

    @app.get("/zh_tag_autocomplete/tags.json")
    async def zhtac_tags():
        return FileResponse(DATA_FILE, media_type="application/json")

    # 普通 def：在线程池中执行，不阻塞事件循环
    @app.get("/zh_tag_autocomplete/translate")
    def zhtac_translate(q: str = "", to: str = "en"):
        q = q.strip()[:500]
        if to not in LANGS:
            to = "en"
        enabled = _opt("zhtac_preview_translate", True) if to == "zh" else _opt("zhtac_google_translate", True)
        if not q or not enabled:
            return JSONResponse({"text": "", "local": True, "offline": False})
        try:
            text = translate(q, _opt("zhtac_translate_engine", "谷歌"), to)
        except Exception as e:  # noqa: BLE001
            # 翻译接口永远正常返回，不能让增强功能变成前端错误或生成障碍。
            print(f"[zh-tag-autocomplete] 在线翻译已跳过，继续使用本地模式: {e}")
            _mark_online_failure(e)
            text = ""
        return JSONResponse({"text": text, "local": not text, **online_status()})

    # 开关快捷键：把总开关存进设置。--freeze-settings 等情况下存不了，前端会提示
    @app.post("/zh_tag_autocomplete/enabled")
    def zhtac_enabled(enabled: bool = Body(..., embed=True)):
        try:
            shared.opts.set("zhtac_enabled", enabled)
            saved = _opt("zhtac_enabled", True) == enabled
            if saved:
                shared.opts.save(shared.config_filename)
        except Exception as e:  # noqa: BLE001
            return JSONResponse({"saved": False, "error": str(e)})
        return JSONResponse({"saved": saved})


def on_ui_settings():
    def add(key, default, label, component=None, component_args=None):
        shared.opts.add_option(key, shared.OptionInfo(default, label, component, component_args, section=SECTION))

    add("zhtac_enabled", True, "启用中文标签补全")
    add("zhtac_max_results", 12, "候选数量上限", gr.Slider, {"minimum": 5, "maximum": 50, "step": 1})
    add("zhtac_replace_underscores", True, "插入时把下划线替换为空格（如 long_hair → long hair）")
    add("zhtac_escape_parentheses", True, r"插入时转义括号（如 saber_(fate) → saber \(fate\)）")
    add("zhtac_append_comma", True, "插入后自动追加逗号")
    add("zhtac_english_search", "自动", "输入英文时也弹出补全（自动：已装 tagcomplete 时交给它处理）",
        gr.Radio, {"choices": ["自动", "开启", "关闭"]})
    add("zhtac_include_artists", True, "候选中包含画师标签")
    add("zhtac_show_preview", True, "在提示词框下方显示中文预览")
    add("zhtac_preview_translate", True, "中文预览里字典没有的英文（如自然语言描述）用机器翻译显示中文")
    add("zhtac_translate_hotkey", "Alt+T", "一键把提示词中的中文翻译为标签的快捷键")
    add("zhtac_toggle_hotkey", "Alt+Q", "开关本插件的快捷键（留空则不用）")
    add("zhtac_undo_hotkey", "Alt+W", "撤回上一次翻译 / 插入的快捷键（留空则不用）")
    add("zhtac_google_translate", True, "字典里没有的中文用机器翻译（候选中显示译文；一键翻译时自动替换）")
    add("zhtac_translate_engine", "谷歌", "翻译引擎（DeepSeek 失败时自动改用谷歌）",
        gr.Radio, {"choices": ["谷歌", "DeepSeek"]})
    add("zhtac_translate_proxy", "", "谷歌翻译使用的代理（如 http://127.0.0.1:7890，留空则用系统环境变量）")
    add("zhtac_deepseek_key", "", "DeepSeek API Key（留空则读环境变量 DEEPSEEK_API_KEY）",
        gr.Textbox, {"type": "password"})
    add("zhtac_deepseek_base", "https://api.deepseek.com", "DeepSeek 接口地址（也可填其他 OpenAI 兼容接口）")
    add("zhtac_deepseek_model", "deepseek-flash", "DeepSeek 模型名")


script_callbacks.on_app_started(on_app_started)
script_callbacks.on_ui_settings(on_ui_settings)
