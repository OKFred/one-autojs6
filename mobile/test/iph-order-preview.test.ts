import assert from "node:assert/strict";
import { IphPreviewError, parseIphPreviewParams, previewIphCheckout, verifyIphCheckout } from "../src/iph-order-preview-flow.js";

const id = "11111111-1111-4111-8111-111111111111";
const udid = "00008101-ABCDEF0123456789";
const params = { previewId: id, shop: "测试店", items: ["羊肉串"], pref: "不辣", budgetFen: 3450 };
const frame = (x: number, y: number) => ({ x, y, w: 20, h: 20 });
const item = (id: string, label: string, role = "text", x = 10, y = 50) => ({ id, label, role, frame: frame(x,y), enabled: true });
const read = (elements: ReturnType<typeof item>[]) => ({ ok: true as const, outcome: "done" as const, apps: [{ name: "支付宝", pid: 1234 }], elements });
const done = { ok: true, outcome: "done" };
const home = read([item("home", "首页"), item("search", "搜索框"), item("collect", "收付款", "button"), item("entry", "闪购极速版", "button")]);
const mall = read([item("food", "美食外卖"), item("row", "测试店", "button", 100, 210)]);
const shop = (count: number) => read([item("menu", "点餐"), item("info", "商家"), item("merchant", "测试店"), item("lamb", "羊肉串", "text", 190, 200), item("lamb-add", "加购", "button", 330, 220), item("pref", "不辣", "text", 190, 360), item("pref-add", "加购", "button", 330, 390), item("count", String(count), "text", 20, 850), ...(count ? [item("checkout", "去结算", "button", 300, 850)] : [])]);
const checkout = read([item("pay", "立即支付", "button"), item("total", "应付 ¥22.00"), item("items", "订单商品：羊肉串 ×1；不辣 ×1")]);

assert.deepEqual(parseIphPreviewParams(params), params);
for (const extra of [{ argv: ["tap"] }, { forceClear: true }, { udid }, { url: "https://example.invalid" }, { confirm: true }, { budgetFen: 34.5 }, { items: [] }, { previewId: "../escape" }]) {
  assert.equal(parseIphPreviewParams({ ...params, ...extra }), null);
}
assert.equal(verifyIphCheckout(checkout, params), 2200);
for (const ambiguous of [read([...checkout.elements, item("other", "订单总额 ¥23.00")]), read([checkout.elements[0], checkout.elements[1], item("items", "订单商品：羊肉串 ×1；不辣 ×1；饮料 ×1")]), read([checkout.elements[0], checkout.elements[1], item("items", "订单商品：羊肉串 ×2；不辣 ×1")]), read([checkout.elements[0], checkout.elements[1], item("items", "订单商品：羊肉串 ×1")])]) {
  assert.equal(verifyIphCheckout(ambiguous, params), null);
}
assert.equal(verifyIphCheckout(checkout, { ...params, budgetFen: 2100 }), null);

/** @param screens Local fixture reads to replay. @param actions Captures only mock actions. */
function fake(screens: ReturnType<typeof read>[], actions: string[][]) {
  return async (args: readonly string[]) => {
    if (args[0] === "devices") return { ok: true, devices: [{ ready: true, udid }] };
    assert.deepEqual(args.slice(0,2), ["--udid",udid]);
    if (args[2] === "read") return screens.shift() || { ok: false };
    actions.push([...args.slice(2)]);
    assert.notEqual(args[3], "id=pay");
    return done;
  };
}
const noDelay = async () => {};
const actions: string[][] = [];
assert.deepEqual(await previewIphCheckout(params, fake([home,home,mall,mall,shop(0),shop(0),shop(1),shop(1),shop(2),shop(2),checkout], actions), noDelay), { checkoutReached: true, totalFen: 2200, itemCount: 1, submitted: false, paid: false });
assert.deepEqual(actions, [["tap","id=entry"],["tap","id=row"],["tap","id=lamb-add"],["tap","id=pref-add"],["tap","id=checkout"]]);

