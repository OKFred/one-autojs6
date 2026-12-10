/** A preview can only request items, never executable arguments or payment. */
export interface IphPreviewParams {
  previewId: string;
  shop: string;
  items: string[];
  pref?: string;
  budgetFen: number;
}

type Phase = "home" | "mall" | "shop" | "checkout" | "unknown";
type Element = { id: string | number; role?: string; label?: string; value?: string; enabled?: boolean; frame?: { x: number; y: number; w: number; h: number } };
type Screen = { ok: true; outcome: "done"; apps?: { name?: string; pid?: number; bundle_id?: string }[]; elements: Element[] };
type Reply = { ok?: boolean; outcome?: string };
type Call = (args: readonly string[], limitMs: number) => Promise<unknown>;
const CHECKOUT_ACTION = /^(?:立即支付|确认支付|去支付|立即付款|确认付款|提交订单|确认下单|立即下单)(?:\s|$|[¥￥（(])/;
const NEVER = /支付|付款|提交|下单|购买|抢购|清空|删除|收货地址|授权/;
const CHOICE = /未选(?:必选品|规格|口味)|(?:规格|口味|必选).{0,12}(?:未选|待选|未完成|0\s*\/\s*[1-9])|(?:请|还需).{0,8}(?:选择|选购).{0,12}(?:规格|口味|必选)/;
const TARGET_APP = "com.example.client";
const ID = /^(?:[0-9a-f]{8}-[0-9a-f]{16}|[0-9a-f]{40})$/i;
const STARTUP_READS = 4;

/** @param value MQTT parameters. @returns Exact, bounded inputs or null. */
export function parseIphPreviewParams(value: unknown): IphPreviewParams | null {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return null;
  const v = value as Record<string, unknown>;
  const text = (x: unknown, max: number): x is string => typeof x === "string" && x.length >= 1 && x.length <= max && x === x.trim() && !/[\u0000-\u001f\u007f]/.test(x);
  if (Object.keys(v).some(k => !["previewId", "shop", "items", "pref", "budgetFen"].includes(k)) ||
    typeof v.previewId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v.previewId) ||
    !text(v.shop, 48) || !Array.isArray(v.items) || v.items.length < 1 || v.items.length > 8 || !v.items.every(x => text(x, 48)) ||
    (v.pref !== undefined && !text(v.pref, 32)) || typeof v.budgetFen !== "number" || !Number.isInteger(v.budgetFen) || v.budgetFen < 1 || v.budgetFen > 50_000) return null;
  return { previewId: v.previewId, shop: v.shop, items: v.items.slice(), ...(v.pref === undefined ? {} : { pref: v.pref }), budgetFen: v.budgetFen };
}

/** @param code Stable operator-facing code. */
export class IphPreviewError extends Error {
  constructor(readonly code: string) { super(code); }
}

/** @param condition Required observation. @param code Failure code. */
function requireObserved(condition: unknown, code: string): asserts condition {
  if (!condition) throw new IphPreviewError(code);
}

/** @param e Screen element. @returns Its normalized label without rendering it. */
function text(e: Element): string { return typeof e.label === "string" ? e.label.trim() : ""; }

/** @param s A successful read. @returns Current foreground app identity. */
function app(s: Screen): string { return s.apps?.[0]?.bundle_id || s.apps?.[0]?.name || ""; }

/** @param s A successful read. @returns Whether TargetApp is the observed app. */
function isTargetApp(s: Screen): boolean { return [TARGET_APP, "目标应用", "目標應用", "TargetApp"].includes(app(s)); }

/** @param s A successful read. @returns Checkout takes precedence over any other classification. */
function phase(s: Screen): Phase {
  const ls = s.elements.map(text);
  if (s.elements.some(e => e.role === "button" && CHECKOUT_ACTION.test(text(e))) || ls.some(l => /^(?:立即支付|提交订单)$/.test(l))) return "checkout";
  if (ls.includes("点餐") && ls.includes("商家")) return "shop";
  if ((ls.includes("首页推荐") && ls.includes("天天红包")) || ls.some(l => /美食外卖|超市便利/.test(l))) return "mall";
  const homeMarker = ls.some(l => /^(?:目标应用|目標應用)?(?:首頁|首页)(?:$|[，,\s])/.test(l));
  const searchMarker = ls.some(l => /^(?:搜索|搜尋)|搜索框|搜尋框/.test(l));
  const homeTabs = ls.includes("我的") && (ls.includes("消息") || ls.includes("訊息"));
  if (homeMarker && (searchMarker || homeTabs)) return "home";
  return "unknown";
}

/** @param s A successful read. @returns Whether an unresolved required choice is visible. */
function hasPending(s: Screen): boolean { return s.elements.some(e => CHOICE.test(text(e))); }

