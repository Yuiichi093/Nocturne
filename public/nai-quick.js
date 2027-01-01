// 生图弹层里的 NAI 参数快捷入口：读写当前默认生图模型的 NAI 设置。
(function () {
  'use strict';

  if (window.__nocturneNaiQuick) return;
  window.__nocturneNaiQuick = true;

  const SAMPLERS = [
    ['k_euler', 'k_euler（默认）'],
    ['k_euler_ancestral', 'k_euler_ancestral'],
    ['k_dpmpp_2s_ancestral', 'k_dpmpp_2s_ancestral'],
    ['k_dpmpp_2m', 'k_dpmpp_2m'],
    ['k_dpmpp_2m_sde', 'k_dpmpp_2m_sde'],
    ['k_dpmpp_3m_sde', 'k_dpmpp_3m_sde'],
    ['k_dpmpp_sde', 'k_dpmpp_sde'],
    ['k_lms', 'k_lms'],
    ['k_heun', 'k_heun'],
    ['k_dpm_2', 'k_dpm_2'],
    ['k_dpm_2_ancestral', 'k_dpm_2_ancestral'],
    ['k_dpm_fast', 'k_dpm_fast'],
    ['k_dpm_adaptive', 'k_dpm_adaptive'],
    ['ddim', 'ddim'],
    ['ddim_v3', 'ddim_v3']
  ];

  const STYLE = `
    .naiq-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      width: 100%;
      margin: 12px 0 2px;
      padding: 12px 14px;
      border: 1px solid var(--line, rgba(0, 0, 0, 0.1));
      border-radius: 14px;
      background: var(--fill, rgba(0, 0, 0, 0.045));
      color: var(--ink, #111);
      font: inherit;
      text-align: left;
      cursor: pointer;
      -webkit-tap-highlight-color: transparent;
    }
    .naiq-row[hidden] { display: none; }
    .naiq-row:active { opacity: 0.72; }
    .naiq-info { display: grid; gap: 2px; min-width: 0; }
    .naiq-title { font-size: calc(13px * var(--font-scale, 1)); font-weight: 600; }
    .naiq-summary {
      color: var(--muted, #888);
      font-size: calc(11px * var(--font-scale, 1));
      line-height: 1.35;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .naiq-open { flex: 0 0 auto; font-size: calc(12px * var(--font-scale, 1)); font-weight: 600; opacity: 0.78; }

    .naiq-mask {
      position: fixed;
      inset: 0;
      z-index: 2000;
      display: flex;
      align-items: flex-end;
      justify-content: center;
      background: rgba(0, 0, 0, 0.36);
      -webkit-backdrop-filter: blur(6px);
      backdrop-filter: blur(6px);
    }
    .naiq-mask[hidden] { display: none; }
    .naiq-card {
      box-sizing: border-box;
      width: 100%;
      max-width: 620px;
      max-height: 88vh;
      max-height: 88dvh;
      overflow-y: auto;
      padding: 10px 18px calc(18px + var(--safe, env(safe-area-inset-bottom, 0px)));
      border-radius: 24px 24px 0 0;
      background: var(--card, #fff);
      color: var(--ink, #111);
      box-shadow: 0 -18px 50px rgba(0, 0, 0, 0.18);
      font-family: var(--font, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif);
    }
    .naiq-card * { box-sizing: border-box; }
    .naiq-handle {
      width: 38px;
      height: 5px;
      margin: 0 auto 14px;
      border-radius: 999px;
      background: var(--line-strong, rgba(0, 0, 0, 0.18));
    }
    .naiq-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
    .naiq-modal-title { font-size: calc(16px * var(--font-scale, 1)); font-weight: 600; line-height: 1.3; }
    .naiq-model {
      flex: 0 1 auto;
      overflow: hidden;
      color: var(--muted, #888);
      font-size: calc(11px * var(--font-scale, 1));
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .naiq-hint {
      margin: 4px 0 14px;
      color: var(--muted, #888);
      font-size: calc(12px * var(--font-scale, 1));
      line-height: 1.5;
    }
    .naiq-field { margin-top: 12px; }
    .naiq-field label {
      display: block;
      margin-bottom: 6px;
      color: var(--muted, #777);
      font-size: calc(12px * var(--font-scale, 1));
    }
    .naiq-field textarea,
    .naiq-field input,
    .naiq-field select {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid var(--line, rgba(0, 0, 0, 0.1));
      border-radius: 12px;
      background: var(--field-bg, var(--bg, #f4f4f4));
      color: var(--ink, #111);
      font: inherit;
      font-size: calc(13px * var(--font-scale, 1));
      line-height: 1.45;
      outline: none;
    }
    .naiq-field textarea { resize: vertical; min-height: 64px; }
    .naiq-field textarea:focus,
    .naiq-field input:focus,
    .naiq-field select:focus { border-color: var(--ink, #111); }
    .naiq-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .naiq-error {
      margin-top: 12px;
      padding: 9px 12px;
      border-radius: 10px;
      background: rgba(255, 59, 48, 0.12);
      color: var(--danger, #ff3b30);
      font-size: calc(12px * var(--font-scale, 1));
      line-height: 1.45;
    }
    .naiq-error[hidden] { display: none; }
    .naiq-actions { display: flex; gap: 10px; margin-top: 18px; }
    .naiq-btn {
      flex: 1;
      min-height: 44px;
      padding: 0 16px;
      border: 1px solid transparent;
      border-radius: 14px;
      background: var(--accent, var(--ink, #111));
      color: var(--accent-ink, var(--bg, #fff));
      font: inherit;
      font-size: calc(13px * var(--font-scale, 1));
      font-weight: 600;
      cursor: pointer;
    }
    .naiq-btn.ghost {
      border-color: var(--line, rgba(0, 0, 0, 0.1));
      background: transparent;
      color: var(--ink, #111);
    }
    .naiq-btn:disabled { opacity: 0.55; }
  `;

  let model = null;
  let ui = null;

  function injectStyle() {
    if (document.getElementById('naiqStyle')) return;
    const style = document.createElement('style');
    style.id = 'naiqStyle';
    style.textContent = STYLE;
    document.head.appendChild(style);
  }

  function isNai(row) {
    return /^nai-diffusion-/i.test(String(row && row.model || ''));
  }

  function numberOr(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function describe(row) {
    const bits = [];

    if (String(row.nai_artist || '').trim()) bits.push('画师串');
    if (String(row.style_prompt || '').trim()) bits.push('画风');
    if (String(row.nai_negative || '').trim()) bits.push('负面词');

    const steps = numberOr(row.nai_steps, 28);
    if (steps !== 28) bits.push(steps + ' 步');

    const scale = numberOr(row.nai_scale, 5);
    if (scale !== 5) bits.push('CFG ' + scale);

    const sampler = String(row.nai_sampler || 'k_euler');
    if (sampler !== 'k_euler') bits.push(sampler);

    const seed = String(row.nai_seed || '').trim();
    if (seed) bits.push('种子 ' + seed);

    return bits.length ? '已改：' + bits.join(' · ') : '用模型默认';
  }

  function updateRow() {
    const row = document.getElementById('naiqRow');
    if (!row) return;

    const summary = document.getElementById('naiqSummary');

    if (!model) {
      row.hidden = true;
      return;
    }

    row.hidden = false;
    if (summary) summary.textContent = describe(model);
  }

  async function refresh() {
    try {
      const response = await fetch('/api/image-model', { cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      model = data && data.id && isNai(data) ? data : null;
    } catch (error) {
      model = null;
    }

    updateRow();
    return model;
  }

  function buildModal() {
    if (ui) return ui;

    const mask = document.createElement('div');
    mask.className = 'naiq-mask';
    mask.hidden = true;
    mask.innerHTML = `
      <div class="naiq-card" role="dialog" aria-modal="true" aria-labelledby="naiqTitle">
        <div class="naiq-handle" aria-hidden="true"></div>
        <div class="naiq-head">
          <div class="naiq-modal-title" id="naiqTitle">NAI 生图参数</div>
          <div class="naiq-model" id="naiqModel"></div>
        </div>
        <div class="naiq-hint">保存后，这个模型之后生图都用这组参数；画师串会原样拼在描述最前面。</div>
        <div class="naiq-field">
          <label for="naiqArtist">画师串</label>
          <textarea id="naiqArtist" rows="2" placeholder="artist:xxx, artist:yyy"></textarea>
        </div>
        <div class="naiq-field">
          <label for="naiqStyle">画风串（每次拼在最前面，可留空）</label>
          <textarea id="naiqStyle" rows="2" placeholder="例如：soft watercolor, pastel colors, delicate lineart"></textarea>
        </div>
        <div class="naiq-field">
          <label for="naiqNegative">负面词</label>
          <textarea id="naiqNegative" rows="2" placeholder="留空用默认：lowres, bad anatomy, bad hands, text, watermark"></textarea>
        </div>
        <div class="naiq-grid">
          <div class="naiq-field">
            <label for="naiqSteps">步数</label>
            <input id="naiqSteps" type="number" min="1" max="50" step="1" inputmode="numeric">
          </div>
          <div class="naiq-field">
            <label for="naiqScale">引导系数（CFG）</label>
            <input id="naiqScale" type="number" min="0" max="20" step="0.1" inputmode="decimal">
          </div>
        </div>
        <div class="naiq-field">
          <label for="naiqSampler">采样器</label>
          <select id="naiqSampler"></select>
        </div>
        <div class="naiq-field">
          <label for="naiqSeed">种子（留空每次随机）</label>
          <input id="naiqSeed" type="text" inputmode="numeric" autocomplete="off" placeholder="例如 123456789">
        </div>
        <div class="naiq-error" id="naiqError" role="alert" hidden></div>
        <div class="naiq-actions">
          <button class="naiq-btn ghost" id="naiqCancel" type="button">取消</button>
          <button class="naiq-btn" id="naiqSave" type="button">保存</button>
        </div>
      </div>
    `;

    document.body.appendChild(mask);

    const byId = (id) => mask.querySelector('#' + id);

    ui = {
      mask,
      modelName: byId('naiqModel'),
      artist: byId('naiqArtist'),
      style: byId('naiqStyle'),
      negative: byId('naiqNegative'),
      steps: byId('naiqSteps'),
      scale: byId('naiqScale'),
      sampler: byId('naiqSampler'),
      seed: byId('naiqSeed'),
      error: byId('naiqError'),
      cancel: byId('naiqCancel'),
      save: byId('naiqSave')
    };

    ui.sampler.innerHTML = SAMPLERS.map(([value, label]) => (
      '<option value="' + value + '">' + label + '</option>'
    )).join('');

    ui.cancel.addEventListener('click', close);
    ui.save.addEventListener('click', save);
    ui.mask.addEventListener('click', (event) => {
      if (event.target === ui.mask) close();
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && ui && !ui.mask.hidden) close();
    });

    return ui;
  }

  function fillForm(row) {
    ui.modelName.textContent = row.name || row.model || '';
    ui.artist.value = row.nai_artist || '';
    ui.style.value = row.style_prompt || '';
    ui.negative.value = row.nai_negative || '';

    const steps = numberOr(row.nai_steps, 28);
    const scale = numberOr(row.nai_scale, 5);
    const sampler = String(row.nai_sampler || 'k_euler');

    ui.steps.value = steps > 0 ? steps : 28;
    ui.scale.value = scale >= 0 ? scale : 5;
    ui.sampler.value = SAMPLERS.some(([value]) => value === sampler) ? sampler : 'k_euler';
    ui.seed.value = row.nai_seed || '';
  }

  function showError(message) {
    if (!ui) return;
    ui.error.textContent = message;
    ui.error.hidden = false;
  }

  function close() {
    if (!ui) return;
    ui.mask.hidden = true;
    ui.save.disabled = false;
    ui.save.textContent = '保存';
  }

  async function open() {
    await refresh();

    if (!model) return;

    buildModal();
    fillForm(model);
    ui.error.hidden = true;
    ui.error.textContent = '';
    ui.mask.hidden = false;
  }

  async function save() {
    if (!model || !ui) return;

    const steps = Number(ui.steps.value);
    const scale = Number(ui.scale.value);
    const seed = ui.seed.value.trim();

    if (!Number.isFinite(steps) || steps < 1 || steps > 50) {
      showError('步数要在 1 到 50 之间');
      return;
    }

    if (!Number.isFinite(scale) || scale < 0 || scale > 20) {
      showError('引导系数要在 0 到 20 之间');
      return;
    }

    if (seed && (!/^\d{1,10}$/.test(seed) || Number(seed) > 4294967295)) {
      showError('种子要填 0 到 4294967295 之间的整数，留空随机');
      return;
    }

    const payload = {
      nai_artist: ui.artist.value,
      style_prompt: ui.style.value,
      nai_negative: ui.negative.value,
      nai_steps: steps,
      nai_scale: scale,
      nai_sampler: ui.sampler.value,
      nai_seed: seed
    };

    ui.save.disabled = true;
    ui.save.textContent = '保存中…';
    ui.error.hidden = true;

    try {
      const response = await fetch('/api/models/' + model.id, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(data.error || ('保存失败（' + response.status + '）'));
      }

      model = Object.assign({}, model, payload);
      updateRow();
      close();
    } catch (error) {
      showError('保存失败：' + (error.message || '未知错误'));
    } finally {
      ui.save.disabled = false;
      ui.save.textContent = '保存';
    }
  }

  function init() {
    injectStyle();

    const row = document.getElementById('naiqRow');
    if (!row) return;

    row.addEventListener('click', open);
    refresh();
  }

  window.NaiQuick = { open, refresh };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