/** @param screens Mock reads. @param expected Stable rejection. @param expectedTaps Exact permissible tap count. */
async function assertStopped(screens: ReturnType<typeof read>[], expected: string, expectedTaps: number) {
  const taps: string[][] = [];
  await assert.rejects(previewIphCheckout(params, fake(screens, taps), noDelay), e => e instanceof IphPreviewError && e.code === expected);
  assert.equal(taps.length, expectedTaps);
}
await assertStopped([checkout], "IPH_PREVIEW_ALREADY_AT_CHECKOUT", 0);
await assertStopped([home,checkout], "IPH_PREVIEW_STALE_SCREEN", 0);
await assertStopped([shop(0)], "IPH_PREVIEW_START_STATE", 0);
await assertStopped([mall,mall,shop(1)], "IPH_PREVIEW_CART_NOT_PROVEN_EMPTY", 1);
await assertStopped([mall,mall,read(shop(0).elements.filter(e => e.id !== "count"))], "IPH_PREVIEW_CART_NOT_PROVEN_EMPTY", 1);
const switched = read(shop(0).elements.map(e => e.id === "lamb-add" ? { ...e, label: "立即支付" } : e));
await assertStopped([mall,mall,shop(0),switched], "IPH_PREVIEW_STALE_SCREEN", 1);
await assert.rejects(previewIphCheckout(params, async () => ({ ok: true, devices: [{ ready: true, udid },{ ready: true, udid }] }), noDelay), /IPH_PREVIEW_ONE_READY_REQUIRED/);

const withoutEntry = read([item("home", "首頁"), item("my", "我的"), item("messages", "消息"), item("search", "點兩下開始搜尋")]);
const knownNonAlipay = { ...home, apps: [{ name: "SpringBoard", pid: 4321 }], elements: [] };
const flowAfterEntry = [home, home, mall, mall, shop(0), shop(0), shop(1), shop(1), shop(2), shop(2), checkout];
const beforeRestart = Array.from({ length: 4 }, () => withoutEntry);
const restarted: string[][] = [];
assert.equal((await previewIphCheckout(params, fake([knownNonAlipay, ...beforeRestart, ...flowAfterEntry], restarted), noDelay)).checkoutReached, true);
assert.deepEqual(restarted, [["launch", "com.alipay.iphoneclient"], ["launch", "com.alipay.iphoneclient", "--restart"], ...actions]);

const stillMissing: string[][] = [];
await assert.rejects(previewIphCheckout(params, fake([...beforeRestart, ...beforeRestart], stillMissing), noDelay), /IPH_PREVIEW_ENTRY_NOT_FOUND/);
assert.deepEqual(stillMissing, [["launch", "com.alipay.iphoneclient", "--restart"]]);
const insufficientTabs = read(withoutEntry.elements.filter(e => e.id !== "messages"));
await assertStopped(Array.from({ length: 4 }, () => insufficientTabs), "IPH_PREVIEW_START_STATE", 0);

const slowEntry: string[][] = [];
assert.equal((await previewIphCheckout(params, fake([withoutEntry, ...flowAfterEntry], slowEntry), noDelay)).checkoutReached, true);
assert.deepEqual(slowEntry, actions);
await assertStopped([withoutEntry, checkout], "IPH_PREVIEW_ALREADY_AT_CHECKOUT", 0);
await assertStopped([withoutEntry, shop(0)], "IPH_PREVIEW_START_STATE", 0);

const uncertainRestart: string[][] = [];
const startupFixture = fake(beforeRestart.slice(), uncertainRestart);
await assert.rejects(previewIphCheckout(params, async (args) => {
  const result = await startupFixture(args);
  return args.includes("--restart") ? { ok: false, outcome: "unknown" } : result;
}, noDelay), /IPH_PREVIEW_ACTION_UNCERTAIN/);
assert.deepEqual(uncertainRestart, [["launch", "com.alipay.iphoneclient", "--restart"]]);
console.log("iPhone checkout-only preview fixture tests passed");
