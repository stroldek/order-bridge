importScripts("order-normalizer.js");

const KEYS = {
  state: "ob_state",
  config: "ob_config",
  knownIds: "ob_known_ids",
  pendingIds: "ob_pending_ids",
  summaries: "ob_order_summaries",
  auditOrders: "ob_audit_orders",
  activity: "ob_activity",
  panelCollapsed: "ob_panel_collapsed",
  launcherPosition: "ob_launcher_position"
};
const ALARM_NAME = "order-bridge-poll";
const DEFAULT_STATE = {
  connectionState: "disconnected",
  monitorTabId: null,
  baselineCompleted: false,
  historicalCount: 0,
  receivedCount: 0,
  sentCount: 0,
  errorCount: 0,
  lastCheckAt: null,
  lastSuccessAt: null,
  lastError: null,
  pollCounter: 0,
  historicalDetailBackfillPending: false
};
const DEFAULT_CONFIG = { pollIntervalSeconds: 120, source: "gost", historyMode: "baseline_only" };
let pageEventQueue = Promise.resolve();

// Prevent isolated content scripts from reading extension-local operational data.
void chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});

async function readAll() {
  const values = await chrome.storage.local.get(Object.values(KEYS));
  return {
    state: { ...DEFAULT_STATE, ...(values[KEYS.state] || {}) },
    config: { ...DEFAULT_CONFIG, ...(values[KEYS.config] || {}) },
    knownIds: values[KEYS.knownIds] || [],
    pendingIds: values[KEYS.pendingIds] || [],
    summaries: values[KEYS.summaries] || [],
    auditOrders: values[KEYS.auditOrders] || [],
    activity: values[KEYS.activity] || []
  };
}

async function patchState(patch) {
  const { state } = await readAll();
  const next = { ...state, ...patch };
  await chrome.storage.local.set({ [KEYS.state]: next });
  return next;
}

async function logActivity(title, detail = "", level = "info") {
  const { activity } = await readAll();
  const item = { id: crypto.randomUUID(), title, detail, level, at: new Date().toISOString() };
  await chrome.storage.local.set({ [KEYS.activity]: [item, ...activity].slice(0, 50) });
}

async function createPollingAlarm() {
  const { config, state } = await readAll();
  if (state.connectionState !== "connected" || !state.baselineCompleted) return;
  const seconds = Math.max(120, Number(config.pollIntervalSeconds) || 120);
  await chrome.alarms.create(ALARM_NAME, { periodInMinutes: seconds / 60 });
}

async function removePollingAlarm() {
  await chrome.alarms.clear(ALARM_NAME);
}

async function getGostTab() {
  const { state } = await readAll();
  if (state.monitorTabId) {
    try {
      const tab = await chrome.tabs.get(state.monitorTabId);
      if (tab?.url?.startsWith("https://gost.ua/")) return tab;
    } catch {}
  }
  const tabs = await chrome.tabs.query({ url: ["https://gost.ua/*"] });
  return tabs.find(tab => tab.active) || tabs[0] || null;
}

async function sendPageCommand(tabId, command, payload = {}) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "OB_PAGE_COMMAND", command, payload });
    return true;
  } catch {
    return false;
  }
}

async function connectGost() {
  let tab = await getGostTab();
  if (!tab) tab = await chrome.tabs.create({ url: "https://gost.ua/" });
  await patchState({
    connectionState: "awaiting_source",
    monitorTabId: tab.id,
    lastError: null
  });
  const delivered = await sendPageCommand(tab.id, "ARM");
  await logActivity(
    "Очікуємо підключення GOST",
    delivered
      ? "Відкрийте розділ «Замовлення» та оновіть сторінку."
      : "Вкладку відкрито. Після входу в кабінет перейдіть до «Замовлення» та оновіть сторінку."
  );
  return {
    ok: true,
    message: delivered
      ? "Відкрийте розділ «Замовлення» в GOST та оновіть сторінку."
      : "Відкрийте GOST, увійдіть у кабінет, перейдіть до «Замовлення» та оновіть сторінку."
  };
}

