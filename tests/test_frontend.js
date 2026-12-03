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
    Event: class Event {
        constructor(type) { this.type = type; }
    },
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

    // 撤回：只认完整的片段，多处时取离原位置最近的
    assert.equal(api.locate("long hair, hair, ", "hair, ", 11), 11, "不能误伤 long hair 里的 hair");
    assert.equal(api.locate("a, smile, b, smile, ", "smile, ", 13), 13, "有多处时取最近的");
    assert.equal(api.locate("long hair", "hair", 5), -1, "不是完整片段就不算");
    function undoBox(value) {
        return { value, selectionStart: value.length, selectionEnd: value.length, scrollTop: 0, dispatchEvent: () => {}, closest: () => null, tagName: "TEXTAREA" };
    }
    const box = undoBox("1girl, black thighhighs, smile");
    api.record(box, 7, "黑丝，", "black thighhighs, ");
    api.record(box, 25, "微笑", "grin"); // 这段之后被手改成了别的，撤回时应跳过
    assert.ok(api.undoLast(box), "应能撤回更早的一次");
    assert.equal(box.value, "1girl, 黑丝，smile", "撤回后恢复中文，之后打的字保留");
    assert.equal(api.undoLast(box), null, "撤完了就没有了");
    const box2 = undoBox("(twintails:1.2), x");
    api.record(box2, 1, "双马尾", "twintails");
    api.undoLast(box2);
    assert.equal(box2.value, "(双马尾:1.2), x", "权重括号里的也能撤回");

    console.log("WebUI frontend tests passed");
}

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
