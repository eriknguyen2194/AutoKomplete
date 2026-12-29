/**
 * Content script: tìm ảnh captcha trên trang, gửi cho background giải, điền vào ô.
 *
 * Chạy trong isolated world. Không dùng thư viện ngoài. Tự giải khi captcha
 * xuất hiện/đổi ảnh (nếu bật "Tự động giải" trong popup), và luôn sẵn sàng cho
 * lệnh giải thủ công từ popup (message SOLVE_HERE).
 */

(() => {
  if (globalThis.__autoKomplete) return;

  const IMG_SELECTORS = [
    'img[src*="captcha" i]',
    'img[src*="capcha" i]',
    'img[src*="verifycode" i]',
    'img[src*="verify" i]',
    'img[src*="checkcode" i]',
    'img[src*="imgcode" i]',
    'img[src*="randomimage" i]',
    'img[src*="securimage" i]',
    'img[id*="captcha" i]',
    'img[name*="captcha" i]',
    'img[class*="captcha" i]',
    'img[alt*="captcha" i]',
    'img[title*="captcha" i]',
    'img[id*="maxacnhan" i]',
    'img[id*="ma-xac-nhan" i]',
    "canvas[id*='captcha' i]",
    "canvas[class*='captcha' i]",
  ].join(",");

  const INPUT_SELECTORS = [
    "input[type=text]",
    "input[type=tel]",
    "input:not([type])",
  ].join(",");

  const NAME_HINT = /captcha|capcha|cvalue|verify|checkcode|ma.?xac.?nhan|xac.?nhan|code|otp/i;

  const MAX_SOLVED_CACHE = 50;
  const solvedBySrc = new Map(); // src -> text đã giải (tránh giải lại cùng ảnh)
  const inFlight = new Set(); // tránh gửi trùng cùng 1 ảnh khi OCR đang chạy
  const recentTimes = [];
  let timer = null;
  let observer = null;

  const log = (...a) => console.debug("[autokomplete]", ...a);

  /* ----------------------------- phát hiện ----------------------------- */

  function sizeOf(el) {
    const r = el.getBoundingClientRect();
    const w = Math.max(el.naturalWidth || 0, el.width || 0, Math.round(r.width));
    const h = Math.max(el.naturalHeight || 0, el.height || 0, Math.round(r.height));
    return { w, h };
  }

  function isVisible(el) {
    if (!el || el.closest('[aria-hidden="true"], [hidden], .ant-tabs-tabpane-inactive')) return false;
    if (typeof el.checkVisibility === "function") {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
  }

  function looksLikeCaptcha(el) {
    if (!isVisible(el)) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    if (el.tagName === "IMG" && (!el.complete || !el.naturalWidth)) return false;
    const { w, h } = sizeOf(el);
    if (!w || !h) return false;
    if (w < 50 || h < 18) return false; // quá nhỏ: icon
    if (w > 480 || h > 200) return false; // quá lớn: banner
    const ratio = w / h;
    return ratio >= 1 && ratio <= 8;
  }

  function collectImages(root = document) {
    const out = [];
    const push = (el) => {
      if (el && !out.includes(el) && looksLikeCaptcha(el)) out.push(el);
    };
    try {
      root.querySelectorAll(IMG_SELECTORS).forEach(push);
    } catch {
      /* selector có thể lỗi trên DOM lạ */
    }
    // Dự phòng: ảnh/canvas/svg nằm gần ô nhập có tên gợi ý captcha.
    if (root.querySelectorAll) {
      const hinted = root.querySelectorAll(INPUT_SELECTORS);
      hinted.forEach((inp) => {
        const id = `${inp.name || ""} ${inp.id || ""} ${inp.placeholder || ""}`;
        if (!NAME_HINT.test(id)) return;
        let container = inp.parentElement;
        for (let depth = 0; depth < 4 && container && container !== document.body; depth++) {
          container.querySelectorAll("img, canvas, svg").forEach((el) => {
            if (looksLikeCaptcha(el)) push(el);
          });
          if (container.tagName === "FORM") break;
          container = container.parentElement;
        }
      });
    }
    const inDialog = out.filter((el) => el.closest('[role="dialog"], .ant-modal'));
    return inDialog.length ? inDialog : out;
  }

  function findInput(img) {
    let node = img;
    for (let depth = 0; depth < 10 && node; depth++) {
      const container = node.parentElement;
      if (!container || container === document.body) break;
      const inputs = [...container.querySelectorAll(INPUT_SELECTORS)].filter(
        (i) => !i.disabled && !i.readOnly && i.type !== "hidden" && isVisible(i),
      );
      if (inputs.length) {
        const hinted = inputs.find((i) => NAME_HINT.test(`${i.name} ${i.id} ${i.placeholder} ${i.className}`));
        if (hinted) return hinted;
        if (inputs.length === 1) return inputs[0];
        // nhiều input: chọn cái gần ảnh nhất
        const ir = img.getBoundingClientRect();
        return inputs
          .map((i) => {
            const r = i.getBoundingClientRect();
            return { i, d: Math.abs(r.top - ir.top) + Math.abs(r.left - ir.right) };
          })
          .sort((a, b) => a.d - b.d)[0].i;
      }
      if (container.matches('[role="tabpanel"], .ant-tabs-tabpane, [role="dialog"], .ant-modal, form')) break;
      node = container;
    }
    return null;
  }

  async function snapshot(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === "canvas") {
      try {
        return el.toDataURL("image/png");
      } catch {
        throw new Error("Không đọc được canvas captcha (bị chặn)");
      }
    }
    const { w, h } = sizeOf(el);
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    // Nền trắng: nhiều captcha PNG/SVG có nền trong suốt, ONNX cần nền sáng.
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    if (tag === "svg") {
      const xml = new XMLSerializer().serializeToString(el);
      const img = new Image();
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error("Không render được SVG captcha"));
      });
      ctx.drawImage(img, 0, 0, w, h);
    } else {
      ctx.drawImage(el, 0, 0, w, h);
    }
    try {
      return c.toDataURL("image/png");
    } catch {
      throw new Error("Ảnh captcha khác nguồn (CORS) nên không đọc được pixel");
    }
  }

  /* ------------------------------ điền kết quả ------------------------------ */

  function setNativeValue(input, value) {
    const proto = Object.getPrototypeOf(input);
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "a" }));
  }

  function clickSubmit(input) {
    const scope = input.closest("form") || input.closest("div") || document;
    const btn = [...scope.querySelectorAll("button, input[type=submit], a.btn, a.button")].find((b) =>
      /đăng nhập|dang nhap|gửi|gui|tiếp tục|tiep tuc|xác nhận|xac nhan|tra cứu|tra cuu|submit|login|ok/i.test(
        b.textContent || b.value || "",
      ),
    );
    if (btn) btn.click();
  }

  /* -------------------------------- luồng giải ------------------------------- */

  function rateLimited(settings) {
    const now = Date.now();
    while (recentTimes.length && now - recentTimes[0] > 60000) recentTimes.shift();
    return recentTimes.length >= (settings.maxPerMinute || 12);
  }

  async function askBackground(image, settings) {
    if (!chrome.runtime?.id) throw new Error("Extension vừa được nạp lại, hãy tải lại trang");
    return chrome.runtime.sendMessage({ type: "SOLVE", image, mode: settings.mode, source: location.href });
  }

  async function getSettingsCached() {
    const res = await chrome.runtime.sendMessage({ type: "GET_SETTINGS" }).catch(() => null);
    return res?.settings || { mode: "auto", autoFill: true, autoSubmit: false, maxPerMinute: 12, debug: false };
  }

  async function solveElement(img, { manual = false } = {}) {
    const settings = await getSettingsCached();
    if (!manual && !settings.autoSolve) return { ok: false, error: "Tự động giải đang tắt" };
    if (!manual && rateLimited(settings)) return { ok: false, error: "Đã đạt giới hạn giải mỗi phút" };

    const input = findInput(img);
    let image;
    try {
      image = await snapshot(img);
    } catch (e) {
      return { ok: false, error: e.message };
    }

    if (!manual && solvedBySrc.has(image)) {
      if (settings.autoFill && input && !input.value.trim()) {
        const cached = solvedBySrc.get(image);
        setNativeValue(input, cached);
        return { ok: true, text: cached, engine: "cache", ms: 0, filled: true };
      }
      return { ok: false, skipped: true, error: "Ảnh này đã giải rồi" };
    }
    if (!manual && inFlight.has(image)) {
      return { ok: false, skipped: true, error: "Ảnh này đang giải" };
    }
    if (!manual) recentTimes.push(Date.now());
    inFlight.add(image);

    let res;
    try {
      res = await askBackground(image, settings);
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      inFlight.delete(image);
    }
    if (!res?.ok) {
      log("giải thất bại:", res?.error, res?.attempts);
      return { ok: false, error: res?.error || "Không giải được", attempts: res?.attempts };
    }

    if (solvedBySrc.size >= MAX_SOLVED_CACHE) {
      solvedBySrc.delete(solvedBySrc.keys().next().value);
    }
    solvedBySrc.set(image, res.text);
    if (settings.autoFill && input) {
      if (manual) input.focus();
      setNativeValue(input, res.text);
      if (settings.autoSubmit) setTimeout(() => clickSubmit(input), 120);
    }
    log("kết quả:", res.text, `(${res.engine}, ${res.ms}ms)`);
    return { ok: true, text: res.text, engine: res.engine, ms: res.ms, filled: !!(settings.autoFill && input) };
  }

  async function solveAll({ manual = false } = {}) {
    const imgs = collectImages();
    if (!imgs.length) return { ok: false, error: "Không tìm thấy captcha trên trang" };
    let lastError = null;
    for (const img of imgs) {
      const r = await solveElement(img, { manual });
      if (r.ok) return r;
      if (r.error) lastError = r.error;
    }
    return { ok: false, error: lastError || "Không giải được captcha" };
  }

  /* ------------------------------ vòng quét tự động ----------------------------- */

  function scheduleScan(delay = 500) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      solveAll({ manual: false }).catch(() => {});
    }, delay);
  }

  async function startAuto() {
    const settings = await getSettingsCached();
    if (!settings.autoSolve) return;
    if (!observer) {
      observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === "attributes") {
            scheduleScan(350);
            return;
          }
          if (m.addedNodes && [...m.addedNodes].some((n) => n.nodeType === 1)) {
            scheduleScan(600);
            return;
          }
        }
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src", "aria-hidden", "aria-selected", "hidden"],
      });
    }
    // Quét lần đầu sau khi trang ổn định.
    setTimeout(() => scheduleScan(300), 800);
  }

  /* --------------------------------- API nội bộ -------------------------------- */

  globalThis.__autoKomplete = {
    solveNow: () => solveAll({ manual: true }),
    scan: () => scheduleScan(0),
    findImages: () => collectImages().length,
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== "SOLVE_HERE") return;
    solveAll({ manual: true }).then(sendResponse, (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  });

  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes.autoKompleteSettings) {
      getSettingsCached().then((s) => {
        if (s.autoSolve) {
          startAuto();
        } else {
          clearTimeout(timer);
          observer?.disconnect();
          observer = null;
        }
      });
    }
  });

  startAuto().catch(() => {});
})();