async function disconnectGost() {
  const { state } = await readAll();
  if (state.monitorTabId) await sendPageCommand(state.monitorTabId, "DISARM");
  await removePollingAlarm();
  await patchState({ connectionState: "disconnected", monitorTabId: null, lastError: null });
  await logActivity("Моніторинг зупинено", "Підключення до джерела GOST вимкнено.");
  return { ok: true };
}

async function handleContentReady(tabId) {
  const { state } = await readAll();
  if (["awaiting_source", "scanning_history"].includes(state.connectionState)) {
    await patchState({ monitorTabId: tabId });
    await sendPageCommand(tabId, "ARM");
  } else if (state.connectionState === "connected") {
    await patchState({ monitorTabId: tabId });
    await sendPageCommand(tabId, "ARM");
  }
}

async function handleBaseline(payload, tabId) {
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  const ids = [...new Set(rows.map(row => String(row.id)).filter(Boolean))];
  const uniqueSummaries = new Map();
  for (const row of rows) {
    const summary = OrderBridgeNormalizer.listSummary(row);
    if (summary.id) uniqueSummaries.set(summary.id, { ...(uniqueSummaries.get(summary.id) || {}), ...summary });
  }
  await chrome.storage.local.set({
    [KEYS.knownIds]: ids,
    [KEYS.pendingIds]: ids.slice(0, 500),
    [KEYS.summaries]: [...uniqueSummaries.values()].map(order => ({ ...order, isNew: false }))
  });
  await patchState({
    connectionState: "connected",
    monitorTabId: tabId,
    baselineCompleted: true,
    historicalCount: ids.length,
    lastCheckAt: new Date().toISOString(),
    lastSuccessAt: new Date().toISOString(),
    lastError: null
  });
  await logActivity(
    "Початкову історію зафіксовано",
    ids.length + " наявних замовлень позначено як історичні. Вони не передаватимуться автоматично."
  );
  if (payload.truncated) {
    await logActivity(
      "Історію завантажено частково",
      "GOST повернув понад ліміт сторінок. Решта історії буде дозчитана наступними перевірками.",
      "warning"
    );
  }
  await createPollingAlarm();

  // Historical orders stay historical (their IDs are already in knownIds),
  // but fetch product details so the dashboard/audit is complete.
  const detailIds = rows
    .map(row => String(row?.id ?? ""))
    .filter(Boolean)
    .slice(0, 500);
  if (detailIds.length) {
    await logActivity(
      "Запущено отримання історичної деталізації",
      "Завантажуємо товари для " + detailIds.length + " останніх історичних замовлень. Вони не рахуються новими та не передаються."
    );
    await sendPageCommand(tabId, "FETCH_DETAILS", { ids: detailIds.slice(0, 30), historical: true });
  }
}

async function mergeListRows(rows) {
  if (!Array.isArray(rows) || !rows.length) return;
  const { summaries, knownIds } = await readAll();
  const known = new Set(knownIds.map(String));
  const map = new Map(summaries.map(item => [String(item.id), item]));
  for (const row of rows) {
    if (!row?.id) continue;
    const clean = OrderBridgeNormalizer.listSummary(row);
    const previous = map.get(clean.id) || {};
    map.set(clean.id, {
      ...previous,
      ...clean,
      isNew: typeof previous.isNew === "boolean" ? previous.isNew : !known.has(clean.id)
    });
  }
  const merged = [...map.values()]
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, 20000);
  await chrome.storage.local.set({ [KEYS.summaries]: merged });
}


async function mergeHistoricalRows(rows) {
  if (!Array.isArray(rows) || !rows.length) return;
  const { summaries, knownIds } = await readAll();
  const known = new Set(knownIds.map(String));
  const map = new Map(summaries.map(item => [String(item.id), item]));
  for (const row of rows) {
    if (!row?.id) continue;
    const clean = OrderBridgeNormalizer.listSummary(row);
    const previous = map.get(clean.id) || {};
    known.add(clean.id);
    map.set(clean.id, {
      ...previous,
      ...clean,
      isNew: typeof previous.isNew === "boolean" ? previous.isNew : false
    });
  }
  const merged = [...map.values()]
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, 20000);
  await chrome.storage.local.set({
    [KEYS.knownIds]: [...known],
    [KEYS.summaries]: merged
  });
}

