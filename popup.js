/**
 * Popup: cầu nối UI ↔ background. Không tự gọi Gemini/ONNX ở đây.
 */

import {
  getSettings,
  setSettings,
  getApiKey,
  getApiKeyMeta,
  setApiKey,
  getStats,
  readLog,
  LOG_KEY,
  GEMINI_MODELS,
} from "./shared/config.js";

const CUSTOM_MODEL = "__custom__";
const DEFAULT_KEY_HINT = "Lấy key tại aistudio.google.com/apikey. Lưu cục bộ, mã hoá SHA-256.";

const $ = (id) => document.getElementById(id);

const el = {
  enginePill: $("enginePill"),
  welcome: $("welcome"),
  solveBtn: $("solveBtn"),
  solveHint: $("solveHint"),
  result: $("result"),
  resultText: $("resultText"),
  resultMeta: $("resultMeta"),
  autoSolve: $("autoSolve"),
  autoFill: $("autoFill"),
  apiKey: $("apiKey"),
  apiKeyHint: $("apiKeyHint"),
  toggleKey: $("toggleKey"),
  model: $("model"),
  modelCustom: $("modelCustom"),
  fetchModels: $("fetchModels"),
  mode: $("mode"),
  tta: $("tta"),
  alnumOnly: $("alnumOnly"),
  autoSubmit: $("autoSubmit"),
  debug: $("debug"),
  testCloud: $("testCloud"),
  warmLocal: $("warmLocal"),
  testHint: $("testHint"),
  statCloud: $("statCloud"),
  statLocal: $("statLocal"),
  statFail: $("statFail"),
  statMs: $("statMs"),
  logList: $("logList"),
  clearLog: $("clearLog"),
  version: $("version"),
};

let settings = null;
let currentApiKey = "";
let apiKeyMeta = { hasKey: false, sha256: "" };
let fetchSeq = 0;

/* ------------------------------- tiện ích UI ------------------------------- */

function setPill(text, kind = "muted") {
  el.enginePill.textContent = text;
  el.enginePill.className = `pill pill--${kind}`;
}

function showResult(ok, text, meta) {
  el.result.hidden = false;
  el.result.classList.toggle("is-error", !ok);
  el.resultText.textContent = ok ? text : "✕";
  el.resultMeta.textContent = meta;
}

function busy(btn, on, label) {
  btn.disabled = on;
  if (label) btn.querySelector(".btn-label").textContent = on ? label : "Giải captcha ở tab này";
}

function fmtTime(t) {
  const d = new Date(t);
  return d.toLocaleTimeString("vi-VN", { hour12: false });
}

/* --------------------------------- tabs ---------------------------------- */

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("is-active", t === tab));
    document.querySelectorAll(".pane").forEach((p) => p.classList.toggle("is-active", p.id === `pane-${tab.dataset.tab}`));
    if (tab.dataset.tab === "log") renderLog();
  });
});

/* ------------------------------- settings -------------------------------- */

function updateApiKeyHint() {
  el.apiKeyHint.textContent = apiKeyMeta.hasKey
    ? `Đã mã hoá cục bộ (SHA-256: ${apiKeyMeta.sha256.slice(0, 12)}…).`
    : DEFAULT_KEY_HINT;
}

function renderModels(models, selectedModel) {
  const list = models?.length ? models : GEMINI_MODELS;
  el.model.replaceChildren();
  for (const m of list) {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = m;
    el.model.append(opt);
  }
  const customOpt = document.createElement("option");
  customOpt.value = CUSTOM_MODEL;
  customOpt.textContent = "Nhập thủ công…";
  el.model.append(customOpt);

  if (selectedModel && list.includes(selectedModel)) {
    el.model.value = selectedModel;
    el.modelCustom.hidden = true;
  } else {
    el.model.value = CUSTOM_MODEL;
    el.modelCustom.value = selectedModel || "";
    el.modelCustom.hidden = false;
  }
}

async function saveApiKeyFromInput() {
  const key = el.apiKey.value.trim();
  if (key === currentApiKey) return { key, changed: false };
  apiKeyMeta = await setApiKey(key);
  currentApiKey = key;
  updateApiKeyHint();
  updateEnginePill();
  return { key, changed: true };
}