/** @param s A successful read. @returns Cart state based only on explicit evidence. */
function cart(s: Screen) {
  const counts = new Set<number>();
  const prices = new Set<number>();
  for (const e of s.elements) {
    const f = e.frame, label = text(e);
    if (f && f.y >= 830 && f.y <= 890 && f.x >= 0 && /^\d+(?:\.\d{1,2})?$/.test(label)) {
      if (f.x < 75 && /^\d+$/.test(label)) counts.add(Number(label));
      else if (f.x >= 75 && f.x <= 130) prices.add(Math.round(Number(label) * 100));
    }
    const count = label.match(/^(?:购物车|已选)\s*[:：]?\s*(\d{1,2})\s*件$/);
    if (count) counts.add(Number(count[1]));
  }
  const count = counts.size === 1 ? [...counts][0] : null;
  const fen = prices.size === 1 ? [...prices][0] : null;
  const checkoutVisible = s.elements.some(e => e.role === "button" && /去结算/.test(text(e)));
  return { count, fen, empty: counts.size < 2 && prices.size < 2 && !checkoutVisible && (count === null || count === 0) && (fen === null || fen === 0) && (count === 0 || s.elements.some(e => /^(?:购物车为空|购物车是空的|暂未选购商品|您还没有添加商品)$/.test(text(e)))) };
}

/** @param rows Matching observations. @returns The observation only when unambiguous. */
function unique<T>(rows: T[]): T | null { return rows.length === 1 ? rows[0] : null; }

/** @param e Element candidate. @returns Whether its exact id and frame are usable. */
function validTarget(e: Element): boolean {
  const f = e.frame;
  return e.enabled !== false && /^(?:[A-Za-z0-9_.:-]{1,100})$/.test(String(e.id)) && Boolean(f && [f.x, f.y, f.w, f.h].every(Number.isFinite) && f.x >= 0 && f.y >= 0 && f.w > 0 && f.h > 0 && f.x + f.w / 2 < 430 && f.y + f.h / 2 < 932) && !NEVER.test(`${text(e)} ${e.value || ""}`);
}

/** @param s Confirmed TargetApp home screen. @returns The single safe Flash Purchase entry, if present. */
function flashEntry(s: Screen): Element | null {
  return unique(s.elements.filter(e => /^(?:闪购极速版|閃購極速版)$/.test(text(e)) && validTarget(e)));
}

/** @param shop Shop keyword. @returns A selector restricted to one visible merchant card. */
function shopTarget(shop: string) {
  return (s: Screen): Element | null => {
    const row = unique(s.elements.filter(e => e.frame && e.frame.y >= 120 && e.frame.y < 780 && text(e).includes(shop) && !NEVER.test(text(e))));
    if (!row?.frame) return null;
    const f = row.frame;
    const logos = s.elements.filter(e => e.role === "image" && e.frame && Math.abs(e.frame.y - f.y) < 20 && e.frame.x < f.x && validTarget(e));
    if (logos.length > 1) return null;
    return logos[0] || (row.role === "button" ? row : null);
  };
}

/** @param keyword Product/option exactly requested by the user. @returns A scoped add-button selector. */
function addTarget(keyword: string) {
  return (s: Screen): Element | null => {
    const row = unique(s.elements.filter(e => e.frame && e.frame.x >= 150 && e.frame.y >= 140 && e.frame.y <= 830 && text(e).includes(keyword) && !NEVER.test(text(e))));
    if (!row?.frame) return null;
    const f = row.frame;
    return unique(s.elements.filter(e => e.role === "button" && e.frame && e.frame.x >= 300 && e.frame.y >= f.y - 5 && e.frame.y <= f.y + 105 && /^(?:加入购物车|加购|添加|\+|[1-9]\d*份起售)(?:\s*[（(][^）)]{1,40}[）)])?$/.test(text(e)) && validTarget(e)));
  };
}