async function startExportAll() {
  const { state, summaries, auditOrders } = await readAll();
  if (state.exportProgress?.status === "running") {
    return { ok: false, message: "Повна вигрузка вже виконується." };
  }
  if (state.connectionState !== "connected" || !state.baselineCompleted) {
    return { ok: false, message: "Спочатку підключіть GOST та завершіть початкову синхронізацію." };
  }
  const tab = await getGostTab();
  if (!tab) return { ok: false, message: "Не знайдено вкладку GOST. Відкрийте кабінет та оновіть сторінку." };

  const detailedIds = [...new Set([...summaries, ...auditOrders]
    .filter(order => order?.id && order.detailsParsedAt)
    .map(order => String(order.id)))];
  const startedAt = new Date().toISOString();
  await patchState({
    monitorTabId: tab.id,
    exportProgress: {
      status: "running",
      phase: "list",
      page: 0,
      lastPage: 0,
      loaded: 0,
      totalOrders: 0,
      detailsCurrent: 0,
      detailsTotal: 0,
      detailFailures: 0,
      startedAt,
      finishedAt: null,
      message: "Підготовка повної історії GOST…"
    }
  });
  await logActivity("Повну вигрузку запущено", "Зчитуємо всі сторінки історії замовлень та перевіряємо деталізацію.");
  const delivered = await sendPageCommand(tab.id, "EXPORT_ALL", { detailedIds });
  if (!delivered) {
    await patchState({
      exportProgress: {
        status: "error",
        phase: "error",
        startedAt,
        finishedAt: new Date().toISOString(),
        message: "Не вдалося зв'язатися зі сторінкою GOST. Оновіть вкладку."
      }
    });
    return { ok: false, message: "Не вдалося зв'язатися зі сторінкою GOST. Оновіть вкладку." };
  }
  return { ok: true, message: "Повну вигрузку запущено. Прогрес буде показано біля кнопки." };
}

async function addPendingIds(ids, allowKnown = false) {
  const { pendingIds, knownIds } = await readAll();
  const known = new Set(knownIds.map(String));
  const pending = new Set(pendingIds.map(String));
  for (const id of ids || []) {
    const value = String(id);
    if (value && (allowKnown || !known.has(value))) pending.add(value);
  }
  await chrome.storage.local.set({ [KEYS.pendingIds]: [...pending] });
}

