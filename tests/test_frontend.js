const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const rows = JSON.parse(fs.readFileSync(path.join(root, "data", "tags.json"), "utf8"));
const requests = [];
const statusElements = [];
let onlineAvailable = true;

const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    opts: { zhtac_google_translate: true },
    window: {},
    document: {
        addEventListener: () => {},
        body: { appendChild: (el) => statusElements.push(el) },
        createElement: () => ({ style: {}, setAttribute: () => {} }),
    },
    fetch: async (url) => {
        if (url === "./zh_tag_autocomplete/tags.json") return { ok: true, json: async () => rows };
        if (url.startsWith("./zh_tag_autocomplete/translate?q=")) {
            const query = decodeURIComponent(url.split("?q=")[1]);
            requests.push(query);
            if (!onlineAvailable) throw new Error("offline");
            return {
                ok: true,
                json: async () => ({ text: query === "未收录描述" ? "a translated phrase" : "", offline: false }),
            };
        }
        throw new Error(`Unexpected fetch: ${url}`);
    },
});

const source = fs.readFileSync(path.join(root, "javascript", "zh_tag_autocomplete.js"), "utf8");
vm.runInContext(source, context, { filename: "zh_tag_autocomplete.js" });

async function run() {
    const api = context.window.zhTagAutocomplete;
    await api.loadData();

    assert.equal(await api.googleTranslate("未收录描述"), "a translated phrase");
    assert.equal(api.translateText("黑丝"), "black thighhighs", "本地词典翻译应保持可用");

    onlineAvailable = false;
    assert.equal(await api.googleTranslate("断网描述甲"), null, "断网不能抛出异常");
    const requestCount = requests.length;
    assert.equal(await api.googleTranslate("断网描述乙"), null, "熔断期间直接返回本地结果");
    assert.equal(requests.length, requestCount, "熔断期间不能继续发在线请求");
    assert.equal(statusElements[0].textContent, "无网络连接，已切换本地翻译，不影响出图");
    assert.equal(statusElements[0].style.display, "block", "断网状态应显示在界面上");
    assert.equal(api.translateText("黑丝，断网描述乙"), "black thighhighs, 断网描述乙",
        "离线时本地词典继续翻译，未收录中文保留原文");

    console.log("WebUI frontend offline tests passed");
}

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