async function fetchModels({ silent = false } = {}) {
  await saveApiKeyFromInput();
  if (!currentApiKey) {
    if (!silent) el.testHint.textContent = "✕ Nhập Gemini API key trước khi tải model.";
    return;
  }
  const seq = ++fetchSeq;
  el.fetchModels.disabled = true;
  if (!silent) el.testHint.textContent = "Đang tải danh sách model theo API key…";
  try {
    const res = await chrome.runtime.sendMessage({ type: "FETCH_MODELS" });
    if (seq !== fetchSeq) return;
    if (!res?.ok) {
      if (!silent) el.testHint.textContent = `✕ ${res?.error || "Không tải được danh sách model"}`;
      return;
    }
    const list = res.models || [];
    settings.fetchedModels = list;
    if (!settings.geminiModel && list.length) {
      settings = await setSettings({ geminiModel: list[0] });
    }
    renderModels(list, settings.geminiModel);
    if (!silent) el.testHint.textContent = `✓ Đã tải ${list.length} model từ API key.`;
  } catch (e) {
    if (seq === fetchSeq && !silent) el.testHint.textContent = `✕ ${e.message}`;
  } finally {
    if (seq === fetchSeq) el.fetchModels.disabled = false;
  }
}

async function load() {
  const [loadedSettings, key, meta] = await Promise.all([getSettings(), getApiKey(), getApiKeyMeta()]);
  settings = loadedSettings;
  currentApiKey = key;
  apiKeyMeta = meta;

  el.apiKey.value = currentApiKey;
  renderModels(settings.fetchedModels, settings.geminiModel);
  el.mode.value = settings.mode;
  el.tta.checked = !!settings.tta;
  el.alnumOnly.checked = !!settings.alnumOnly;
  el.autoSolve.checked = !!settings.autoSolve;
  el.autoFill.checked = !!settings.autoFill;
  el.autoSubmit.checked = !!settings.autoSubmit;
  el.debug.checked = !!settings.debug;

  el.version.textContent = `v${chrome.runtime.getManifest().version}`;
  el.welcome.hidden = new URLSearchParams(location.search).get("welcome") !== "1";

  updateApiKeyHint();
  updateEnginePill();
  await renderStats();

  if (apiKeyMeta.hasKey && !(settings.fetchedModels?.length)) {
    fetchModels({ silent: true });
  }
}

function updateEnginePill() {
  if (settings.mode === "local") return setPill("PP-OCRv5 (offline)", "ok");
  if (!apiKeyMeta.hasKey) return setPill("offline (chưa có key)", "muted");
  if (settings.mode === "cloud") return setPill("chỉ Gemini", "ok");
  setPill("Gemini → PP-OCRv5", "ok");
}

async function save(patch) {
  settings = await setSettings(patch);
  updateEnginePill();
}

/* -------------------------------- events --------------------------------- */

const bindCheck = (node, key) => node.addEventListener("change", () => save({ [key]: node.checked }));
bindCheck(el.tta, "tta");
bindCheck(el.alnumOnly, "alnumOnly");
bindCheck(el.autoSolve, "autoSolve");
bindCheck(el.autoFill, "autoFill");
bindCheck(el.autoSubmit, "autoSubmit");
bindCheck(el.debug, "debug");

el.apiKey.addEventListener("change", async () => {
  const { key } = await saveApiKeyFromInput();
  if (key) {
    await fetchModels({ silent: false });
  } else {
    await save({ fetchedModels: [] });
    renderModels([], settings.geminiModel);
  }
});

el.fetchModels.addEventListener("click", () => fetchModels({ silent: false }));

el.model.addEventListener("change", () => {
  if (el.model.value === CUSTOM_MODEL) {
    el.modelCustom.hidden = false;
    el.modelCustom.value = settings.geminiModel || "";
    el.modelCustom.focus();
    el.modelCustom.select();
    return;
  }
  el.modelCustom.hidden = true;
  save({ geminiModel: el.model.value });
});