async function handleOrderDetail(order) {
  const normalized = OrderBridgeNormalizer.normalizeOrder(order);
  const { knownIds, pendingIds, summaries, auditOrders, state } = await readAll();
  const known = new Set(knownIds.map(String));
  const pending = new Set(pendingIds.map(String));
  const isNew = !known.has(normalized.id);
  known.add(normalized.id);
  pending.delete(normalized.id);

  // Persist only integration-relevant product fields and operational metadata.
  // Buyer PII, addresses, comments and the raw Next.js payload are not persisted.
  const summary = {
    id: normalized.id,
    isNew,
    number: normalized.number,
    status: normalized.status,
    paymentStatus: normalized.paymentStatus,
    paymentType: normalized.paymentType,
    paymentDate: normalized.paymentDate,
    createdAt: normalized.createdAt,
    totalPrice: normalized.totalPrice,
    totalDiscount: normalized.totalDiscount,
    deliveryPrice: normalized.deliveryPrice,
    deliveryType: normalized.delivery.type,
    itemCount: normalized.productLineCount,
    totalQuantity: normalized.totalQuantity,
    products: normalized.products.map(product => ({
      subOrderId: product.subOrderId,
      id: product.id,
      externalId: product.externalId,
      sku: product.sku,
      name: product.name,
      slug: product.slug,
      category: product.category,
      categoryId: product.categoryId,
      quantity: product.quantity,
      unitCode: product.unitCode,
      packageQuantity: product.packageQuantity,
      price: product.price,
      discountPrice: product.discountPrice,
      originalPrice: product.originalPrice,
      totalPrice: product.totalPrice,
      discount: product.discount,
      isCustomOrder: product.isCustomOrder,
      active: product.active
    })),
    subOrders: normalized.subOrders,
    amountPrepaid: normalized.amountPrepaid,
    paidAmount: normalized.paidAmount,
    paymentBalance: normalized.paymentBalance,
    detailsParsedAt: new Date().toISOString()
  };

  const map = new Map(summaries.map(item => [String(item.id), item]));
  map.set(summary.id, { ...(map.get(summary.id) || {}), ...summary });
  const nextSummaries = [...map.values()]
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, 20000);

  const auditMap = new Map(auditOrders.map(item => [String(item.id), item]));
  auditMap.set(summary.id, summary);
  const nextAuditOrders = [...auditMap.values()]
    .sort((a, b) => new Date(b.detailsParsedAt || 0) - new Date(a.detailsParsedAt || 0))
    .slice(0, 500);

  await chrome.storage.local.set({
    [KEYS.knownIds]: [...known],
    [KEYS.pendingIds]: [...pending],
    [KEYS.summaries]: nextSummaries,
    [KEYS.auditOrders]: nextAuditOrders
  });

  if (isNew) {
    await patchState({
      receivedCount: (state.receivedCount || 0) + 1,
      lastSuccessAt: new Date().toISOString()
    });
    await logActivity(
      "Нове замовлення отримано",
      "№" + (normalized.number ?? normalized.id) + " · " +
        normalized.productLineCount + " товарних позицій · " +
        normalized.totalQuantity + " шт. · " +
        normalized.totalPrice.toLocaleString("uk-UA") + " ₴",
      "success"
    );
  }
}

