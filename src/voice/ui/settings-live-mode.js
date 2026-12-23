// Settings -> Live Mode: the voice conversation that fills the manager window (live-mode/). Its voice, the backend
// model that does the work, the language it starts in, standby, the wake sensitivity, the end of a forgotten standby
// and the time limit, with what OpenAI charges for it. Applied at once, like Commands, and in effect from the next
// conversation; main checks every value (windows.js validateLiveMode, live-mode/protocol.js normalizeSettings). The OpenAI key is the one of Models,
// and only that tab shows it. Loaded before settings.js, which switches tabs and sizes the window. Uses $, esc, icon,
// t and tn from common.js.
(() => {
  const pane = $("liveMode");
  const OTHER = "*"; // the "other id" option: no model id can be that
  const WAKE = [[0.3, "high"], [0.5, "normal"], [0.7, "low"]];
  const IDLE = [5, 10, 15, 20, 30, 45, 60], MINUTES = [15, 30, 60, 120, 240];
  const STANDBY_END = [2, 5, 10, 15, 30]; // and 0, never: standby is billed too, so a forgotten one is ended
  let data = null;   // main's answer: {settings, defaults, voices, backends, languages, idle, hasKey, shortcut}
  let other = false; // the typed id was asked for

  pane.innerHTML = `
    <section class="vs-sec">
      <h2>${icon("pulse")}<span>${esc(t("liveMode.title"))}</span></h2>
      <p class="vs-hint vl-about">${esc(t("liveMode.settings.about"))}</p>
      <div class="vs-grid">
        <span class="vs-label">${esc(t("settings.general.hotkey"))}</span>
        <div class="vs-field"><div class="vs-caps" id="liveShortcut"></div><div class="vs-hint">${esc(t("liveMode.settings.shortcutHint"))}</div></div>
      </div>
    </section>
    <section class="vs-sec">
      <h2>${icon("speaker")}<span>${esc(t("liveMode.settings.conversation"))}</span></h2>
      <div class="vs-grid">
        <label class="vs-label" for="liveVoice">${esc(t("liveMode.settings.voice"))}</label>
        <div class="vs-field"><select id="liveVoice" class="select vs-narrow"></select><div class="vs-hint">${esc(t("liveMode.settings.voiceHint"))}</div></div>
        <label class="vs-label" for="liveLanguage">${esc(t("liveMode.settings.language"))}</label>
        <div class="vs-field"><select id="liveLanguage" class="select vs-narrow"></select><div class="vs-hint" id="liveLanguageHint"></div></div>
        <label class="vs-label" for="liveBackend">${esc(t("liveMode.settings.backend"))}</label>
        <div class="vs-field">
          <select id="liveBackend" class="select vs-narrow"></select>
          <input id="liveBackendOther" class="input mono vl-other" type="text" maxlength="100" spellcheck="false" autocomplete="off" aria-label="${esc(t("voice.settings.models.otherId"))}" hidden>
          <div class="vs-hint">${esc(t("liveMode.settings.backendHint"))}</div>
        </div>
      </div>
    </section>
    <section class="vs-sec">
      <h2>${icon("clock")}<span>${esc(t("liveMode.settings.limits"))}</span></h2>
      <div class="vs-grid">
        <label class="vs-label" for="liveIdle">${esc(t("liveMode.settings.standby"))}</label>
        <div class="vs-field"><select id="liveIdle" class="select vs-narrow"></select><div class="vs-hint" id="liveIdleHint"></div></div>
        <label class="vs-label" for="liveWake">${esc(t("liveMode.settings.wake"))}</label>
        <div class="vs-field"><select id="liveWake" class="select vs-narrow"></select><div class="vs-hint">${esc(t("liveMode.settings.wakeHint"))}</div></div>
        <label class="vs-label" for="liveStandbyEnd">${esc(t("liveMode.settings.standbyEnd"))}</label>
        <div class="vs-field"><select id="liveStandbyEnd" class="select vs-narrow"></select><div class="vs-hint" id="liveStandbyEndHint"></div></div>
        <label class="vs-label" for="liveMinutes">${esc(t("liveMode.settings.maxMinutes"))}</label>
        <div class="vs-field"><select id="liveMinutes" class="select vs-narrow"></select><div class="vs-hint">${esc(t("liveMode.settings.maxMinutesHint"))}</div></div>
        <span class="vs-label">${esc(t("liveMode.settings.cost"))}</span>
        <div class="vs-hint vl-cost" id="liveCost"></div>
      </div>
      <div class="vs-err" data-err="liveMode" role="alert"></div>
    </section>`;

  const usd = n => I18N.formatNumber(n, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });
  const mark = (label, value, standard) => (value === standard ? `${label} · ${t("settings.general.default")}` : label);
  // The offered values and the saved one, which a hand-edited file may have put between them.
  const withSaved = (list, value) => (list.includes(value) ? list : [...list, value].sort((a, b) => a - b));
  function fill(id, options, value) {
    const el = $(id);
    el.innerHTML = options.map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join("");
    el.value = String(value);
  }

  function render() {
    const s = data.settings, d = data.defaults;
    $("liveShortcut").innerHTML = String(data.shortcut || "").split("+").map(k => `<kbd>${esc(k)}</kbd>`).join('<span class="plus">+</span>');

    // A voice of the user's own (a custom voice id) stays in the list.
    const voices = data.voices.includes(s.voice) ? data.voices : [...data.voices, s.voice];
    fill("liveVoice", voices.map(v => [v, mark(v, v, d.voice)]), s.voice);

    const language = data.languages.find(([code]) => code === s.languageCode);
    fill("liveLanguage", [["", t("liveMode.settings.language.follow")], ...data.languages, ...(s.languageCode && !language ? [[s.languageCode, s.languageCode]] : [])], s.languageCode);
    $("liveLanguageHint").textContent = s.languageCode
      ? t("liveMode.settings.language.fixedHint", { language: language?.[1] || s.languageCode })
      : t("liveMode.settings.language.followHint");

    const typed = other || !data.backends.includes(s.backendModel);
    fill("liveBackend", [...data.backends.map(m => [m, mark(m, m, d.backendModel)]), [OTHER, t("voice.settings.models.other")]], typed ? OTHER : s.backendModel);
    $("liveBackendOther").hidden = !typed;
    $("liveBackendOther").placeholder = d.backendModel;
    if (document.activeElement !== $("liveBackendOther")) $("liveBackendOther").value = s.backendModel;

    const seconds = withSaved(IDLE.filter(n => n >= data.idle.min && n <= data.idle.max), s.idleTimeoutS || IDLE[0]);
    fill("liveIdle", [[0, t("liveMode.settings.standby.off")], ...seconds.map(n => [n, mark(tn("liveMode.settings.standby.after", n), n, d.idleTimeoutS)])], s.idleTimeoutS);
    $("liveIdleHint").textContent = t(s.idleTimeoutS ? "liveMode.settings.standbyHint.on" : "liveMode.settings.standbyHint.off");

    const wake = WAKE.some(([v]) => v === s.vadThreshold) ? WAKE : [...WAKE, [s.vadThreshold, ""]].sort((a, b) => a[0] - b[0]);
    fill("liveWake", wake.map(([v, name]) => [v, name ? mark(t(`liveMode.settings.wake.${name}`), v, d.vadThreshold) : I18N.formatNumber(v)]), s.vadThreshold);
    $("liveWake").disabled = !s.idleTimeoutS; // without standby there is nothing to wake from

    const ends = withSaved(STANDBY_END, s.standbyEndMinutes || STANDBY_END[0]);
    fill("liveStandbyEnd", [[0, t("liveMode.settings.standbyEnd.never")], ...ends.map(n => [n, mark(tn("voice.settings.minutes", n), n, d.standbyEndMinutes)])], s.standbyEndMinutes);
    $("liveStandbyEndHint").textContent = t("liveMode.settings.standbyEndHint", { key: data.shortcut || "" });

    const minutes = withSaved(MINUTES, s.maxMinutes || MINUTES[0]);
    fill("liveMinutes", [...minutes.map(n => [n, mark(tn("voice.settings.minutes", n), n, d.maxMinutes)]), [0, t("liveMode.settings.maxMinutes.none")]], s.maxMinutes);

    $("liveCost").textContent = t("liveMode.settings.costLine", { active: usd(s.activeUsdPerMinute), standby: usd(s.standbyUsdPerMinute) });
    if (document.body.dataset.tab === "liveMode") window.voiceSettings.fit();
  }

  async function set(patch) {
    const slot = pane.querySelector('[data-err="liveMode"]');
    slot.textContent = "";
    slot.classList.remove("warn");
    try {
      const r = await window.voiceSettings.liveMode.set(patch);
      if (r?.ok) {
        data = { ...data, ...r };
        slot.textContent = r.warning || "";
        slot.classList.toggle("warn", Boolean(r.warning));
      } else slot.textContent = r?.error || t("voice.settings.err.value");
    } catch (e) { slot.textContent = e?.message || String(e); }
    render(); // what main keeps, also when it refused: the control goes back to it
  }

  $("liveVoice").addEventListener("change", e => set({ voice: e.target.value }));
  $("liveLanguage").addEventListener("change", e => set({ language: e.target.value }));
  $("liveIdle").addEventListener("change", e => set({ idleTimeoutS: Number(e.target.value) }));
  $("liveWake").addEventListener("change", e => set({ vadThreshold: Number(e.target.value) }));
  $("liveStandbyEnd").addEventListener("change", e => set({ standbyEndMinutes: Number(e.target.value) }));
  $("liveMinutes").addEventListener("change", e => set({ maxMinutes: Number(e.target.value) }));
  $("liveBackend").addEventListener("change", e => {
    other = e.target.value === OTHER;
    if (!other) return set({ backendModel: e.target.value });
    render();
    $("liveBackendOther").focus();
  });
  // A typed id is taken when the field is left or Enter is pressed in it; an empty one keeps what was saved.
  $("liveBackendOther").addEventListener("change", e => {
    const id = e.target.value.trim();
    if (id && id !== data.settings.backendModel) set({ backendModel: id });
    else render();
  });
  $("liveBackendOther").addEventListener("keydown", e => {
    if (e.key !== "Enter") return;
    e.preventDefault(); // not the form's Save
    e.target.blur();
  });
  $("liveClose").addEventListener("click", () => window.close());

  window.voiceSettings.liveMode.get().then(d => {
    if (!d) { $("tabLiveMode").hidden = true; return; }
    data = d;
    render();
  }).catch(() => { $("tabLiveMode").hidden = true; });
})();