el.modelCustom.addEventListener("change", async () => {
  const code = el.modelCustom.value.trim().replace(/^models\//, "");
  if (!code) return;
  el.modelCustom.value = code;
  await save({ geminiModel: code });
  renderModels(settings.fetchedModels, code);
});

el.mode.addEventListener("change", () => save({ mode: el.mode.value }));

el.toggleKey.addEventListener("click", () => {
  el.apiKey.type = el.apiKey.type === "password" ? "text" : "password";
});

el.solveBtn.addEventListener("click", async () => {
  busy(el.solveBtn, true, "Đang giải…");
  el.result.hidden = true;
  el.solveHint.textContent = "Đang tìm captcha và giải…";
  try {
    const res = await chrome.runtime.sendMessage({ type: "SOLVE_TAB" });
    if (res?.ok) {
      const fillNote = res.filled ? "đã điền vào ô captcha" : "chưa điền (tắt tự điền hoặc không thấy ô)";
      showResult(true, res.text, `${res.engine === "gemini" ? "Gemini cloud" : "PP-OCRv5 (máy)"} • ${fillNote}`);
      el.solveHint.textContent = "Xong. Nếu sai, bấm lại để giải ảnh mới.";
    } else {
      showResult(false, "", res?.error || "Không giải được");
      el.solveHint.textContent = "Gợi ý: tải lại captcha (F5 hoặc bấm vào ảnh) rồi thử lại.";
    }
  } catch (e) {
    showResult(false, "", e.message);
  } finally {
    busy(el.solveBtn, false);
    await renderStats();
  }
});

el.testCloud.addEventListener("click", async () => {
  el.testCloud.disabled = true;
  el.testHint.textContent = "Đang gọi Gemini…";
  try {
    await saveApiKeyFromInput();
    if (!el.modelCustom.hidden) {
      const code = el.modelCustom.value.trim().replace(/^models\//, "");
      if (code && code !== settings.geminiModel) {
        await save({ geminiModel: code });
      }
    }
    const res = await chrome.runtime.sendMessage({ type: "TEST_CLOUD" });
    if (res?.ok) {
      el.testHint.textContent = "✓ Gemini hoạt động.";
      setPill("Gemini OK", "ok");
    } else {
      el.testHint.textContent = `✕ ${res?.error || "Lỗi không rõ"}`;
      setPill("Gemini lỗi", "err");
    }
  } catch (e) {
    el.testHint.textContent = `✕ ${e.message}`;
    setPill("Gemini lỗi", "err");
  } finally {
    el.testCloud.disabled = false;
  }
});

el.warmLocal.addEventListener("click", async () => {
  el.warmLocal.disabled = true;
  el.testHint.textContent = "Đang nạp model English PP-OCRv5 (~7.5 MB, lần đầu hơi lâu)…";
  try {
    const res = await chrome.runtime.sendMessage({ type: "WARM_LOCAL" });
    el.testHint.textContent = res?.ok ? "✓ PP-OCRv5 đã sẵn sàng (offline)." : `✕ ${res?.error || "Không nạp được model"}`;
  } catch (e) {
    el.testHint.textContent = `✕ ${e.message}`;
  } finally {
    el.warmLocal.disabled = false;
  }
});

el.clearLog.addEventListener("click", async () => {
  await chrome.storage.local.set({ [LOG_KEY]: [] });
  renderLog();
});

/* -------------------------------- hiển thị -------------------------------- */

async function renderStats() {
  const stats = await getStats();
  el.statCloud.textContent = stats.cloud || 0;
  el.statLocal.textContent = stats.local || 0;
  el.statFail.textContent = stats.fail || 0;
  el.statMs.textContent = stats.lastMs ? `${stats.lastMs} ms` : "—";
}

async function renderLog() {
  const log = await readLog();
  el.logList.replaceChildren();
  if (!log.length) {
    const li = document.createElement("li");
    li.innerHTML = '<span class="m">Chưa có gì. Bật "Ghi nhật ký" trong Cài đặt để xem chi tiết.</span>';
    el.logList.append(li);
    return;
  }
  for (const item of log) {
    const li = document.createElement("li");
    const kind = item.ok ? (item.backend === "cloud" ? "cloud" : "local") : "fail";
    const label = item.ok ? (item.backend === "cloud" ? "Gemini" : "PP-OCRv5") : "Lỗi";
    li.innerHTML = `<span class="t">${fmtTime(item.t)}</span><span class="b b--${kind}">${label}</span>`;
    const m = document.createElement("span");
    m.className = "m";
    m.textContent = item.ok ? `${item.text ?? ""} · ${item.ms ?? "?"}ms` : item.error || "";
    li.append(m);
    el.logList.append(li);
  }
}

load().catch((e) => {
  el.solveHint.textContent = `Lỗi khởi tạo popup: ${e.message}`;
});