async function handlePageEvent(eventType, payload, tabId) {
  const { state, knownIds } = await readAll();

  if (eventType === "BRIDGE_READY") {
    if (["awaiting_source", "scanning_history", "connected"].includes(state.connectionState)) {
      await patchState({ monitorTabId: tabId });
      await sendPageCommand(tabId, "ARM");
    }
    return;
  }

  if (eventType === "BRIDGE_ARMED") {
    await patchState({ monitorTabId: tabId });
    return;
  }

  if (eventType === "AUTH_AVAILABLE") {
    if (state.connectionState === "awaiting_source") {
      if (payload.reused) {
        if (state.baselineCompleted) {
          const current = await readAll();
          await patchState({
            connectionState: "connected",
            monitorTabId: tabId,
            lastError: null,
            lastSuccessAt: new Date().toISOString()
          });
          await createPollingAlarm();
          await sendPageCommand(tabId, "POLL_NOW", {
            knownIds: current.knownIds,
            pendingIds: current.pendingIds
          });
          await logActivity("Повторне підключення відновлено", "Використано активну авторизацію GOST без перезавантаження сторінки.");
        } else {
          await patchState({ connectionState: "scanning_history", monitorTabId: tabId, lastError: null });
          await sendPageCommand(tabId, "FETCH_BASELINE");
          await logActivity("Авторизацію GOST відновлено", "Запущено початкове сканування історії.");
        }
      } else {
        await patchState({ monitorTabId: tabId });
        await logActivity("Авторизований запит GOST виявлено", "Bearer-заголовок визначено; значення не зберігається.");
        if (state.baselineCompleted) {
          await patchState({ connectionState: "connected", monitorTabId: tabId, lastError: null });
          await createPollingAlarm();
        }
      }
    } else if (["auth_expired", "page_unavailable", "error"].includes(state.connectionState)) {
      await patchState({
        connectionState: state.baselineCompleted ? "connected" : "awaiting_source",
        monitorTabId: tabId,
        lastError: null
      });
      await createPollingAlarm();
      await logActivity("Авторизацію GOST відновлено", "Виявлено новий авторизований запит.");
    }

    // One-time migration for users who already completed the baseline in an older build.
    const refreshed = await readAll();
    if (refreshed.state.connectionState === "connected" &&
        refreshed.state.baselineCompleted &&
        refreshed.state.historicalDetailBackfillPending) {
      const missingDetails = refreshed.summaries
        .filter(order => order?.id && !order.detailsParsedAt)
        .map(order => String(order.id))
        .slice(0, 500);
      await patchState({ historicalDetailBackfillPending: false });
      if (missingDetails.length) {
        await logActivity(
          "Запущено дозавантаження історичної деталізації",
          "Завантажуємо товари для " + missingDetails.length + " замовлень, що були отримані попередньою версією."
        );
        await sendPageCommand(tabId, "FETCH_DETAILS", { ids: missingDetails, historical: true });
      }
    }
    return;
  }

  if (eventType === "ORDERS_CAPTURED") {
    await patchState({ monitorTabId: tabId });
    if (!state.baselineCompleted) {
      await patchState({ connectionState: "scanning_history" });
      await logActivity("API замовлень виявлено", "Зчитуємо наявну історію без її передачі.");
      await sendPageCommand(tabId, "FETCH_BASELINE");
    } else {
      await mergeListRows(payload.rows || []);
      const known = new Set(knownIds.map(String));
      const { pendingIds } = await readAll();
      const pending = new Set(pendingIds.map(String));
      const newIds = (payload.rows || []).map(row => String(row.id)).filter(id => id && !known.has(id) && !pending.has(id));
      if (newIds.length) {
        await addPendingIds(newIds);
        await sendPageCommand(tabId, "FETCH_DETAILS", { ids: newIds });
      }
    }
    return;
  }

  if (eventType === "BASELINE_COMPLETE") {
    await handleBaseline(payload, tabId);
    return;
  }


  if (eventType === "EXPORT_ALL_ROWS") {
    await mergeHistoricalRows(payload.rows || []);
    const current = await readAll();
    await patchState({
      exportProgress: {
        ...(current.state.exportProgress || {}),
        phase: "list",
        page: payload.chunkIndex ?? 0,
        lastPage: payload.chunks ?? 0,
        loaded: payload.loadedOrders ?? 0,
        totalOrders: payload.totalOrders ?? 0,
        message: "Зчитано замовлень: " + Number(payload.loadedOrders || 0).toLocaleString("uk-UA")
      }
    });
    return;
  }

  if (eventType === "EXPORT_ALL_PROGRESS") {
    const current = await readAll();
    await patchState({
      exportProgress: {
        ...(current.state.exportProgress || {}),
        ...payload,
        status: "running",
        message: payload.phase === "details"
          ? "Деталізація замовлень: " + Number(payload.current || 0).toLocaleString("uk-UA") +
            " / " + Number(payload.total || 0).toLocaleString("uk-UA")
          : "Сторінки GOST: " + Number(payload.page || 0) + " / " + Number(payload.lastPage || 0)
      }
    });
    return;
  }

  if (eventType === "EXPORT_ALL_COMPLETE") {
    const finishedAt = new Date().toISOString();
    await patchState({
      exportProgress: {
        ...(state.exportProgress || {}),
        ...payload,
        status: payload.truncated ? "partial" : "complete",
        phase: "complete",
        finishedAt,
        message: payload.truncated
          ? "Досягнуто ліміт сторінок. Вивантажено частину історії."
          : "Повну історію завантажено. Формуємо Excel…"
      }
    });
    await logActivity(
      payload.truncated ? "Вигрузку завершено частково" : "Повну вигрузку завершено",
      Number(payload.totalOrders || 0).toLocaleString("uk-UA") + " замовлень · " +
        Number(payload.detailsLoaded || 0).toLocaleString("uk-UA") + " деталей · " +
        Number(payload.detailFailures || 0).toLocaleString("uk-UA") + " помилок деталізації.",
      payload.truncated || payload.detailFailures ? "warning" : "success"
    );
    return;
  }

  if (eventType === "EXPORT_ALL_FAILED") {
    await patchState({
      exportProgress: {
        ...(state.exportProgress || {}),
        status: "error",
        phase: "error",
        finishedAt: new Date().toISOString(),
        message: payload.message || "Не вдалося виконати повну вигрузку."
      }
    });
    await logActivity("Повну вигрузку перервано", payload.message || "Невідома помилка.", "warning");
    return;
  }

  if (eventType === "POLL_RESULT") {
    await mergeListRows(payload.rows || []);
    await addPendingIds(payload.newIds || []);
    return;
  }

  if (eventType === "ORDER_DETAIL") {
    // Do not misclassify a historical order opened by the user during onboarding.
    if (!state.baselineCompleted) return;
    await handleOrderDetail(payload.order);
    return;
  }

  if (eventType === "ORDER_DETAIL_FAILED") {
    await addPendingIds([payload.id], true);
    await patchState({
      errorCount: state.errorCount + 1,
      lastError: payload.message || "Не вдалося отримати деталізацію замовлення."
    });
    await logActivity("Не вдалося отримати деталізацію", "ID " + payload.id + ": " +
      (payload.message || "невідома помилка"), "warning");
    if (payload.auth) {
      await patchState({ connectionState: "auth_expired" });
      await removePollingAlarm();
    }
    return;
  }

  if (eventType === "POLL_COMPLETE") {
    await patchState({
      connectionState: "connected",
      monitorTabId: tabId,
      lastCheckAt: payload.checkedAt || new Date().toISOString(),
      lastError: null
    });
    return;
  }

  if (eventType === "BRIDGE_ERROR") {
    const auth = Boolean(payload.auth || payload.authMissing);
    await patchState({
      connectionState: auth ? "auth_expired" : "error",
      lastCheckAt: new Date().toISOString(),
      lastError: payload.message || "Помилка під час перевірки GOST.",
      errorCount: state.errorCount + 1
    });
    await logActivity(auth ? "Потрібна авторизація GOST" : "Помилка синхронізації",
      payload.message || "Невідома помилка", "warning");
    if (auth) await removePollingAlarm();
  }
}

