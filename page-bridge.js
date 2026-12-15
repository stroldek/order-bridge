(() => {
  "use strict";
  if (window.__ORDER_BRIDGE_PAGE_BRIDGE__) return;
  window.__ORDER_BRIDGE_PAGE_BRIDGE__ = true;

  const CHANNEL = "ORDER_BRIDGE_PAGE_CHANNEL";
  const nativeFetch = window.fetch.bind(window);
  let armed = false;
  let bearerAuthorization = null;
  let buildId = window.__NEXT_DATA__?.buildId || null;
  let locale = document.documentElement.lang || "uk";
  let polling = false;
  let exportingAll = false;
  const detailRequests = new Map();

  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

  const emit = (type, payload = {}) => {
    window.postMessage({ channel: CHANNEL, direction: "PAGE_TO_EXTENSION", type, payload }, "*");
  };

  const isOrdersApi = value => {
    try {
      const url = new URL(value, location.href);
      return url.hostname === "api.gost.ua" && url.pathname === "/api/v1/profile/orders";
    } catch { return false; }
  };

  const isNextOrderData = value => {
    try {
      const url = new URL(value, location.href);
      if (url.origin !== location.origin || !url.pathname.includes("/_next/data/")) return false;
      if (!url.pathname.includes("/partner-orders/")) return false;
      const match = url.pathname.match(/\/_next\/data\/([^/]+)\//);
      if (match) buildId = match[1];
      return true;
    } catch { return false; }
  };

  function rememberAuthorization(headers, requestUrl) {
    if (!isOrdersApi(requestUrl)) return;
    try {
      const normalized = new Headers(headers || {});
      const value = normalized.get("authorization");
      if (value && /^Bearer\s+\S+/i.test(value)) {
        const reused = Boolean(bearerAuthorization && bearerAuthorization === value);
        // Keep the current token only in this page's memory. If the initial
        // GOST request races the extension handshake, ARM can reuse it.
        bearerAuthorization = value;
        if (armed) emit("AUTH_AVAILABLE", { available: true, reused });
      }
    } catch {}
  }

  function parseJson(text) {
    if (!text) return null;
    if (typeof text === "object") return text;
    try { return JSON.parse(text); } catch { return null; }
  }

  function summarizeRows(payload) {
    const rows = Array.isArray(payload?.data) ? payload.data : [];
    return rows.map(item => ({
      id: String(item?.id ?? ""),
      number: item?.number ?? null,
      totalPrice: Number(item?.total_price ?? 0) || 0,
      paymentDate: item?.payment_date ?? null,
      createdAt: item?.created_at ?? null,
      status: item?.status ?? null,
      paymentStatus: item?.payment_status ?? null,
      paymentType: item?.payment_type ?? null
    })).filter(item => item.id);
  }

  function readNextOrder(payload, expectedId) {
    const order = payload?.pageProps?.initialState?.orders?.order ??
      payload?.props?.pageProps?.initialState?.orders?.order ?? null;
    if (!order || String(order.id) !== String(expectedId)) return null;
    return order;
  }

  async function cloneAndCapture(response, requestUrl) {
    if (!armed || !response?.ok) return;
    if (isOrdersApi(requestUrl)) {
      try {
        const payload = await response.clone().json();
        const rows = summarizeRows(payload);
        emit("ORDERS_CAPTURED", {
          rows,
          currentPage: payload?.meta?.current_page ?? 1,
          lastPage: payload?.meta?.last_page ?? 1,
          total: payload?.meta?.orders_total ?? payload?.meta?.total ?? rows.length,
          source: "page"
        });
      } catch {}
      return;
    }
    if (isNextOrderData(requestUrl)) {
      try {
        const payload = await response.clone().json();
        const match = String(requestUrl).match(/partner-orders\/([^/?]+)\.json/);
        const id = match?.[1];
        const order = id ? readNextOrder(payload, id) : null;
        if (order) emit("ORDER_DETAIL", { order });
      } catch {}
    }
  }

  // The Bearer value stays inside this page-context closure.
  window.fetch = async function(input, init) {
    const requestUrl = typeof input === "string" ? input : input?.url || "";
    let headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      try {
        const overrides = new Headers(init.headers);
        overrides.forEach((value, name) => headers.set(name, value));
      } catch {}
    }
    rememberAuthorization(headers, requestUrl);
    const response = await nativeFetch(input, init);
    if (armed) void cloneAndCapture(response, requestUrl);
    return response;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    this.__obRequestUrl = new URL(url, location.href).href;
    this.__obRequestHeaders = {};
    return originalOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
    if (this.__obRequestHeaders) this.__obRequestHeaders[String(name).toLowerCase()] = String(value);
    return originalSetRequestHeader.call(this, name, value);
  };
  XMLHttpRequest.prototype.send = function(...args) {
    const requestUrl = this.__obRequestUrl || "";
    if (armed && isOrdersApi(requestUrl)) {
      rememberAuthorization(this.__obRequestHeaders || {}, requestUrl);
      this.addEventListener("loadend", () => {
        if (this.status < 200 || this.status >= 300) return;
        const payload = this.responseType === "json" ? this.response : parseJson(this.responseText);
        if (!payload) return;
        const rows = summarizeRows(payload);
        emit("ORDERS_CAPTURED", {
          rows,
          currentPage: payload?.meta?.current_page ?? 1,
          lastPage: payload?.meta?.last_page ?? 1,
          total: payload?.meta?.orders_total ?? payload?.meta?.total ?? rows.length,
          source: "xhr"
        });
      }, { once: true });
    } else if (armed && isNextOrderData(requestUrl)) {
      this.addEventListener("loadend", () => {
        if (this.status < 200 || this.status >= 300) return;
        const payload = this.responseType === "json" ? this.response : parseJson(this.responseText);
        const match = requestUrl.match(/partner-orders\/([^/?]+)\.json/);
        const order = match ? readNextOrder(payload, match[1]) : null;
        if (order) emit("ORDER_DETAIL", { order });
      }, { once: true });
    }
    return originalSend.apply(this, args);
  };

  async function requestJson(url, options = {}, treatAuthFailure = true) {
    const response = await nativeFetch(url, options);
    if (treatAuthFailure && (response.status === 401 || response.status === 403)) {
      const error = new Error("GOST відхилив авторизований запит.");
      error.auth = true;
      throw error;
    }
    if (!response.ok) throw new Error("HTTP " + response.status + " для " + new URL(url).pathname);
    return response.json();
  }

  function apiUrl(page) {
    return "https://api.gost.ua/api/v1/profile/orders?page=" + page +
      "&lang=" + encodeURIComponent(locale || "uk");
  }

  async function fetchOrdersPage(page) {
    if (!bearerAuthorization) {
      const error = new Error("Не знайдено авторизований Bearer-заголовок. Оновіть сторінку замовлень GOST.");
      error.authMissing = true;
      throw error;
    }
    return requestJson(apiUrl(page), {
      method: "GET",
      credentials: "omit",
      headers: { "Authorization": bearerAuthorization, "Accept": "application/json" }
    });
  }

  function setBuildIdFromWindow() {
    if (!buildId && window.__NEXT_DATA__?.buildId) buildId = window.__NEXT_DATA__.buildId;
    if (window.__NEXT_DATA__?.locale) locale = window.__NEXT_DATA__.locale;
  }

  async function fetchOrderDetail(id) {
    setBuildIdFromWindow();
    if (!buildId) throw new Error("Не вдалося визначити Next.js build ID. Перезавантажте кабінет GOST.");
    const path = "/_next/data/" + encodeURIComponent(buildId) + "/" +
      encodeURIComponent(locale || "uk") + "/partner-orders/" +
      encodeURIComponent(id) + ".json?id=" + encodeURIComponent(id);
    // Match the request headers used by Next.js when it loads a page's JSON data.
    // Never forward the API Bearer token to gost.ua; it belongs only to api.gost.ua.
    const headers = { "Accept": "application/json", "x-nextjs-data": "1" };
    const payload = await requestJson(new URL(path, location.origin).href, {
      method: "GET", credentials: "same-origin", headers
    }, false);
    const order = readNextOrder(payload, id);
    if (!order) throw new Error("У відповіді Next.js не знайдено деталізацію замовлення " + id + ".");
    return order;
  }

  async function fetchOrderDetailOnce(id) {
    const key = String(id);
    if (detailRequests.has(key)) return detailRequests.get(key);
    const request = (async () => {
      let lastError;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try { return await fetchOrderDetail(key); }
        catch (error) {
          lastError = error;
          if (attempt < 2) {
            const currentBuildId = window.__NEXT_DATA__?.buildId;
            if (currentBuildId) buildId = currentBuildId;
            await delay(attempt === 0 ? 700 : 1600);
          }
        }
      }
      throw lastError;
    })();
    detailRequests.set(key, request);
    try { return await request; }
    finally { detailRequests.delete(key); }
  }

  async function scanOrders({ knownIds = [], pendingIds = [], fullScan = false, baseline = false } = {}) {
    if (exportingAll) return;
    if (polling) {
      emit("BRIDGE_ERROR", { message: "Попередня перевірка ще виконується." });
      return;
    }
    polling = true;
    try {
      setBuildIdFromWindow();
      const known = new Set(knownIds.map(String));
      const pending = new Set(pendingIds.map(String));
      const allRows = [];
      let page = 1;
      let lastPage = 1;
      const maxPages = baseline || fullScan ? 200 : 25;
      do {
        const payload = await fetchOrdersPage(page);
        const rows = summarizeRows(payload);
        allRows.push(...rows);
        lastPage = Math.max(1, Number(payload?.meta?.last_page || 1));
        emit("SCAN_PROGRESS", { page, lastPage, loaded: allRows.length });
        if (!baseline && !fullScan && rows.some(row => known.has(row.id))) break;
        page += 1;
      } while (page <= lastPage && page <= maxPages);

      if (baseline) {
        emit("BASELINE_COMPLETE", {
          rows: allRows,
          pagesScanned: Math.min(page - 1, maxPages),
          lastPage,
          truncated: lastPage > maxPages
        });
        return;
      }

      const ids = new Set(allRows.filter(row => !known.has(row.id)).map(row => row.id));
      for (const id of pending) ids.add(id);
      emit("POLL_RESULT", {
        rows: allRows,
        newIds: [...ids],
        pagesScanned: Math.min(page - 1, maxPages),
        lastPage
      });

      let authFailure = false;
      for (const id of [...ids].slice(0, 30)) {
        try {
          const order = await fetchOrderDetailOnce(id);
          emit("ORDER_DETAIL", { order });
        } catch (error) {
          const isAuthFailure = Boolean(error?.auth || error?.authMissing);
          if (isAuthFailure) {
            authFailure = true;
            break;
          }
          emit("ORDER_DETAIL_FAILED", {
            id,
            message: String(error?.message || error),
            auth: false
          });
        }
      }
      if (authFailure) {
        emit("BRIDGE_ERROR", { message: "Сесія GOST більше не дозволяє отримувати деталізацію замовлень.", auth: true });
      } else {
        emit("POLL_COMPLETE", { checkedAt: new Date().toISOString() });
      }
    } catch (error) {
      emit("BRIDGE_ERROR", {
        message: String(error?.message || error),
        auth: Boolean(error?.auth || error?.authMissing),
        authMissing: Boolean(error?.authMissing)
      });
    } finally {
      polling = false;
    }
  }


  async function exportAllOrders({ detailedIds = [] } = {}) {
    if (exportingAll || polling) {
      emit("EXPORT_ALL_FAILED", { message: "Інша перевірка GOST ще виконується. Спробуйте трохи пізніше." });
      return;
    }
    exportingAll = true;
    try {
      setBuildIdFromWindow();
      if (!bearerAuthorization) {
        const error = new Error("Не знайдено авторизовану сесію GOST. Оновіть сторінку «Замовлення».");
        error.authMissing = true;
        throw error;
      }

      const MAX_EXPORT_PAGES = 2000;
      const uniqueRows = new Map();
      let page = 1;
      let lastPage = 1;
      let reportedTotal = 0;
      do {
        const payload = await fetchOrdersPage(page);
        const pageRows = summarizeRows(payload);
        for (const row of pageRows) uniqueRows.set(row.id, row);
        lastPage = Math.max(1, Number(payload?.meta?.last_page || 1));
        reportedTotal = Number(
          payload?.meta?.orders_total ?? payload?.meta?.total ?? reportedTotal
        ) || reportedTotal;
        if (page % 5 === 0 || page === lastPage || page === MAX_EXPORT_PAGES) {
          emit("EXPORT_ALL_PROGRESS", {
            phase: "list",
            page,
            lastPage: Math.min(lastPage, MAX_EXPORT_PAGES),
            loaded: uniqueRows.size,
            totalOrders: reportedTotal || uniqueRows.size
          });
        }
        page += 1;
      } while (page <= lastPage && page <= MAX_EXPORT_PAGES);

      const rows = [...uniqueRows.values()];
      const chunks = Math.ceil(rows.length / 200);
      for (let index = 0; index < chunks; index += 1) {
        const chunk = rows.slice(index * 200, (index + 1) * 200);
        emit("EXPORT_ALL_ROWS", {
          rows: chunk,
          chunkIndex: index + 1,
          chunks,
          loadedOrders: Math.min((index + 1) * 200, rows.length),
          totalOrders: rows.length
        });
      }

      const alreadyDetailed = new Set((detailedIds || []).map(String));
      const missingDetails = rows
        .map(row => row.id)
        .filter(id => id && !alreadyDetailed.has(String(id)));
      let detailsLoaded = 0;
      let detailFailures = 0;

      emit("EXPORT_ALL_PROGRESS", {
        phase: "details",
        current: 0,
        total: missingDetails.length,
        detailsTotal: missingDetails.length,
        detailFailures: 0,
        totalOrders: rows.length
      });

      for (let index = 0; index < missingDetails.length; index += 1) {
        const id = missingDetails[index];
        try {
          const order = await fetchOrderDetailOnce(id);
          emit("ORDER_DETAIL", { order });
          detailsLoaded += 1;
        } catch (error) {
          detailFailures += 1;
          emit("ORDER_DETAIL_FAILED", {
            id,
            message: String(error?.message || error),
            auth: Boolean(error?.auth || error?.authMissing)
          });
          if (error?.auth || error?.authMissing) {
            emit("EXPORT_ALL_FAILED", {
              message: "Сесія GOST перестала дозволяти читання деталей. Повторно увійдіть у кабінет і запустіть вигрузку ще раз."
            });
            return;
          }
        }

        if ((index + 1) % 5 === 0 || index === missingDetails.length - 1) {
          emit("EXPORT_ALL_PROGRESS", {
            phase: "details",
            current: index + 1,
            total: missingDetails.length,
            detailsLoaded,
            detailFailures,
            totalOrders: rows.length
          });
        }
        if (index < missingDetails.length - 1) await delay(140);
      }

      emit("EXPORT_ALL_COMPLETE", {
        totalOrders: rows.length,
        reportedTotal,
        pagesScanned: Math.min(lastPage, MAX_EXPORT_PAGES),
        totalPages: lastPage,
        truncated: lastPage > MAX_EXPORT_PAGES,
        detailsRequested: missingDetails.length,
        detailsLoaded,
        detailFailures
      });
    } catch (error) {
      emit("EXPORT_ALL_FAILED", {
        message: String(error?.message || error),
        auth: Boolean(error?.auth || error?.authMissing)
      });
    } finally {
      exportingAll = false;
    }
  }

  window.addEventListener("message", event => {
    if (event.source !== window || event.data?.channel !== CHANNEL ||
        event.data?.direction !== "EXTENSION_TO_PAGE") return;
    const { type, payload = {} } = event.data;
    if (type === "ARM") {
      armed = true;
      setBuildIdFromWindow();
      emit("BRIDGE_ARMED", { buildIdAvailable: Boolean(buildId) });
      // A still-open authenticated GOST tab can reconnect without requiring a reload.
      if (bearerAuthorization) emit("AUTH_AVAILABLE", { available: true, reused: true });
    } else if (type === "DISARM") {
      // Keep the token only in this page's memory closure. It is not sent to the
      // extension, persisted, logged, or used while disarmed.
      armed = false;
      emit("BRIDGE_DISARMED", { authorizationCached: Boolean(bearerAuthorization) });
    } else if (type === "FETCH_BASELINE") {
      void scanOrders({ baseline: true });
    } else if (type === "POLL_NOW") {
      void scanOrders(payload);
    } else if (type === "EXPORT_ALL") {
      void exportAllOrders(payload);
    } else if (type === "FETCH_DETAILS") {
      (async () => {
        const ids = [...new Set((payload.ids || []).map(String).filter(Boolean))].slice(0, 30);
        let completed = 0;
        for (const id of ids) {
          try {
            const order = await fetchOrderDetailOnce(id);
            emit("ORDER_DETAIL", { order });
          } catch (error) {
            emit("ORDER_DETAIL_FAILED", { id, message: String(error?.message || error) });
          }
          completed += 1;
          if (completed < ids.length) await delay(120);
        }
        emit("DETAIL_BATCH_COMPLETE", {
          requested: ids.length, completed, historical: Boolean(payload.historical)
        });
      })();
    }
  });

  emit("BRIDGE_READY", { buildIdAvailable: Boolean(buildId) });
})();