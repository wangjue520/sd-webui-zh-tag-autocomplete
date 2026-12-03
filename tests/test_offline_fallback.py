import importlib.util
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest import mock


class JSONResponse:
    def __init__(self, content, status_code=200):
        self.content = content
        self.status_code = status_code
        self.body = json.dumps(content).encode("utf-8")


class App:
    def __init__(self):
        self.routes = {}

    def get(self, path):
        def decorate(func):
            self.routes[path] = func
            return func
        return decorate

    post = get


def load_plugin():
    root = Path(__file__).resolve().parents[1]
    gradio = type(sys)("gradio")
    gradio.Slider = SimpleNamespace()
    gradio.Radio = SimpleNamespace()
    gradio.Textbox = SimpleNamespace()
    sys.modules["gradio"] = gradio

    fastapi = type(sys)("fastapi")
    responses = type(sys)("fastapi.responses")
    responses.FileResponse = lambda *args, **kwargs: SimpleNamespace(args=args, kwargs=kwargs)
    responses.JSONResponse = JSONResponse
    fastapi.responses = responses
    fastapi.Body = lambda *args, **kwargs: None
    sys.modules["fastapi"] = fastapi
    sys.modules["fastapi.responses"] = responses

    modules = type(sys)("modules")
    modules.shared = SimpleNamespace(opts=SimpleNamespace())
    modules.script_callbacks = SimpleNamespace(on_app_started=lambda fn: fn, on_ui_settings=lambda fn: fn)
    sys.modules["modules"] = modules

    name = "zh_tag_autocomplete_webui_test"
    spec = importlib.util.spec_from_file_location(name, root / "scripts" / "zh_tag_autocomplete.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class OfflineFallbackTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.plugin = load_plugin()

    def setUp(self):
        self.plugin._translate_cached.cache_clear()
        self.plugin.reset_online_state()

    def tearDown(self):
        self.plugin._translate_cached.cache_clear()
        self.plugin.reset_online_state()

    def test_failure_enters_local_mode_without_raising(self):
        with mock.patch.object(self.plugin, "google_translate", side_effect=TimeoutError("offline")) as online:
            self.assertEqual(self.plugin.translate("未收录词甲", "谷歌"), "")
            self.assertEqual(self.plugin.translate("未收录词乙", "谷歌"), "")
        self.assertEqual(online.call_count, 1)
        self.assertTrue(self.plugin.online_status()["offline"])

    def test_route_returns_success_and_offline_status(self):
        app = App()
        self.plugin.on_app_started(None, app)
        route = app.routes["/zh_tag_autocomplete/translate"]
        with mock.patch.object(self.plugin, "google_translate", side_effect=OSError("Network unreachable")):
            response = route("未收录词")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.content["text"], "")
        self.assertTrue(response.content["local"])
        self.assertTrue(response.content["offline"])
        self.assertNotIn("error", response.content)

    def test_toggle_route_saves_setting(self):
        app = App()
        self.plugin.on_app_started(None, app)
        route = app.routes["/zh_tag_autocomplete/enabled"]
        opts = SimpleNamespace(zhtac_enabled=True, save=mock.Mock())
        opts.set = lambda key, value: setattr(opts, key, value)
        shared = SimpleNamespace(opts=opts, config_filename="config.json")
        with mock.patch.object(self.plugin, "shared", shared):
            self.assertEqual(route(False).content, {"saved": True})
            self.assertFalse(opts.zhtac_enabled)
            opts.save.assert_called_once_with("config.json")
            # --freeze-settings 时保存会报错：不能变成接口错误
            opts.save.side_effect = AssertionError("saving settings is disabled")
            self.assertFalse(route(True).content["saved"])

    def test_online_translation_recovers_after_reset(self):
        with mock.patch.object(self.plugin, "google_translate", side_effect=TimeoutError("offline")):
            self.assertEqual(self.plugin.translate("未收录词", "谷歌"), "")
        self.plugin.reset_online_state()
        with mock.patch.object(self.plugin, "google_translate", return_value="a test phrase"):
            self.assertEqual(self.plugin.translate("未收录词", "谷歌"), "a test phrase")
        self.assertFalse(self.plugin.online_status()["offline"])


if __name__ == "__main__":
    unittest.main()