async function pollNow(manual = false) {
  const { state, config, knownIds, pendingIds } = await readAll();
  if (state.connectionState !== "connected" || !state.baselineCompleted) {
    return { ok: false, message: "Спочатку підключіть GOST та завершіть початкове сканування." };
  }
  const tab = await getGostTab();
  if (!tab) {
    await patchState({
      connectionState: "page_unavailable",
      lastError: "Не знайдено відкриту вкладку GOST. Відкрийте кабінет та оновіть сторінку."
    });
    return { ok: false, message: "Відкрийте вкладку GOST." };
  }
  const pollCounter = (state.pollCounter || 0) + 1;
  const fullScan = pollCounter % 5 === 0;
  await patchState({ monitorTabId: tab.id, pollCounter });
  const delivered = await sendPageCommand(tab.id, "POLL_NOW", { knownIds, pendingIds, fullScan });
  if (!delivered) {
    await patchState({
      connectionState: "page_unavailable",
      lastError: "Не вдалося зв'язатися зі сторінкою GOST. Оновіть її."
    });
    return { ok: false, message: "Оновіть вкладку GOST." };
  }
  if (manual) await logActivity("Перевірку запущено вручну", "Очікуємо відповідь GOST.");
  return { ok: true };
}

chrome.runtime.onInstalled.addListener(async details => {
  const values = await chrome.storage.local.get(KEYS.state);
  if (!values[KEYS.state]) {
    await chrome.storage.local.set({
      [KEYS.state]: DEFAULT_STATE,
      [KEYS.config]: DEFAULT_CONFIG,
      [KEYS.knownIds]: [],
      [KEYS.pendingIds]: [],
      [KEYS.summaries]: [],
      [KEYS.auditOrders]: [],
      [KEYS.activity]: []
    });
  }
  if (details.reason === "install") {
    await logActivity("Order Bridge встановлено", "Версія 0.2.0 · Stage 2.");
  } else if (details.reason === "update") {
    await patchState({ historicalDetailBackfillPending: true });
  }
  await createPollingAlarm();
});

