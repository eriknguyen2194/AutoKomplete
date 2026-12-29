/**
 * Popup: cầu nối UI ↔ background. Không tự gọi Gemini/ONNX ở đây.
 */

import { getSettings, setSettings, getStats, readLog, LOG_KEY, GEMINI_MODELS } from "./shared/config.js";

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
  toggleKey: $("toggleKey"),
  model: $("model"),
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

async function load() {
  settings = await getSettings();

  for (const m of GEMINI_MODELS) {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = m;
    el.model.append(opt);
  }
  if (!GEMINI_MODELS.includes(settings.geminiModel)) {
    const opt = document.createElement("option");
    opt.value = settings.geminiModel;
    opt.textContent = settings.geminiModel;
    el.model.append(opt);
  }

  el.apiKey.value = settings.geminiApiKey || "";
  el.model.value = settings.geminiModel;
  el.mode.value = settings.mode;
  el.tta.checked = !!settings.tta;
  el.alnumOnly.checked = !!settings.alnumOnly;
  el.autoSolve.checked = !!settings.autoSolve;
  el.autoFill.checked = !!settings.autoFill;
  el.autoSubmit.checked = !!settings.autoSubmit;
  el.debug.checked = !!settings.debug;

  el.version.textContent = `v${chrome.runtime.getManifest().version}`;
  el.welcome.hidden = !(new URLSearchParams(location.search).get("welcome") === "1" || !settings.geminiApiKey);

  updateEnginePill();
  await renderStats();
}

function updateEnginePill() {
  if (settings.mode === "local") return setPill("chỉ PP-OCRv5", "muted");
  if (!settings.geminiApiKey) return setPill("offline (chưa có key)", "muted");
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

el.apiKey.addEventListener("change", () => {
  const key = el.apiKey.value.trim();
  save({ geminiApiKey: key });
  el.welcome.hidden = !!key;
});

el.model.addEventListener("change", () => save({ geminiModel: el.model.value }));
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
    const key = el.apiKey.value.trim();
    if (key !== (settings.geminiApiKey || "")) {
      await save({ geminiApiKey: key });
      el.welcome.hidden = !!key;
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