/** @param s Final read. @param params User-approved cart. @returns Verified total in fen, or null. */
export function verifyIphCheckout(s: Screen, params: IphPreviewParams): number | null {
  if (!isTargetApp(s) || phase(s) !== "checkout" || hasPending(s)) return null;
  const amounts = new Set<number>();
  const summaries = new Set<string>();
  for (const e of s.elements) {
    const label = text(e);
    const amount = label.match(/^(?:实付(?:金额)?|应付(?:金额)?|订单总额|合计)\s*[:：]?\s*(?:[¥￥]\s*(\d+(?:\.\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s*元)\s*$/);
    if (amount) amounts.add(Math.round(Number(amount[1] || amount[2]) * 100));
    const summary = (e.value ? `${label}：${e.value}` : label).match(/^(?:订单商品|已选商品|商品清单|购物车商品)\s*[:：]\s*(.+)$/s);
    if (summary) summaries.add(summary[1]);
  }
  const total = amounts.size === 1 ? [...amounts][0] : null;
  if (total === null || !Number.isSafeInteger(total) || total > params.budgetFen || summaries.size !== 1) return null;
  const wanted = new Map<string, number>();
  const qty = new Map<string, number>();
  const normal = (s: string) => s.replace(/\s+/g, "");
  for (const item of params.items) wanted.set(normal(item), (wanted.get(normal(item)) || 0) + 1);
  let preference = params.pref === undefined;
  let separatePreference = false;
  for (const line of [...summaries][0].split(/[；;\n、]+/)) {
    const row = line.trim().match(/^(.+?)\s*(?:[×xX*]\s*|数量\s*[:：]?\s*)([1-9]\d?)\s*$/);
    if (!row || /推荐|猜你喜欢|未选|不含/.test(row[1])) return null;
    const name = normal(row[1]);
    const hits = [...wanted.keys()].filter(item => name.includes(item));
    if (hits.length === 1) qty.set(hits[0], (qty.get(hits[0]) || 0) + Number(row[2]));
    else if (hits.length === 0 && params.pref && name === normal(params.pref) && !separatePreference && row[2] === "1") { preference = true; separatePreference = true; }
    else return null;
    if (params.pref && [...row[1].matchAll(/[（(](?:口味|规格)?[:：]?([^）)]+)[）)]/g)].some(part => normal(part[1]) === normal(params.pref!))) preference = true;
  }
  if (!preference && params.pref) preference = s.elements.some(e => {
    const m = (e.value ? `${text(e)}：${e.value}` : text(e)).match(/^(?:已选)?(?:口味|规格|备注)\s*[:：]\s*(.+)$/);
    return m !== null && normal(m[1]) === normal(params.pref!);
  });
  return preference && [...wanted].every(([item,n]) => qty.get(item) === n) ? total : null;
}

/**
 * Execute only the fixed navigation steps derived from the reviewed iph-order package.
 * @param params Validated and locally claimed preview.
 * @param cli Fixed wrapper execution port.
 * @param pause Bounded delay for a screen transition.
 * @returns Verified checkout evidence without phone, account or screen data.
 */
export async function previewIphCheckout(params: IphPreviewParams, cli: Call, pause: (ms: number) => Promise<void>) {
  const list = await cli(["devices"], 10_000) as { ok?: boolean; devices?: { ready?: boolean; udid?: string }[]; discovery_error?: unknown } | null;
  const ready = list?.ok === true && !list.discovery_error && Array.isArray(list.devices) ? list.devices.filter(d => d?.ready === true) : [];
  requireObserved(ready.length === 1 && typeof ready[0].udid === "string" && ID.test(ready[0].udid), "IPH_PREVIEW_ONE_READY_REQUIRED");
  const call: Call = (args, limit) => cli(["--udid", ready[0].udid!, ...args], limit);
  const read = async (): Promise<Screen> => {
    const s = await call(["read"], 15_000) as Screen | null;
    requireObserved(s?.ok === true && s.outcome === "done" && Array.isArray(s.elements) && s.elements.length <= 2000 && s.elements.every(e => e && (typeof e.id === "string" || typeof e.id === "number")), "IPH_PREVIEW_READ_FAILED");
    return s;
  };
  const action = async (args: readonly string[]) => {
    const reply = await call(args, 15_000) as Reply | null;
    requireObserved(reply?.ok === true && reply.outcome === "done", "IPH_PREVIEW_ACTION_UNCERTAIN");
  };
  const waitFor = async (stage: Phase): Promise<Screen> => {
    for (let i = 0; i < 8; i++) {
      const screen = await read();
      if (isTargetApp(screen) && phase(screen) === stage) return screen;
      requireObserved(phase(screen) !== "checkout", "IPH_PREVIEW_ALREADY_AT_CHECKOUT");
      await pause(900);
    }
    throw new IphPreviewError("IPH_PREVIEW_STAGE_UNCONFIRMED");
  };
  /** @param first Initial read after launch or at task start. @returns A fresh, bounded startup observation. */
  const waitForEntry = async (first: Screen): Promise<Screen> => {
    let screen = first;
    for (let i = 0; i < STARTUP_READS; i++) {
      const stage = phase(screen);
      requireObserved(stage !== "checkout", "IPH_PREVIEW_ALREADY_AT_CHECKOUT");
      if (isTargetApp(screen)) {
        requireObserved(stage !== "shop", "IPH_PREVIEW_START_STATE");
        if (stage === "mall" || (stage === "home" && flashEntry(screen))) return screen;
      }
      if (i + 1 < STARTUP_READS) {
        await pause(900);
        screen = await read();
      }
    }
    return screen;
  };
  const tap = async (old: Screen, stage: Phase, select: (s: Screen) => Element | null, before?: (s: Screen) => void) => {
    const fresh = await read();
    requireObserved(isTargetApp(old) && isTargetApp(fresh) && app(old) === app(fresh) && old.apps?.[0]?.pid === fresh.apps?.[0]?.pid && phase(old) === stage && phase(fresh) === stage && stage !== "checkout", "IPH_PREVIEW_STALE_SCREEN");
    const a = select(old), b = select(fresh);
    requireObserved(a && b && a.id === b.id && a.role === b.role && text(a) === text(b) && a.value === b.value && JSON.stringify(a.frame) === JSON.stringify(b.frame) && validTarget(b), "IPH_PREVIEW_TARGET_UNCONFIRMED");
    before?.(fresh);
    await action(["tap", `id=${b.id}`]);
  };
  const find = async (start: Screen, stage: Phase, select: (s: Screen) => Element | null): Promise<Screen> => {
    let s = start;
    for (let i = 0; i < 5; i++) {
      requireObserved(isTargetApp(s) && phase(s) === stage && !hasPending(s), "IPH_PREVIEW_STAGE_UNCONFIRMED");
      if (select(s)) return s;
      if (i < 4) {
        const fresh = await read();
        requireObserved(isTargetApp(fresh) && phase(fresh) === stage && !hasPending(fresh), "IPH_PREVIEW_STALE_SCREEN");
        if (select(fresh)) return fresh;
        await action(["scroll", "down", "--max", "1"]);
        await pause(850);
        s = await read();
      }
    }
    throw new IphPreviewError("IPH_PREVIEW_TARGET_UNCONFIRMED");
  };
  let s = await read();
  requireObserved(phase(s) !== "checkout", "IPH_PREVIEW_ALREADY_AT_CHECKOUT");
  if (!isTargetApp(s)) { await action(["launch", TARGET_APP]); s = await read(); }
  s = await waitForEntry(s);
  requireObserved(isTargetApp(s), "IPH_PREVIEW_START_STATE");
  if (phase(s) === "home" && !flashEntry(s)) {
    await action(["launch", TARGET_APP, "--restart"]);
    s = await waitForEntry(await read());
    requireObserved(isTargetApp(s), "IPH_PREVIEW_START_STATE");
    requireObserved(phase(s) === "mall" || (phase(s) === "home" && flashEntry(s)), "IPH_PREVIEW_ENTRY_NOT_FOUND");
  }
  if (phase(s) === "home") {
    await tap(s, "home", flashEntry);
    s = await waitFor("mall");
  }
  requireObserved(phase(s) === "mall", "IPH_PREVIEW_START_STATE");
  const shop = shopTarget(params.shop);
  s = await find(s, "mall", shop);
  await tap(s, "mall", shop);
  s = await waitFor("shop");
  requireObserved(s.elements.some(e => e.frame && e.frame.y >= 0 && e.frame.y < 240 && text(e).includes(params.shop)), "IPH_PREVIEW_MERCHANT_UNCONFIRMED");
  requireObserved(cart(s).empty, "IPH_PREVIEW_CART_NOT_PROVEN_EMPTY");
  const requested = [...params.items, ...(params.pref ? [params.pref] : [])];
  let previous = cart(s);
  for (const keyword of requested) {
    const add = addTarget(keyword);
    s = await find(s, "shop", add);
    await tap(s, "shop", add, fresh => {
      const b = cart(fresh);
      requireObserved(!hasPending(fresh) && b.count === previous.count && b.fen === previous.fen && (previous.count !== null || previous.fen !== null || b.empty), "IPH_PREVIEW_CART_CHANGED");
    });
    await pause(1100);
    s = await read();
    const next = cart(s);
    requireObserved(isTargetApp(s) && phase(s) === "shop" && !hasPending(s) && ((next.count !== null && next.count === (previous.count ?? 0) + 1) || (next.fen !== null && next.fen > (previous.fen ?? 0))), "IPH_PREVIEW_ADD_UNCONFIRMED");
    previous = next;
  }
  const checkout = (x: Screen) => unique(x.elements.filter(e => e.role === "button" && text(e) === "去结算" && validTarget(e)));
  await tap(s, "shop", checkout, fresh => {
    const b = cart(fresh);
    requireObserved(!hasPending(fresh) && b.count === previous.count && b.fen === previous.fen, "IPH_PREVIEW_CART_CHANGED");
    requireObserved(b.fen === null || b.fen <= params.budgetFen, "IPH_PREVIEW_BUDGET_EXCEEDED");
  });
  const atCheckout = await waitFor("checkout");
  const totalFen = verifyIphCheckout(atCheckout, params);
  requireObserved(totalFen !== null, "IPH_PREVIEW_CHECKOUT_UNVERIFIED");
  return { checkoutReached: true, totalFen, itemCount: params.items.length, submitted: false, paid: false } as const;
}