chrome.runtime.onStartup.addListener(() => { void createPollingAlarm(); });
chrome.action.onClicked.addListener(async tab => { if(!tab?.id||!tab.url?.startsWith("https://gost.ua/"))return; try{await chrome.tabs.sendMessage(tab.id,{type:"OB_TOGGLE_PANEL"});}catch{} });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM_NAME) void pollNow(false);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "OB_CONTENT_READY") {
    if (sender.tab?.id && sender.tab.url?.startsWith("https://gost.ua/")) {
      void handleContentReady(sender.tab.id).then(() => sendResponse({ ok: true }));
      return true;
    }
  }
  if (message?.type === "OB_PAGE_EVENT") {
    const tab = sender.tab;
    if (!tab?.id || !tab.url?.startsWith("https://gost.ua/")) {
      sendResponse({ ok: false });
      return false;
    }
    pageEventQueue = pageEventQueue
      .catch(() => {})
      .then(() => handlePageEvent(message.eventType, message.payload || {}, tab.id));
    pageEventQueue
      .then(() => sendResponse({ ok: true }))
      .catch(error => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (message?.type === "OB_CONNECT_GOST") {
    void connectGost().then(sendResponse).catch(error => sendResponse({ ok: false, message: String(error) }));
    return true;
  }
  if (message?.type === "OB_DISCONNECT_GOST") {
    void disconnectGost().then(sendResponse).catch(error => sendResponse({ ok: false, message: String(error) }));
    return true;
  }
  if (message?.type === "OB_EXPORT_ALL") {
    void startExportAll().then(sendResponse).catch(error => sendResponse({
      ok: false, message: String(error?.message || error)
    }));
    return true;
  }
  if (message?.type === "OB_CHECK_NOW") {
    void pollNow(true).then(sendResponse).catch(error => sendResponse({ ok: false, message: String(error) }));
    return true;
  }
  if (message?.type === "OB_SAVE_CONFIG") {
    void (async () => {
      const { config } = await readAll();
      const interval = Math.max(120, Number(message.config?.pollIntervalSeconds) || 120);
      const nextConfig = { ...config, pollIntervalSeconds: interval };
      await chrome.storage.local.set({ [KEYS.config]: nextConfig });
      await createPollingAlarm();
      await logActivity("Налаштування збережено", "Інтервал перевірки: " + interval + " секунд.");
      return { ok: true };
    })().then(sendResponse).catch(error => sendResponse({ ok: false, message: String(error) }));
    return true;
  }
  if (message?.type === "OB_GET_SNAPSHOT") {
    void readAll().then(sendResponse).catch(error => sendResponse({ ok: false, message: String(error) })); return true;
  }
  if(message?.type==="OB_GET_PANEL_STATE"){void chrome.storage.local.get(KEYS.panelCollapsed).then(v=>sendResponse({collapsed:!!v[KEYS.panelCollapsed]}));return true;}
  if(message?.type==="OB_GET_ORDERS_COLLAPSED"){void chrome.storage.local.get("ob_orders_collapsed").then(v=>sendResponse({collapsed:!!v.ob_orders_collapsed}));return true;}
  if(message?.type==="OB_SET_ORDERS_COLLAPSED"){void chrome.storage.local.set({ob_orders_collapsed:!!message.collapsed}).then(()=>sendResponse({ok:true})).catch(e=>sendResponse({ok:false,message:String(e)}));return true;}
  if(message?.type==="OB_SET_PANEL_COLLAPSED"){void chrome.storage.local.set({[KEYS.panelCollapsed]:!!message.collapsed}).then(()=>sendResponse({ok:true})).catch(e=>sendResponse({ok:false,message:String(e)}));return true;}
  if (message?.type === "OB_GET_LAUNCHER_POSITION") {
    void chrome.storage.local.get(KEYS.launcherPosition).then(v => sendResponse({ position: v[KEYS.launcherPosition] || null }));
    return true;
  }
  if (message?.type === "OB_SET_LAUNCHER_POSITION") {
    const p = message.position;
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
      void chrome.storage.local.set({ [KEYS.launcherPosition]: { x: Math.round(p.x), y: Math.round(p.y) } })
        .then(() => sendResponse({ ok: true }))
        .catch(e => sendResponse({ ok: false, message: String(e) }));
    } else sendResponse({ ok: false });
    return true;
  }
  return false;
});
