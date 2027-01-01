(function () {
  'use strict';

  const params = new URLSearchParams(location.search);
  const sessionId = params.get('session');
  const $ = (id) => document.getElementById(id);

  if (!sessionId) {
    location.href = '/theater.html';
    return;
  }

  let session = null;
  let script = null;
  let messages = [];
  let cast = [];
  let currentOptions = [];      // 最新一步当前这一版的选项（点选项推进剧情用）
  let stepVersions = {};        // narrationId -> 该步骤的全部选项版本（options/all 一次拿全）
  let stepIndex = {};           // narrationId -> 该步骤正在看第几版（0 起）
  let optionVersions = [];      // 最新一步的版本数组（兼容老逻辑：换一批 / 撤回）
  let optionVersionIndex = 0;
  let optionNarrationId = 0;    // 最新一段旁白（⟲ 换一批只作用于它）
  let latestStepKey = '';
  let latestNarrationId = 0;
  let lastOptionsRowId = 0;
  let cardElements = {};        // narrationId -> 卡片 DOM，翻页/重绘用
  let sending = false;
  let drawing = false;
  let expandedHiddenImages = {};  // 已隐藏的插画临时展开看一眼（不落库）

  // 剧情走向存在本地，换页面也不会丢
  const DIRECTION_KEY = 'theater-direction-' + sessionId;

  function getDirection() {
    try {
      return localStorage.getItem(DIRECTION_KEY) || '';
    } catch (e) {
      return '';
    }
  }

  function setDirection(value) {
    try {
      if (value) {
        localStorage.setItem(DIRECTION_KEY, value);
      } else {
        localStorage.removeItem(DIRECTION_KEY);
      }
    } catch (e) {}
  }

  function escapeHtml(text) {
    return String(text || '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;');
  }

  function parseJson(text, fallback) {
    try {
      return JSON.parse(text);
    } catch (e) {
      return fallback;
    }
  }

  function findCast(id) {
    return cast.find((item) => Number(item.id) === Number(id)) || null;
  }

  // 长会话里真正滚动的是 document（.story 自己没有 overflow），
  // 两处都拨到底，重进旧会话才不会停在最上面。
  function scrollToBottom() {
    const story = $('story');

    if (story) story.scrollTop = story.scrollHeight;

    const scroller = document.scrollingElement || document.documentElement;

    if (scroller) scroller.scrollTop = scroller.scrollHeight;

    // 有些老 WebView 只认 window.scrollTo，两处都拨一下才稳
    if (typeof window.scrollTo === 'function') {
      const body = document.body;
      window.scrollTo(0, scroller ? scroller.scrollHeight : (body ? body.scrollHeight : 0));
    }
  }

  // 生成完只想看到新剧情的第一行，而不是被顶到选项上面去。
  // 找到最后一段旁白，把它滚到视口顶部；找不到就退回贴底。
  function scrollToLatestNarration() {
    const story = $('story');

    if (!story) return;

    const blocks = story.querySelectorAll('.narration-block');
    const target = blocks[blocks.length - 1];

    if (!target || typeof target.scrollIntoView !== 'function') {
      scrollToBottom();
      return;
    }

    // block: 'start' 让这一段的第一行贴着顶部出现；行为交给 CSS 的 scroll-behavior
    try {
      target.scrollIntoView({ block: 'start', inline: 'nearest' });
    } catch (e) {
      const scroller = document.scrollingElement || document.documentElement;
      if (scroller) scroller.scrollTop += target.getBoundingClientRect().top - 8;
    }
  }

  // 往上跑远了就显示「回到最新」，滚回底部附近就藏起来
  function updateToLatest() {
    const button = $('toLatestBtn');
    if (!button) return;

    const scroller = document.scrollingElement || document.documentElement;
    if (!scroller) return;

    const left = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    button.hidden = left < 320;
  }

  window.addEventListener('scroll', updateToLatest, { passive: true });
  window.addEventListener('resize', updateToLatest);

  $('toLatestBtn').addEventListener('click', () => {
    scrollToBottom();
    updateToLatest();
  });

  // 加载失败时就地给提示 + 重试，别让页面永远停在「加载中...」
  function showStoryError(message, onRetry) {
    const story = $('story');
    if (story) {
      story.innerHTML = '';

      const box = document.createElement('div');
      box.className = 'narration-block';
      box.style.cssText = 'text-align:center;color:#8a8a8a;line-height:1.9;';
      box.textContent = '加载失败：' + (message || '连不上服务') + '。';

      if (typeof onRetry === 'function') {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = '重试';
        button.style.cssText =
          'display:block;margin:12px auto 0;padding:6px 18px;border:0;' +
          'border-radius:999px;background:#111;color:#fff;font:inherit;font-size:13px;';
        button.addEventListener('click', () => {
          button.disabled = true;
          button.textContent = '重试中…';
          Promise.resolve()
            .then(onRetry)
            .catch((error) => showStoryError(error && error.message, onRetry));
        });
        box.appendChild(button);
      }

      story.appendChild(box);
    }

    const title = $('scriptTitle');
    if (title && title.textContent === '加载中...') {
      title.textContent = '加载失败';
    }
  }

  async function loadAll() {
    let data;

    try {
      const response = await fetch('/api/theater/sessions/' + sessionId);

      if (!response.ok) {
        const body = await response.json().catch(() => ({}));

        if (response.status === 404) {
          // 会话真的不存在：回剧场列表是对的
          alert(body.error || '剧场会话不存在');
          location.href = '/theater.html';
          return false;
        }

        throw new Error(body.error || '剧场加载失败');
      }

      data = await response.json();
    } catch (error) {
      // 断网 / 服务被回收：留在当前页，给出可重试的提示
      showStoryError(error.message, loadAll);
      return false;
    }

    session = data.session;
    script = data.script;

    if (!session || !script) {
      showStoryError('这个剧本已经不在了', null);
      return false;
    }

    $('scriptTitle').textContent = script.title;
    $('scriptSubtitle').textContent = script.subtitle || '初始副本';
    document.title = 'Nocturne · ' + script.title;

    const castIds = Array.isArray(script.cast_ids)
      ? script.cast_ids.map(Number)
      : [];

    if (castIds.length) {
      try {
        const castResponse = await fetch('/api/characters');

        if (!castResponse.ok) {
          throw new Error('角色列表加载失败');
        }

        const allCharacters = await castResponse.json();

        cast = Array.isArray(allCharacters)
          ? allCharacters.filter((item) => castIds.includes(Number(item.id)))
          : [];
      } catch (error) {
        // 阵容只影响头像/名字显示，失败不该挡住剧情
        cast = [];
        console.warn('剧场阵容加载失败：' + error.message);
      }
    } else {
      cast = [];
    }

    await renderChapters();
    renderInfo();
    await loadMessages();

    // 初次进来时字体/图片还没把高度撑开，补两次滚动：一帧后 + 250ms；
    // 只在这里补，之后追加消息走 scrollToBottom() 就够了
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        scrollToBottom();
        updateToLatest();
      });
    }

    setTimeout(() => {
      scrollToBottom();
      updateToLatest();
    }, 250);

    return true;
  }

  // 一次拿全会话所有步骤的选项版本，存成 { narrationId: [versions] }。
  // 之后切步骤、翻版本都不再发请求；接口挂了就退回每条消息自带的 meta.options。
  async function loadStepVersions(preserveIndex) {
    let groups = [];

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/options/all'
      );

      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        groups = Array.isArray(data.groups) ? data.groups : [];
      }
    } catch (error) {
      groups = [];
    }

    const nextVersions = {};
    const nextIndex = {};

    groups.forEach((group) => {
      const narrationId = Number(group.narration_id) || 0;
      const list = Array.isArray(group.versions) ? group.versions : [];

      if (!narrationId || !list.length) return;

      const key = String(narrationId);
      nextVersions[key] = list;

      const old = preserveIndex ? Number(stepIndex[key]) : NaN;
      nextIndex[key] =
        Number.isInteger(old) && old >= 0 && old < list.length
          ? old
          : list.length - 1;
    });

    stepVersions = nextVersions;
    stepIndex = nextIndex;
  }

  async function loadMessages(keepVersionId) {
    let rows;

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/messages'
      );

      if (!response.ok) {
        throw new Error('剧情加载失败');
      }

      rows = await response.json();
    } catch (error) {
      messages = [];
      showStoryError(error.message, loadMessages);
      return false;
    }

    messages = Array.isArray(rows) ? rows : [];

    await loadStepVersions(false);

    // 编辑保存后回到改过的那一版（跨步骤找这一版属于哪段旁白）
    if (keepVersionId) {
      Object.keys(stepVersions).forEach((key) => {
        const index = stepVersions[key].findIndex(
          (version) => Number(version.id) === Number(keepVersionId)
        );

        if (index >= 0) stepIndex[key] = index;
      });
    }

    renderStory();
    return true;
  }

  // 每一步的当前版本；没有版本数据时用消息里自带的 meta.options 兜底
  function versionsOfStep(key, metaOptions, fallbackId) {
    const stored = stepVersions[String(key)];

    if (stored && stored.length) return stored;

    return [{
      id: Number(fallbackId) || 0,
      options: Array.isArray(metaOptions) ? metaOptions : [],
      version: 1,
      created_at: '',
      source: '',
      edited_at: ''
    }];
  }

  function stepIndexOf(key, total) {
    const k = String(key);
    let index = Number(stepIndex[k]);

    if (!Number.isInteger(index) || index < 0 || index >= total) {
      index = Math.max(total - 1, 0);
    }

    stepIndex[k] = index;
    return index;
  }

  // ---------- 插画消息：隐藏 / 显示 / 删除 ----------
  // 旁白下面的那行小字：这步花了多少 token + 命中了哪些世界书条目
  // 跟聊天页共用一个开关（localStorage: nocturne-show-meta === '1'）
  function narrationMetaOf(message) {
    try {
      if (localStorage.getItem('nocturne-show-meta') !== '1') return null;
    } catch (e) {
      return null;
    }

    let meta = null;

    try {
      meta = message && message.meta_json ? JSON.parse(message.meta_json) : null;
    } catch (e) {
      meta = null;
    }

    if (!meta || typeof meta !== 'object') return null;

    const usage = meta.usage && typeof meta.usage === 'object' ? meta.usage : null;
    const titles = Array.isArray(meta.worldbook_titles)
      ? meta.worldbook_titles.map((item) => String(item)).filter(Boolean)
      : [];

    const parts = [];

    if (usage) {
      const input = Number(usage.prompt_tokens ?? usage.input_tokens) || 0;
      const output = Number(usage.completion_tokens ?? usage.output_tokens) || 0;

      if (input || output) {
        const cached = Number(
          (usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) || 0
        );

        parts.push(
          '输入 ' + formatTokenCount(input) + (cached ? '（缓存 ' + formatTokenCount(cached) + '）' : '') +
          ' · 输出 ' + formatTokenCount(output)
        );
      }
    }

    if (titles.length) {
      parts.push('世界书命中：' + titles.join('、'));
    }

    if (!parts.length) return null;

    const line = document.createElement('div');
    line.className = 'narration-meta';
    line.textContent = parts.join('　·　');
    return line;
  }

  function formatTokenCount(value) {
    const n = Number(value) || 0;

    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(n);
  }

  function imageMetaOf(message) {
    try {
      const meta = message && message.meta_json ? JSON.parse(message.meta_json) : {};
      return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
    } catch (e) {
      return {};
    }
  }

  function imageActionButton(icon, label, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'image-action';
    button.innerHTML =
      '<svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true">' +
        '<use href="/icons.svg#' + icon + '"></use></svg>' +
      '<span>' + label + '</span>';
    button.addEventListener('click', (event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
      onClick();
    });
    return button;
  }

  function showImageActionError(block, message) {
    if (!block) return;
    const note = document.createElement('div');
    note.className = 'image-note image-note-inline';
    note.textContent = '没操作成功：' + (message || '再试一次');
    block.appendChild(note);
    setTimeout(() => {
      if (note.parentNode) note.parentNode.removeChild(note);
    }, 6000);
  }

  async function setImageHidden(message, hidden, block) {
    const id = Number(message.id);

    try {
      const response = await fetch(
        '/api/theater/messages/' + id + (hidden ? '/hide' : '/unhide'),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_id: Number(sessionId) })
        }
      );
      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.ok) {
        throw new Error((data && data.error) || '操作失败');
      }

      // 用后端回来的 meta_json，保持一致；没有就按本地算一份
      if (data.message && data.message.meta_json) {
        message.meta_json = data.message.meta_json;
      } else {
        const meta = imageMetaOf(message);
        if (hidden) meta.hidden = true; else delete meta.hidden;
        message.meta_json = JSON.stringify(meta);
      }

      delete expandedHiddenImages[id];
      repaintStory();
    } catch (error) {
      showImageActionError(block, error.message);
    }
  }

  async function deleteSceneImage(message, block) {
    if (!confirm('删除这张插画？删了就找不回来了')) return;

    const id = Number(message.id);

    try {
      const response = await fetch('/api/theater/messages/' + id, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: Number(sessionId) })
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.ok) {
        throw new Error((data && data.error) || '删除失败');
      }

      messages = messages.filter((item) => Number(item.id) !== id);
      delete expandedHiddenImages[id];
      repaintStory();
    } catch (error) {
      showImageActionError(block, error.message);
    }
  }

  function buildImageToolbar(message, block) {
    const hidden = imageMetaOf(message).hidden === true;
    const toolbar = document.createElement('div');
    toolbar.className = 'image-actions';

    toolbar.appendChild(imageActionButton('i-eye', hidden ? '显示' : '隐藏', () => {
      setImageHidden(message, !hidden, block);
    }));
    toolbar.appendChild(imageActionButton('i-trash', '删除', () => {
      deleteSceneImage(message, block);
    }));

    return toolbar;
  }

  // 一张插画：正常时图 + 描述 + 右上角两个小胶囊；
  // 隐藏后整块收成一行灰字，点一下展开看一眼，再点收起。
  function buildImageBlock(message) {
    const meta = imageMetaOf(message);
    const hidden = meta.hidden === true;
    const id = Number(message.id);
    const expanded = hidden && expandedHiddenImages[id] === true;

    if (!hidden && !message.image_url && !message.content) return null;

    const block = document.createElement('div');
    block.className = 'image-block';
    block.dataset.messageId = String(id);
    // 相册里的「回到那一幕」用它定位
    block.dataset.imageId = String(id);

    if (hidden) block.classList.add('image-block-hidden');

    if (hidden && !expanded) {
      const line = document.createElement('button');
      line.type = 'button';
      line.className = 'image-hidden-line';
      line.textContent = '这张插画已隐藏';
      line.addEventListener('click', () => {
        expandedHiddenImages[id] = true;
        repaintStory();
      });
      block.appendChild(line);
      return block;
    }

    if (hidden && expanded) {
      const line = document.createElement('button');
      line.type = 'button';
      line.className = 'image-hidden-line image-hidden-line-expanded';
      line.textContent = '这张插画已隐藏（点一下收起）';
      line.addEventListener('click', () => {
        delete expandedHiddenImages[id];
        repaintStory();
      });
      block.appendChild(line);
    }

    if (message.image_url) {
      const card = document.createElement('figure');
      card.className = 'scene-image';

      const image = document.createElement('img');
      image.src = String(message.image_url);
      image.alt = message.content || '插画';
      image.loading = 'lazy';
      image.dataset.sceneImage = String(message.image_url);

      // 加载失败时别留一块黑，直接说清楚，并给个重试的入口
      image.addEventListener('error', () => {
        card.classList.add('scene-image-broken');

        if (card.querySelector('.scene-image-error')) return;

        const hint = document.createElement('div');
        hint.className = 'scene-image-error';
        hint.textContent = '这张图打不开（可能是文件坏了或格式不对）。删掉重画一张就行';
        card.insertBefore(hint, image);
      });

      card.appendChild(image);

      if (message.content) {
        // 画面描述默认收起：图底下只留一个小按钮，点了才展开文字
        const caption = document.createElement('figcaption');
        caption.classList.add('scene-image-caption');

        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'scene-caption-toggle';
        toggle.textContent = '展开描述';
        toggle.setAttribute('aria-expanded', 'false');

        const text = document.createElement('span');
        text.className = 'scene-caption-text';
        text.textContent = message.content;
        text.hidden = true;

        toggle.addEventListener('click', () => {
          const open = text.hidden;
          text.hidden = !open;
          toggle.textContent = open ? '收起描述' : '展开描述';
          toggle.setAttribute('aria-expanded', String(open));
        });

        caption.appendChild(toggle);
        caption.appendChild(text);
        card.appendChild(caption);
      }

      card.appendChild(buildImageToolbar(message, block));
      block.appendChild(card);

      // 有参考图但没套上：如实说一句，别让她以为设定图生效了
      if (meta.with_reference === false && meta.reference_error) {
        const note = document.createElement('div');
        note.className = 'image-note image-note-inline';
        note.textContent = '这次没套上参考图：' + friendlyReferenceError(meta.reference_error);
        block.appendChild(note);
      } else if (Number(meta.reference_count) === 0) {
        // 压根没有参考图可用：把原因说具体，别只写「都没挂」
        const note = document.createElement('div');
        note.className = 'image-note image-note-inline';
        note.textContent = describeMissingReferences(meta.reference_missing);
        block.appendChild(note);
      } else if (Number(meta.reference_count) > 0) {
        const order = Array.isArray(meta.reference_order) && meta.reference_order.length
          ? '（' + meta.reference_order.join(' → ') + '）'
          : '';

        const note = document.createElement('div');
        note.className = 'image-note image-note-inline';
        const owners = [];

        (Array.isArray(meta.reference_owners) ? meta.reference_owners : []).forEach((name) => {
          const clean = String(name || '').trim();
          if (clean && !owners.includes(clean)) owners.push(clean);
        });

        const who = owners.length
          ? '，图属于 ' + owners.join('、')
          : (String(meta.character_name || '').trim()
            ? '，画的是 ' + String(meta.character_name).trim()
            : '');
        note.textContent = '参考图用了 ' + Number(meta.reference_count) + ' 张' + order + who;
        block.appendChild(note);
      }
    } else if (message.content) {
      const text = document.createElement('div');
      text.className = 'image-note';
      text.textContent = message.content;
      block.appendChild(text);

      const toolbar = buildImageToolbar(message, block);
      toolbar.classList.add('image-actions-plain');
      block.appendChild(toolbar);
    }

    return block;
  }

  // 每个 role='options' 的消息都渲染成完整卡片（历史步骤也带胶囊 / ✎ / 🗑 / 开分支）；
  // 同一段旁白的多版只画一张卡，显示 stepIndex 指定的那一版。
  // 模型有时把选项直接写进旁白末尾（「A. xxx B. xxx …」），
  // 下面又另存一行 options，页面上就出现两套。渲染时把尾巴切出去。
  function splitTrailingOptions(text) {
    const raw = String(text || '');
    const lines = raw.split('\n');

    const marker = /^\s*[A-DＡ-Ｄ][.．、:：)）]\s*\S/;
    let start = -1;

    for (let i = 0; i < lines.length; i += 1) {
      if (marker.test(lines[i])) {
        start = i;
        break;
      }
    }

    if (start < 0) return { head: raw, choices: [] };

    // 从「A.」开始必须连续是 A、B、C、D，中间夹太多别的不算
    const choices = [];
    let i = start;

    while (i < lines.length && choices.length < 4) {
      if (!marker.test(lines[i])) break;
      // 只削掉开头的「A.」，不能用 replace(marker) ——
      // 正则会顺带吃掉选项第一个字（「花雪一」变「雪一」）
      choices.push(lines[i].replace(/^\s*[A-DＡ-Ｄ][.．、:：)）]\s*/, '').trim());
      i += 1;
    }

    if (choices.length < 2) return { head: raw, choices: [] };

    return {
      head: lines.slice(0, start).join('\n').replace(/\s+$/, ''),
      choices
    };
  }

  function renderStory(options) {
    const story = $('story');
    story.innerHTML = '';
    currentOptions = [];
    cardElements = {};

    if (!messages.length) {
      const empty = document.createElement('div');
      empty.className = 'narration-block';
      empty.textContent = '故事还没有开始。';
      story.appendChild(empty);
      return;
    }

    // 先按位置把每条 options 行归到它前面的那段旁白。
    // 不能信 meta.narration_id：分支会话是复制来的，里面的 id 还是原会话的。
    const representativeOfStep = {};
    const narrationIdOfRow = {};
    let currentNarration = 0;
    let lastOptionRow = 0;

    messages.forEach((message) => {
      if (message.role === 'narration') {
        currentNarration = Number(message.id) || 0;
        return;
      }

      if (message.role !== 'options') return;

      const rowId = Number(message.id);
      narrationIdOfRow[rowId] = currentNarration;
      lastOptionRow = rowId;

      const key = currentNarration ? String(currentNarration) : String(rowId);
      representativeOfStep[key] = message;
    });

    latestNarrationId = narrationIdOfRow[lastOptionRow] || 0;
    latestStepKey = latestNarrationId
      ? String(latestNarrationId)
      : String(lastOptionRow);
    lastOptionsRowId = lastOptionRow;

    messages.forEach((message) => {
      if (message.role === 'narration') {
        const split = splitTrailingOptions(message.content || '');

        const block = document.createElement('div');
        block.className = 'narration-block';
        block.textContent = split.head;
        block.dataset.narrationRow = String(message.id);
        story.appendChild(block);

        // 正文里自带的 A/B/C/D 不再留在旁白里，跟卡片重复，看着像出了两套
        if (split.choices.length) {
          block.dataset.inlineOptions = '1';
        }

        const meta = narrationMetaOf(message);

        if (meta) story.appendChild(meta);

        return;
      }

      // 生图接口插入的插画消息：图片 + 画面描述 + 隐藏/删除
      if (message.role === 'narrator') {
        const block = buildImageBlock(message);

        if (block) story.appendChild(block);
        return;
      }

      if (message.role === 'user') {
        const block = document.createElement('div');
        block.className = 'user-block';
        const bubble = document.createElement('div');
        bubble.className = 'user-bubble';
        bubble.textContent = message.content || '';
        block.appendChild(bubble);
        block.dataset.userRow = String(message.id);
        story.appendChild(block);
        return;
      }

      if (message.role === 'character') {
        const character = findCast(message.character_id);
        const block = document.createElement('div');
        block.className = 'character-block';

        const avatar = document.createElement('div');
        avatar.className = 'character-avatar';

        if (character && character.avatar) {
          avatar.innerHTML =
            '<img src="' + escapeHtml(character.avatar) + '" alt="">';
        } else {
          avatar.textContent = String(
            (character && character.name) || '角'
          ).slice(0, 1);
        }

        const bubble = document.createElement('div');
        bubble.className = 'character-bubble';
        bubble.textContent = message.content || '';

        block.dataset.narrationRow = String(message.id);
        block.appendChild(avatar);
        block.appendChild(bubble);
        story.appendChild(block);
        return;
      }

      if (message.role === 'dice') {
        const block = document.createElement('div');
        block.className = 'dice-block';
        block.textContent = message.content || '';
        story.appendChild(block);
        return;
      }

      if (message.role === 'options') {
        const rowId = Number(message.id);
        const narrationId = narrationIdOfRow[rowId] || 0;
        const key = narrationId ? String(narrationId) : String(rowId);
        const representative = representativeOfStep[key];

        // 同一段旁白只在它最后一行 options 的位置画一张卡，旧版本行不再单独出卡
        if (!representative || Number(representative.id) !== rowId) return;

        buildOptionsCard(story, key, narrationId, message);
      }
    });

    // 初次渲染 / 追加剧情后贴底；就地重绘（编辑、删除）不走这里，省得把用户拽走
    if (!(options && options.noScroll)) scrollToBottom();
  }

  function makeStepButton(text, action, key, title, id) {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = title;
    button.dataset.stepAction = action;
    button.dataset.stepKey = String(key);
    if (action === 'prev' || action === 'next') {
      button.className = 'options-pager-arrow';
      button.setAttribute('aria-label', title);
      button.innerHTML =
        '<svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true">' +
          '<use href="/icons.svg#' + text + '"></use></svg>';
    } else {
      button.className = 'options-icon';
      button.textContent = text;
    }
    if (id) button.id = id;
    return button;
  }

  // 头部按钮：小符号 + 说明字（花雪一反馈光有符号认不出）
  function makeActionButton(iconName, text, action, key, title, id) {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = title;
    button.dataset.stepAction = action;
    button.dataset.stepKey = String(key);
    button.className = 'options-action';

    const iconSpan = document.createElement('span');
    iconSpan.className = 'options-action-icon';
    iconSpan.innerHTML =
      '<svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true">' +
        '<use href="/icons.svg#' + iconName + '"></use></svg>';

    const textSpan = document.createElement('span');
    textSpan.className = 'options-action-text';
    textSpan.textContent = text;

    button.appendChild(iconSpan);
    button.appendChild(textSpan);
    button._label = textSpan;

    if (id) button.id = id;
    return button;
  }

  function buildOptionsCard(story, key, narrationId, message) {
    const meta = parseJson(message.meta_json, {});
    const versions = versionsOfStep(key, meta.options, message.id);
    const isLatest = key === latestStepKey;

    const card = document.createElement('div');
    card.className = 'options-card' + (isLatest ? '' : ' is-history');
    card.dataset.stepCard = String(key);
    card.dataset.stepKey = String(key);
    card.dataset.narrationId = String(narrationId || 0);
    card.dataset.stepOptionsId = String(message.id);

    card._step = {
      key: String(key),
      narrationId: Number(narrationId) || 0,
      versions,
      isLatest,
      activeId: 0
    };
    card._refs = {};

    // 版本翻页条：‹ 3/5 ›（只有一版时整条隐藏）
    const pager = document.createElement('div');
    pager.className = 'options-pager';

    const prev = makeStepButton('i-chevron-right', 'prev', key, '上一版选项', isLatest ? 'optionsPrevBtn' : '');
    const label = document.createElement('span');
    label.className = 'options-pager-label';
    if (isLatest) label.id = 'optionsPagerLabel';
    const next = makeStepButton('i-chevron-right', 'next', key, '下一版选项', isLatest ? 'optionsNextBtn' : '');

    pager.appendChild(prev);
    pager.appendChild(label);
    pager.appendChild(next);
    if (isLatest) pager.id = 'optionsPager';
    card._refs.pager = pager;
    card._refs.prev = prev;
    card._refs.next = next;
    card._refs.label = label;
    card.appendChild(pager);

    // 头部：标题 + 操作按钮（撤回 / 换一批只有最新一步才有）
    const head = document.createElement('div');
    head.className = 'options-head';

    const heading = document.createElement('h2');
    heading.textContent = isLatest ? '下一步' : '当时的选项';

    const actions = document.createElement('div');
    actions.className = 'options-head-actions';

    if (isLatest) {
      const rollback = makeActionButton('i-undo', '撤回', 'rollback', key, '撤回上一步', 'rollbackBtn');
      const regenerate = makeActionButton('i-shuffle', '换一批', 'regenerate', key, '换一批选项', 'regenerateBtn');
      const rewrite = makeActionButton('i-refresh', '重写这段', 'rewrite', key, '把这段旁白和选项一起重写', 'rewriteSegmentBtn');
      actions.appendChild(rollback);
      actions.appendChild(regenerate);
      actions.appendChild(rewrite);
      card._refs.rollback = rollback;
      card._refs.regenerate = regenerate;
      card._refs.rewrite = rewrite;
    }

    const edit = makeActionButton('i-edit', '改选项', 'edit', key, '编辑这一版', isLatest ? 'editOptionsBtn' : '');
    const remove = makeActionButton('i-trash', '删选项', 'delete', key, '删除这一版', isLatest ? 'deleteOptionsBtn' : '');
    actions.appendChild(edit);
    actions.appendChild(remove);

    card._refs.edit = edit;
    card._refs.delete = remove;

    head.appendChild(heading);
    head.appendChild(actions);
    card.appendChild(head);

    const list = document.createElement('div');
    list.className = 'options-list';
    if (isLatest) list.id = 'optionsList';
    card._refs.list = list;
    card.appendChild(list);

    // 自定义行动 / 剧情走向只属于「下一步」，历史卡片不重复给
    if (isLatest) {
      const customButton = document.createElement('button');
      customButton.className = 'option-custom';
      customButton.id = 'customActionBtn';
      customButton.type = 'button';
      customButton.textContent = '自定义行动';
      card.appendChild(customButton);

      const directionButton = document.createElement('button');
      directionButton.className = 'option-custom ghost' + (getDirection() ? ' has-value' : '');
      directionButton.id = 'directionChipBtn';
      directionButton.type = 'button';
      directionButton.textContent = getDirection()
        ? '剧情走向：已设置（点击修改）'
        : '设置剧情走向';
      card.appendChild(directionButton);
    }

    // 旧步骤点选项时在这里出一行小字，不弹 alert
    const hint = document.createElement('div');
    hint.className = 'options-hint';
    hint.hidden = true;
    card._refs.hint = hint;
    card.appendChild(hint);

    const branch = makeStepButton(
      '从这一版开分支',
      'branch',
      key,
      '从正在看的这一版创建分支',
      isLatest ? 'branchFromVersionBtn' : ''
    );
    branch.className = 'option-branch';
    card._refs.branch = branch;
    card.appendChild(branch);

    story.appendChild(card);
    cardElements[String(key)] = card;

    syncStepCard(key);
  }

  // 把某一步当前版本铺到卡片上：翻页、编辑、删除后都只走这里，不发请求
  function syncStepCard(key) {
    const card = cardElements[String(key)];

    if (!card || !card._step || !card._refs) return;

    const step = card._step;
    const refs = card._refs;
    const total = step.versions.length;
    const index = stepIndexOf(key, total);
    const active = step.versions[index] || null;
    const options = active && Array.isArray(active.options) ? active.options : [];

    step.activeId = active ? Number(active.id) : 0;

    refs.list.innerHTML = '';

    options.forEach((option, optionIndex) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'option-item';
      button.dataset.optionIndex = String(optionIndex);
      button.dataset.stepKey = String(key);
      button.textContent = String(option);

      // 旧步骤不能直接选，只能从这一版开分支
      if (!step.isLatest) {
        button.classList.add('is-locked');
        button.title = '以前的进度，不能直接选';
      }

      refs.list.appendChild(button);
    });

    refs.hint.hidden = true;

    refs.pager.hidden = total <= 1;
    refs.label.textContent = (index + 1) + '/' + Math.max(total, 1);
    refs.prev.disabled = index <= 0;
    refs.next.disabled = index >= total - 1;

    refs.edit.disabled = false;
    refs.delete.disabled = total <= 1;
    refs.delete.title = total <= 1
      ? '这段只有一版选项，删了就没了'
      : '删除这一版';

    if (refs.rollback) refs.rollback.disabled = false;
    if (refs.regenerate) refs.regenerate.disabled = false;

    if (refs.rewrite) {
      refs.rewrite.disabled = false;
      refs.rewrite._label.textContent = '重写这段';
    }

    // 翻版本时旁白也换成这一版配的那段（重写过才有，旧数据没有就保持原样）
    const narrationRow = step.narrationId
      ? document.querySelector('[data-narration-row="' + step.narrationId + '"]')
      : null;

    if (narrationRow && active && active.narration) {
      const split = splitTrailingOptions(active.narration);

      narrationRow.textContent = split.head;
      narrationRow.dataset.inlineOptions = split.choices.length ? '1' : '';
    }

    // 最新一步继续复用老变量（换一批 / 撤回）
    if (step.isLatest) {
      latestStepKey = String(key);
      optionVersions = step.versions;
      optionVersionIndex = index;
      optionNarrationId = step.narrationId || latestNarrationId;
      currentOptions = options.slice();
    }
  }

  function showStepHint(key) {
    const card = cardElements[String(key)];

    if (!card || !card._refs) return;

    card._refs.hint.hidden = false;
    card._refs.hint.textContent = '这是以前的进度，要往前走请从这一版开分支';
  }

  function stepStepVersion(key, delta) {
    const card = cardElements[String(key)];

    if (!card || !card._step) return;

    const total = card._step.versions.length;
    const index = Number(stepIndex[String(key)]);
    const nextIndex = index + delta;

    if (!Number.isInteger(index) || nextIndex < 0 || nextIndex >= total) return;

    stepIndex[String(key)] = nextIndex;
    syncStepCard(key);
  }

  // 兼容老入口（只翻最新一步）
  function stepOptionVersion(delta) {
    if (!latestStepKey) return;
    stepStepVersion(latestStepKey, delta);
  }

  // 就地重绘（编辑 / 删除之后）：保留滚动位置，不整页 reload
  function repaintStory() {
    const story = $('story');
    const storyTop = story ? story.scrollTop : 0;
    const scroller = document.scrollingElement || document.documentElement;
    const pageTop = scroller ? scroller.scrollTop : 0;

    renderStory({ noScroll: true });

    if (story) story.scrollTop = storyTop;
    if (scroller) scroller.scrollTop = pageTop;
  }

  async function refreshStepVersions() {
    await loadStepVersions(true);
    repaintStory();
  }

  function showTyping() {
    hideTyping();

    const block = document.createElement('div');
    block.className = 'character-block';
    block.id = 'typingBlock';

    const avatar = document.createElement('div');
    avatar.className = 'character-avatar';
    avatar.textContent = '…';

    const bubble = document.createElement('div');
    bubble.className = 'typing';
    bubble.innerHTML = '<i></i><i></i><i></i>';

    block.appendChild(avatar);
    block.appendChild(bubble);
    $('story').appendChild(block);
    scrollToBottom();
  }

  function hideTyping() {
    const block = document.getElementById('typingBlock');
    if (block) block.remove();
  }

  function showDrawing() {
    hideDrawing();

    const block = document.createElement('div');
    block.className = 'image-block';
    block.id = 'drawingBlock';

    const card = document.createElement('div');
    card.className = 'scene-image scene-image-skeleton';
    card.textContent = '正在画…';

    block.appendChild(card);

    // 出图常常要几十秒，给她一个「先去玩」的口子，别让她干等
    const skip = document.createElement('button');
    skip.className = 'image-note image-note-inline draw-background';
    skip.type = 'button';
    skip.id = 'drawBackgroundBtn';
    skip.textContent = '先去玩，画好了自己贴上来 →';
    skip.addEventListener('click', () => {
      continuePlayingWhileDrawing();
    });

    block.appendChild(skip);
    $('story').appendChild(block);
    scrollToBottom();
  }

  // 点了「先去玩」：把弹窗收掉，画还在后台跑，出图会自己贴到剧情里
  function continuePlayingWhileDrawing() {
    if (!drawing) return;

    hideDrawing();
    closeSheets();
    $('drawStatus').textContent = '';

    const block = document.createElement('div');
    block.className = 'image-note image-note-inline';
    block.id = 'drawingNotice';
    block.textContent = '还在画，画好了会自己贴上来；可以先接着玩';
    $('story').appendChild(block);
    scrollToBottom();
  }

  function hideDrawing() {
    const block = document.getElementById('drawingBlock');
    if (block) block.remove();
  }

  function dropDrawingNotice() {
    const notice = document.getElementById('drawingNotice');
    if (notice) notice.remove();
  }

  // 相册：这个剧场画过的图都在 messages 里（role='narrator' 且带 image_url）。
  // 隐藏掉的也算，相册里只是标一下，点开还能看。
  function renderAlbum() {
    const box = $('albumContent');

    if (!box) return;

    const shots = messages.filter((row) => row.image_url);

    if (!shots.length) {
      box.innerHTML = '<div class="album-empty">这个剧场还没画过图。</div>';
      return;
    }

    box.innerHTML = '';

    // 新的排前面，最近画的先看到
    shots.slice().reverse().forEach((row) => {
      const meta = imageMetaOf(row);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'album-item';
      card.dataset.albumId = String(row.id);

      const img = document.createElement('img');
      img.src = String(row.image_url);
      img.alt = row.content || '插画';
      img.loading = 'lazy';
      card.appendChild(img);

      if (meta.hidden) {
        const tag = document.createElement('span');
        tag.className = 'album-badge';
        tag.textContent = '已隐藏';
        card.appendChild(tag);
      }

      box.appendChild(card);
    });
  }

  // 点相册里的图：放大看，顺手给保存 / 定位两个按钮
  function openAlbumImage(id) {
    const row = messages.find((item) => Number(item.id) === Number(id));

    if (!row) return;

    const overlay = document.createElement('div');
    overlay.className = 'album-viewer';
    overlay.id = 'albumViewer';

    const close = () => overlay.remove();

    const img = document.createElement('img');
    img.src = String(row.image_url);
    img.alt = row.content || '插画';
    overlay.appendChild(img);

    const bar = document.createElement('div');
    bar.className = 'album-viewer-bar';

    const save = document.createElement('button');
    save.type = 'button';
    save.textContent = '保存这张';
    save.addEventListener('click', (event) => {
      event.stopPropagation();
      close();
      openImage(String(row.image_url));
    });

    const locate = document.createElement('button');
    locate.type = 'button';
    locate.textContent = '回到那一幕';
    locate.addEventListener('click', (event) => {
      event.stopPropagation();
      close();
      closeSheets();

      const block = document.querySelector('[data-image-id="' + Number(row.id) + '"]');

      if (block && typeof block.scrollIntoView === 'function') {
        block.scrollIntoView({ block: 'center' });
      } else {
        alert('那一幕在更早的位置，往上翻找找');
      }
    });

    bar.appendChild(save);
    bar.appendChild(locate);
    overlay.appendChild(bar);

    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) close();
    });

    document.body.appendChild(overlay);
  }

  document.addEventListener('click', (event) => {
    const item = event.target.closest && event.target.closest('[data-album-id]');

    if (item) openAlbumImage(item.dataset.albumId);
  });

  function openImage(url) {
    if (!url) return;
    $('imageViewerImg').src = String(url);
    $('imageViewer').classList.add('open');
    $('imageViewer').setAttribute('aria-hidden', 'false');
  }

  function closeImage() {
    $('imageViewer').classList.remove('open');
    $('imageViewer').setAttribute('aria-hidden', 'true');
    $('imageViewerImg').removeAttribute('src');
  }

  function openDrawSheet() {
    if (drawing) return;
    $('drawStatus').textContent = '';
    openSheet('drawSheet');
    loadDrawRefs();
  }

  // 这次会自动套用哪些参考图：默认全勾，不想用的点掉。
  // 图上的说明也带过来，一眼看出哪张是衣服、哪张是脸。
  let drawRefChoices = [];
  let drawCastChoices = [];
  let drawWhoId = 0;
  let drawIdentityName = '';

  async function loadDrawRefs() {
    const box = $('drawRefs');

    if (!box) return;

    box.textContent = '读取中…';

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/references'
      );

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(data.error || '读不到参考图');
      }

      drawRefChoices = (data.images || []).map((item) => ({
        url: item.url,
        label: item.label || '',
        source: item.source || '',
        // 这张参考图属于谁（角色名/身份名）：画图时按这个名字对应
        owner: item.owner || '',
        on: true
      }));

      // 「这次画谁」只是默认值：画面描述里写了谁的名字，服务端会按名字带图，
      // 这里还保留一个下拉用来直接指定主要画的人（不写名字时兜底）
      drawCastChoices = Array.isArray(data.cast) ? data.cast : [];
      drawIdentityName = String(data.identity_name || '').trim();
      drawWhoId = Number(data.character_id || (drawCastChoices[0] && drawCastChoices[0].id) || 0);

      renderDrawWho();
      renderDrawRefs();
    } catch (error) {
      box.textContent = '参考图读不出来：' + error.message;
    }
  }

  function renderDrawWho() {
    const field = $('drawWhoField');
    const select = $('drawWho');

    if (!field || !select) return;

    if (!drawCastChoices.length) {
      field.hidden = true;
      return;
    }

    field.hidden = false;
    select.innerHTML = '';

    drawCastChoices.forEach((item) => {
      const option = document.createElement('option');
      option.value = String(item.id);
      const count = Number(item.ref_count || 0);
      option.textContent = (item.name || ('角色 ' + item.id)) +
        (count ? '（' + count + ' 张设定图）' : '');
      option.selected = Number(item.id) === Number(drawWhoId);
      select.appendChild(option);
    });
  }

  function refRoleText(source, label, owner) {
    const role = {
      identity: '你的样子',
      'identity:script': '你的样子',
      character: '角色设定',
      'identity:other': '其他身份'
    }[source] || '';

    const parts = [];

    if (owner) parts.push('属于' + owner);
    if (role) parts.push(role);
    if (label) parts.push(label);

    return parts.join(' · ');
  }

  function renderDrawRefs() {
    const box = $('drawRefs');

    if (!box) return;

    const hint = $('drawRefHint');

    if (hint) {
      const withRefs = drawCastChoices
        .filter((item) => Number(item.ref_count || 0) > 0)
        .map((item) => item.name);

      if (drawIdentityName) withRefs.unshift(drawIdentityName);

      hint.textContent = withRefs.length
        ? '提示词里写到这些名字，就用它们各自的参考图：' + withRefs.join('、')
        : '';

      hint.hidden = !withRefs.length;
    }

    if (!drawRefChoices.length) {
      box.textContent = '这次没有参考图，会纯按文字画。';
      return;
    }

    box.innerHTML = '';

    drawRefChoices.forEach((item) => {
      const cell = document.createElement('label');
      cell.className = 'draw-ref' + (item.on ? ' on' : '');

      const thumb = document.createElement('img');
      thumb.src = item.url;
      thumb.alt = item.label || '参考图';
      cell.appendChild(thumb);

      if (item.owner) {
        const ownerTag = document.createElement('span');
        ownerTag.className = 'draw-ref-owner';
        ownerTag.textContent = item.owner;
        cell.appendChild(ownerTag);
      }

      const roleText = refRoleText(item.source, item.label, '');

      if (roleText) {
        const tag = document.createElement('span');
        tag.className = 'draw-ref-label';
        tag.textContent = roleText;
        cell.appendChild(tag);
      }

      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = item.on;
      check.addEventListener('change', () => {
        item.on = check.checked;
        cell.classList.toggle('on', item.on);
      });
      cell.appendChild(check);

      box.appendChild(cell);
    });
  }

  // 把接口的原始错误（可能是 JSON 串）压成一句人话
  // 没有参考图时，把原因说得具体点：是哪张身份卡、还是根本没找到这张卡
  function describeMissingReferences(missing) {
    const info = missing || {};
    const name = String(info.identity_name || '').trim();

    if (!name) {
      return '这次没有参考图：上帝视角进入，没有身份卡，角色卡也没挂设定图';
    }

    if (info.identity_card_found === false) {
      return '这次没有参考图：剧本里没找到叫「' + name + '」的身份卡（可能改名了），角色卡也没挂设定图';
    }

    return '这次没有参考图：身份卡「' + name + '」和剧本里其他卡、角色卡都没挂设定图';
  }

  function describeImageError(raw) {
    const text = String(raw || '').trim();

    if (!text) return '';

    // 可能是「image：{json}；image[]：{json}」这种两次尝试拼起来的，
    // 每段单独压一下，重复的原因只留一条
    const parts = text.split('；').map((part) => {
      const mark = part.indexOf('：');
      const body = mark > 0 ? part.slice(mark + 1) : part;

      return describeOneImageError(body);
    }).filter(Boolean);

    if (!parts.length) return text.slice(0, 200);

    const unique = [];

    parts.forEach((part) => {
      if (!unique.includes(part)) unique.push(part);
    });

    return unique.join('；').slice(0, 200);
  }

  function describeOneImageError(raw) {
    const text = String(raw || '').trim();

    if (!text) return '';

    if (text[0] === '{' || text[0] === '[') {
      try {
        const data = JSON.parse(text);
        const picked = pickErrorText(data, 0);

        if (picked) return picked.slice(0, 200);
      } catch (e) {}
    }

    return text.slice(0, 200);
  }

  function pickErrorText(data, depth) {
    if (!data || depth > 3) return '';

    if (typeof data === 'string') return data;

    if (typeof data !== 'object') return '';

    const direct = data.message || data.detail || data.error_description;

    if (typeof direct === 'string' && direct.trim()) return direct.trim();

    if (typeof data.error === 'string' && data.error.trim()) return data.error.trim();

    return pickErrorText(data.error, depth + 1);
  }

  // 参考图失败的原因也走同一套人话，别在卡片下面再把原始 JSON 贴一遍
  function friendlyReferenceError(message) {
    const raw = String(message || '');

    if (/请上传一个 image 文件|image is required|缺少.*image/i.test(raw)) {
      return '参考图没被中转认出来：它说「请上传一个 image 文件」，' +
        'multipart 和 JSON+base64 两种带图都试过了都没收。这张图还是画出来了，但没带上你的设定图。';
    }

    if (/NovelAI 返回了内部错误/i.test(raw)) {
      return '中转那边 NovelAI 接口报内部错误，参考图这次没走通；这张图是退回纯文字画的。';
    }

    if (/Error encoding v4 director references|director reference|non-200 response: 400/i.test(raw)) {
      return 'NAI 精准参考只收 1024×1536 / 1536×1024 / 1472×1472 三种画布，参考图尺寸没对上；' +
        '新版已自动缩放，要是还这样，换一张竖版或方形的设定图再试。';
    }

    if (/JSON 带参考图/.test(raw)) {
      return '中转那边连「文字+图片一起发」的 JSON 也没接住，参考图还是没带上。';
    }

    if (/Chat 格式精准参考|character_references|Chat 生图/.test(raw)) {
      return '中转的 Chat 精准参考（character_references）这次没走通，参考图还是没带上；' +
        '如果反复这样，把模型设置里的测试结果发我看一眼。';
    }

    return describeImageError(raw);
  }

  // 审核拦截单独给人话，别把裸 JSON 怼给她
  function friendlyImageError(message) {
    const raw = String(message || '');

    if (/insufficient[ _]account[ _]balance|insufficient_quota|exceeded your current quota|余额不足/i.test(raw)) {
      return '生图那个中转站说你账户余额不够了（insufficient account balance），去那边充值后再画。' +
        '充完这一单重画就行，剧情不受影响';
    }

    if (/(invalid|incorrect)[ _]api[ _]key|unauthorized|401/i.test(raw)) {
      return '生图模型的 API Key 好像不对或者过期了（' + raw.slice(0, 60) + '），去「模型设置」里检查一下';
    }

    if (/rate[ _]limit|too many requests|429/i.test(raw)) {
      return '画得太快，被中转站限流了（rate limit），等一两分钟再试';
    }

    if (/model[ _]not[ _]found|does not exist|no such model|not available/i.test(raw)) {
      return '这家中转不认这个模型名（' + raw.slice(0, 60) + '），去「模型设置」里换个名字';
    }

    // 中转回了整页 HTML（<!doctype html>…），不是图片：只说人话，别把网页源码贴出来
    if (/<!doctype\s+html|<html[\s>]/i.test(raw)) {
      return '生图接口返回的是一个网页（HTML），不是图片：多半是 Base URL 填错了，' +
        '或者这条路径被站点拦住了。去「模型设置」里核对地址再试';
    }

    if (/不支持的?中文字符|中文.*(字符|提示词)|CJK/i.test(raw) && /prompt|提示词/i.test(raw)) {
      return '这个模型只接受英文提示词：把描述换成英文标签或英文句子再试' +
        '（例如：a red apple on a white table, simple background）';
    }

    if (/请上传一个 image 文件|image is required|缺少.*image/i.test(raw)) {
      return '参考图没被中转认出来：它说「请上传一个 image 文件」。' +
        '这张图还是画出来了，但没带上你的设定图。';
    }

    if (/NovelAI 返回了内部错误/i.test(raw)) {
      return '中转那边 NovelAI 接口报内部错误，参考图这次没走通。' +
        '这张图是退回纯文字画的，没有带上设定图。';
    }

    if (/content[ _]policy|safety system|moderation_blocked/i.test(raw)) {
      const code = /moderation_blocked/i.test(raw)
        ? 'moderation_blocked'
        : (/safety system/i.test(raw) ? 'safety system' : 'content policy');

      return '这张图被内容审核拦下了，换个说法再试' +
        '（少写身体/年龄/暴力细节），或者换个尺寸/模型（' + code + '）';
    }

    return describeImageError(raw) || raw;
  }

  // 上一次是兜底描述跑出来的话，把那句原样留着，下次可以直接复用
  let lastFallbackPrompt = '';

  // 生成时按秒走得动的计时器：一直停在「正在画…」最容易让人以为卡死了
  let drawTimer = null;

  function startDrawStatus() {
    const status = $('drawStatus');
    const startedAt = Date.now();

    stopDrawStatus();
    status.textContent = '正在画…0 秒';

    drawTimer = setInterval(() => {
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      const hint = seconds > 60
        ? '（超一分钟了，这一单排在服务商那边，通常还能等到）'
        : seconds > 25
          ? '（还在等服务商返回）'
          : '';

      status.textContent = '正在画…' + seconds + ' 秒' + hint;
    }, 1000);
  }

  function stopDrawStatus() {
    if (drawTimer) {
      clearInterval(drawTimer);
      drawTimer = null;
    }
  }

  // 只让文本模型读最近剧情 + 她想看的，写一句画面描述填到输入框里，
  // 让她自己看一眼、改一改再生成；这一步不画图
  async function writeDrawPromptFromStory() {
    const button = $('drawWritePrompt');
    const promptInput = $('drawPrompt');
    const wishInput = $('drawWish');
    const status = $('drawStatus');

    if (!button || !promptInput) return;

    button.disabled = true;
    const original = button.textContent;
    button.textContent = '在读剧情…';

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/image-prompt',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            wish: wishInput ? wishInput.value.trim() : ''
          })
        }
      );

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(data.error || '没写出来');
      }

      promptInput.value = data.prompt || '';
      promptInput.focus();
      if (status) {
        status.classList.remove('error');
        status.textContent = data.wish
          ? '按剧情和你说的「' + data.wish.slice(0, 24) + '」写好了，改一改就能画'
          : '按最近剧情写好了，改一改就能画';
      }
    } catch (error) {
      if (status) {
        status.classList.add('error');
        status.textContent = '写画面描述失败：' + friendlyImageError(error.message);
      }
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }

  async function generateSceneImage(options) {
    if (drawing) return;

    const background = Boolean(options && options.background);

    drawing = true;

    const button = $('drawGenerate');
    const original = button.textContent;
    const promptInput = $('drawPrompt');
    const sizeInput = $('drawSize');
    const typedPrompt = promptInput ? promptInput.value.trim() : '';

    // 上一次是「兜底描述」跑的：这次直接拿那句描述，省掉先让模型写一遍的开销
    let reusePrompt = '';

    if (!typedPrompt && lastFallbackPrompt) {
      const answer = confirm('上一次等太久，是因为自动写画面描述超时了。\n这次直接用上次那段描述来画？\n\n' + lastFallbackPrompt.slice(0, 80) + '…');

      if (answer) reusePrompt = lastFallbackPrompt;
    }

    button.disabled = true;
    button.textContent = background ? '继续画…' : '画图中…';
    $('drawStatus').classList.remove('error');
    startDrawStatus();

    // 后台接着画的时候不要把「正在画…」塞进剧情区，
    // 不然上面那次续写成功一刷新，占位块就留在中间不走了
    if (!background) showDrawing();

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/image',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: reusePrompt || typedPrompt,
            wish: $('drawWish') ? $('drawWish').value.trim() : '',
            size: sizeInput ? sizeInput.value : '1024x1024',
            // 只发她勾上的那几张；一张都没勾就明确发空数组，
            // 不能传 undefined——后端会以为「没挑过」，又退回全部参考图；
            // 带上 owner：服务端按这个说清「哪张是谁的」
            ref_images: drawRefChoices
              .filter((item) => item.on)
              .map((item) => ({ url: item.url, owner: item.owner || '' })),
            refs_picked: true,
            // 她挑了这次画谁：服务端按这个人把设定图排到第一张
            character_id: drawWhoId || undefined
          })
        }
      );

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(data.error || '生成失败');
      }

      // 兜底跑的就把那句描述记下来，下次可以复用
      if (data.auto_prompted && data.auto_prompt_error) {
        lastFallbackPrompt = String(data.prompt || '').trim();
      } else {
        lastFallbackPrompt = '';
      }

      if (promptInput) promptInput.value = '';
      if ($('drawWish')) $('drawWish').value = '';

      hideDrawing();
      dropDrawingNotice();
      closeSheets();
      await loadMessages();
    } catch (error) {
      hideDrawing();
      dropDrawingNotice();

      // 她可能早就不看弹窗了：后台画失败就安静收场，别拦着玩
      if (!background) {
        $('drawStatus').classList.add('error');
        $('drawStatus').textContent = '生成失败：' + friendlyImageError(error.message);
      }

    } finally {
      stopDrawStatus();
      drawing = false;
      button.disabled = false;
      button.textContent = original;
    }
  }

  async function renderChapters() {
    const box = $('chaptersContent');

    try {
      const response = await fetch(
        '/api/theater/scripts/' + script.id + '/sessions'
      );
      const rows = await response.json();

      if (!response.ok) {
        throw new Error(rows.error || '加载失败');
      }

      box.innerHTML = rows.map((row) => {
        const isCurrent = Number(row.id) === Number(sessionId);

        return `
          <div class="chapter-row${isCurrent ? ' current' : ''}">
            <div class="chapter-main" data-open-session="${row.id}">
              <div class="chapter-title">
                ${escapeHtml(row.title || '未命名剧情')}${isCurrent ? '（当前）' : ''}
              </div>
              <div class="chapter-sub">
                ${escapeHtml(row.identity_name || '')} · ${escapeHtml(String(row.updated_at || row.created_at || ''))}
              </div>
            </div>
            ${isCurrent ? '' : `<button class="chapter-del" data-del-session="${row.id}" type="button">删除</button>`}
          </div>
        `;
      }).join('') + `
        <button class="sheet-btn" id="chapterBranchBtn" type="button">从当前进度创建分支</button>
        <button class="sheet-btn ghost" id="chapterPrevBranchBtn" type="button">从以前的进度创建分支</button>
      `;
    } catch (error) {
      box.textContent = '加载失败：' + error.message;
    }
  }

  function renderInfo() {
    const castText = cast.length
      ? cast.map((item) => item.name).join('、')
      : '未设置参演角色';

    const godMode = String(session.identity_role || '') === '上帝视角';

    $('infoContent').textContent =
      '剧本：' + script.title + '\n' +
      '副标题：' + (script.subtitle || '无') + '\n\n' +
      (godMode
        ? '视角：上帝视角（不扮演角色，只旁观并替主角选择）\n\n'
        : '用户身份：' + session.identity_name + '，' +
          session.identity_role + '\n' +
          (session.identity_desc ? '身份描述：' + session.identity_desc + '\n\n' : '\n')) +
      '参演角色：' + castText + '\n\n' +
      '背景：' + (script.premise || '无') + '\n\n' +
      '规则：' + (script.rules || '无');
  }

  // 键盘弹出时浏览器会重排视口，页面会被拽到很早的位置。
  // 弹窗打开期间锁住当前滚动位置，收起后再放开——不跟键盘抢。
  let sheetScrollLock = 0;

  function lockSheetScroll() {
    if (sheetScrollLock) return;
    sheetScrollLock = window.scrollY || window.pageYOffset || 0;
    document.body.classList.add('sheet-open');
  }

  function unlockSheetScroll() {
    if (!sheetScrollLock) return;
    const back = sheetScrollLock;
    sheetScrollLock = 0;
    document.body.classList.remove('sheet-open');
    // 放开的同一帧把位置写回去，不要平滑滚动
    window.scrollTo(0, back);
  }

  function openSheet(id) {
    closeSheets();
    const sheet = $(id);
    if (!sheet) return;
    lockSheetScroll();
    sheet.classList.add('open');
    $('sheetBackdrop').classList.add('open');
  }

  function closeSheets() {
    const anyOpen = document.querySelectorAll('.sheet.open').length > 0;

    document.querySelectorAll('.sheet.open').forEach((sheet) => {
      sheet.classList.remove('open');
    });
    $('sheetBackdrop').classList.remove('open');

    if (anyOpen) unlockSheetScroll();
  }

  // 换一批选项：只重新生成选项，旁白不动，旧版本留着
  // 换一批选项：只给最新一步追加版本，历史步骤不动
  async function regenerateOptions() {
    if (sending || !optionNarrationId) return;

    sending = true;

    const button = $('regenerateBtn');
    if (button) button.disabled = true;

    showTyping();

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/options',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ narration_id: optionNarrationId })
        }
      );

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(data.error || '换一批失败');
      }

      await loadMessages();
    } catch (error) {
      alert('换一批选项失败：' + error.message);
    } finally {
      hideTyping();
      sending = false;

      const again = $('regenerateBtn');
      if (again) again.disabled = false;
    }
  }

  // 整段重写：旧的旁白和选项都留着，再走一次自然续写，新内容接在后面。
  // 生成中把卡片头部按钮全禁掉、按钮文字显示「重写中…」。
  async function rewriteSegment() {
    if (sending) return;

    const confirmed = confirm('重写这一段？这一段会重新生成，旧的选项版本还留着。');
    if (!confirmed) return;

    sending = true;

    const card = cardElements[latestStepKey];
    const refs = card && card._refs;

    if (refs) {
      ['rollback', 'regenerate', 'rewrite', 'edit', 'delete'].forEach((action) => {
        const button = refs[action];
        if (button) button.disabled = true;
      });

      if (refs.rewrite && refs.rewrite._label) {
        refs.rewrite._label.textContent = '重写中…';
      }
    }

    // 重写这一步：用这一段之前的历史重新生成，结果盖回这一段（不接着往下写）
    // sendAction 自己会收尾（隐藏打字块、重置 sending、出错提示）
    await sendAction('', { force: true, rewriteOf: latestNarrationId });

    if (latestStepKey && cardElements[latestStepKey]) {
      syncStepCard(latestStepKey);
    }
  }

  let editingOptionsId = 0;
  let editingStepKey = '';

  // 取某一步正在显示的那一版（不传 key 就当最新一步，兼容老入口）
  function activeVersionOfStep(key) {
    const target = key == null || key === '' ? latestStepKey : String(key);
    const card = cardElements[target];

    if (!card || !card._step) return { card: null, active: null, key: target };

    const versions = card._step.versions;
    const index = stepIndexOf(target, versions.length);

    return { card, active: versions[index] || null, key: target };
  }

  function editOptionsVersion(key) {
    const { active } = activeVersionOfStep(key);

    if (!active) return;

    editingOptionsId = Number(active.id);
    editingStepKey = String(key == null || key === '' ? latestStepKey : key);

    const textarea = $('optionsEditText');
    if (textarea) {
      textarea.value = (Array.isArray(active.options) ? active.options : []).join('\n');
    }

    const status = $('optionsEditStatus');
    if (status) {
      status.hidden = true;
      status.textContent = '';
      status.classList.remove('error');
    }

    const save = $('optionsEditSave');
    if (save) save.disabled = false;

    openSheet('optionsEditSheet');
  }

  async function saveOptionsEdit() {
    if (sending || !editingOptionsId) return;

    const textarea = $('optionsEditText');
    const status = $('optionsEditStatus');
    const save = $('optionsEditSave');

    const lines = String(textarea && textarea.value ? textarea.value : '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    if (lines.length < 2 || lines.length > 6) {
      if (status) {
        status.hidden = false;
        status.textContent = '保留 2 到 6 条选项';
        status.classList.add('error');
      }
      return;
    }

    sending = true;
    if (save) save.disabled = true;

    const savedId = editingOptionsId;

    try {
      const response = await fetch('/api/theater/options/' + savedId, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ options: lines })
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(data.error || '保存失败');
      }

      closeSheets();

      // 就地重绘再拉一次版本，别整页 reload；停在刚改的那一版
      if (editingStepKey && cardElements[editingStepKey]) {
        const versions = cardElements[editingStepKey]._step.versions;
        const index = versions.findIndex(
          (version) => Number(version.id) === Number(savedId)
        );

        if (index >= 0) stepIndex[editingStepKey] = index;
      }

      await refreshStepVersions();
    } catch (error) {
      if (status) {
        status.hidden = false;
        status.textContent = '保存失败：' + error.message;
        status.classList.add('error');
      }
    } finally {
      sending = false;
      if (save) save.disabled = false;
    }
  }

  async function deleteOptionsVersion(key) {
    if (sending) return;

    const { card, active, key: target } = activeVersionOfStep(key);

    if (!active || !card || card._step.versions.length <= 1) return;

    if (!confirm('删掉这一版选项？其他版本还在。')) return;

    sending = true;

    if (card._refs && card._refs.delete) card._refs.delete.disabled = true;

    try {
      const response = await fetch('/api/theater/options/' + active.id, {
        method: 'DELETE'
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(data.error || '删除失败');
      }

      await refreshStepVersions();

      // 删的是最后一版时，index 会自动夹到新的最后一版
      if (Number(stepIndex[target]) >= (cardElements[target] && cardElements[target]._step.versions.length || 0)) {
        delete stepIndex[target];
      }
    } catch (error) {
      alert('删除失败：' + error.message);
    } finally {
      sending = false;
    }
  }

  // 从某一步正在看的这一版开分支（历史步骤也能开）
  async function branchFromVersion(key) {
    if (sending) return;

    const { card, active } = activeVersionOfStep(key);

    if (!card || !active) return;

    const narrationId = Number(card._step.narrationId) || 0;

    if (!narrationId) {
      showStepHint(card._step.key);
      return;
    }

    sending = true;

    const button = card._refs && card._refs.branch;
    if (button) {
      button.disabled = true;
      button.textContent = '正在创建分支…';
    }

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/fork',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            narration_id: narrationId,
            options_id: Number(active.id),
            title: (session && session.title ? session.title : '剧情') + ' · 分支'
          })
        }
      );

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(data.error || '创建分支失败');
      }

      if (data.session && data.session.id) {
        location.href = '/theater-play.html?session=' + data.session.id;
        return;
      }

      throw new Error('新分支没有创建成功');
    } catch (error) {
      alert('创建分支失败：' + error.message);
      sending = false;

      if (button) {
        button.disabled = false;
        button.textContent = '从这一版开分支';
      }
    }
  }

  async function sendAction(action, options) {
    // 重写流程里先占住 sending 再复用这条自然续写，所以给一个 force 口子
    if (sending && !(options && options.force)) return;

    sending = true;
    closeSheets();

    let pendingBlock = null;

    if (action) {
      const block = document.createElement('div');
      block.className = 'user-block';

      const bubble = document.createElement('div');
      bubble.className = 'user-bubble';
      bubble.textContent = action;

      block.appendChild(bubble);
      $('story').appendChild(block);
      pendingBlock = block;
      scrollToBottom();
    }

    showTyping();

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/next',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: action || '',
            direction: getDirection(),
            rewrite_of: (options && options.rewriteOf) || 0
          })
        }
      );

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || '生成失败');
      }

      await loadMessages();

      // 刚生成的这段滚到顶部，先看到新的第一行剧情
      scrollToLatestNarration();
      updateToLatest();
    } catch (error) {
      showActionFailure(action, options, error, pendingBlock);
    } finally {
      hideTyping();
      sending = false;
    }
  }

  // 这一步没生成出来：撤掉没接上的那句话，原地给提示 + 「再次生成」
  function showActionFailure(action, options, error, pendingBlock) {
    const story = $('story');
    if (!story) return;

    if (pendingBlock && pendingBlock.parentNode) pendingBlock.remove();

    const old = story.querySelector('.story-fail');
    if (old) old.remove();

    const box = document.createElement('div');
    box.className = 'story-fail';

    const text = document.createElement('div');
    text.className = 'story-fail-text';
    text.textContent = '这一步没生成出来：' + ((error && error.message) || '连不上服务');

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'story-fail-btn';
    button.textContent = '再次生成';
    button.addEventListener('click', () => {
      box.remove();
      sendAction(action, options || {});
    });

    box.appendChild(text);
    box.appendChild(button);
    story.appendChild(box);
    scrollToBottom();
  }

  // 撤回上一步：删掉刚刚这一步，回到上一次的选项重选
  async function rollbackStep() {
    if (sending) return;

    if (!confirm('撤回这一步？这段剧情会被删掉，回到上一步的选项。')) return;

    sending = true;

    const button = $('rollbackBtn');
    if (button) button.disabled = true;

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/rollback',
        { method: 'POST' }
      );

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(data.error || '撤回失败');
      }

      await loadMessages();
    } catch (error) {
      alert('撤回失败：' + error.message);
    } finally {
      sending = false;

      const again = $('rollbackBtn');
      if (again) again.disabled = false;
    }
  }

  $('story').addEventListener('click', (event) => {
    const sceneImage = event.target.closest('[data-scene-image]');

    if (sceneImage) {
      openImage(sceneImage.dataset.sceneImage);
      return;
    }

    // 历史步骤的卡片按钮都带 data-step-action，一张卡一套
    const stepButton = event.target.closest('[data-step-action]');

    if (stepButton) {
      const action = stepButton.dataset.stepAction;
      const stepKey = stepButton.dataset.stepKey;

      if (action === 'prev') {
        stepStepVersion(stepKey, -1);
      } else if (action === 'next') {
        stepStepVersion(stepKey, 1);
      } else if (action === 'rollback') {
        rollbackStep();
      } else if (action === 'regenerate') {
        regenerateOptions();
      } else if (action === 'rewrite') {
        rewriteSegment();
      } else if (action === 'edit') {
        editOptionsVersion(stepKey);
      } else if (action === 'delete') {
        deleteOptionsVersion(stepKey);
      } else if (action === 'branch') {
        branchFromVersion(stepKey);
      }

      return;
    }

    const option = event.target.closest('[data-option-index]');

    if (option) {
      const stepKey = option.dataset.stepKey;
      const card = cardElements[stepKey];

      if (!card || !card._step) return;

      // 以前的进度不能直接选，只给一行小字
      if (!card._step.isLatest) {
        showStepHint(stepKey);
        return;
      }

      const index = Number(option.dataset.optionIndex);
      const versions = card._step.versions;
      const active = versions[Number(stepIndex[stepKey])] || null;
      const options = active && Array.isArray(active.options) ? active.options : [];
      const text = options[index];

      if (text) sendAction(text);
      return;
    }

    if (event.target.closest('#optionsPrevBtn')) {
      stepOptionVersion(-1);
      return;
    }

    if (event.target.closest('#optionsNextBtn')) {
      stepOptionVersion(1);
      return;
    }

    if (event.target.closest('#rollbackBtn')) {
      rollbackStep();
      return;
    }

    if (event.target.closest('#regenerateBtn')) {
      regenerateOptions();
      return;
    }

    if (event.target.closest('#editOptionsBtn')) {
      editOptionsVersion();
      return;
    }

    if (event.target.closest('#deleteOptionsBtn')) {
      deleteOptionsVersion();
      return;
    }

    if (event.target.closest('#branchFromVersionBtn')) {
      branchFromVersion();
      return;
    }

    if (event.target.closest('#directionChipBtn')) {
      $('directionText').value = getDirection();
      openSheet('directionSheet');
      return;
    }

    if (event.target.closest('#customActionBtn')) {
      openSheet('actionSheet');
    }
  });

  $('continueBtn').addEventListener('click', () => {
    sendAction('');
  });

  $('optionsEditSave').addEventListener('click', saveOptionsEdit);

  $('drawBtn').addEventListener('click', openDrawSheet);

  if ($('drawWho')) {
    $('drawWho').addEventListener('change', (event) => {
      drawWhoId = Number(event.target.value || 0);
    });
  }

  $('drawGenerate').addEventListener('click', generateSceneImage);

  if ($('drawWritePrompt')) {
    $('drawWritePrompt').addEventListener('click', writeDrawPromptFromStory);
  }

  $('imageViewer').addEventListener('click', closeImage);

  $('diceFab').addEventListener('click', () => {
    openSheet('diceSheet');
  });

  $('fabDraw').addEventListener('click', openDrawSheet);

  // 剧场背景：整页一张图，可以调压暗程度。存 /api/settings/ui 里。
  // 这个接口跟 glass-bg.js 的「全站背景」是同一个请求：
  // 以前两边各自 await 后各写一遍 body 的背景，谁后回来谁生效，
  // 首页/剧场来回切就会有一帧两套背景互相覆盖。现在合并成一次拉取，
  // 由这里同时决定剧场背景、全站背景和压暗值。
  async function applyTheaterBg() {
    let bg = '';
    let dim = 30;
    let appBg = '';
    let appDim = 30;

    try {
      const response = await fetch('/api/settings/ui');
      const data = await response.json();
      const settings = (data && data.settings) || {};
      bg = settings.theater_bg || '';
      dim = Number(settings.theater_bg_dim);
      if (!Number.isFinite(dim)) dim = 30;
      appBg = settings.app_bg || '';
      appDim = Number(settings.app_bg_dim);
      if (!Number.isFinite(appDim)) appDim = 30;
    } catch (error) {}

    const root = document.documentElement;

    // 先让 glass-bg.js 把全站背景铺好，它负责 html 和 body 的底色
    if (window.__nocturneAppBg && window.__nocturneAppBg.apply) {
      window.__nocturneAppBg.apply(appBg, appDim);
    }

    if (bg) {
      document.body.style.setProperty('--theater-bg', 'url("' + bg + '")');
      document.body.classList.add('theater-bg-on');
      document.body.style.setProperty('--theater-bg-dim', String(dim / 100));
      // html 也带着底色，会让 body 的背景整个被盖掉，开背景时一起关
      root.style.setProperty('background', 'transparent');
      root.classList.add('theater-bg-on');
      // 光靠 CSS 变量和 class 容易被别的规则压回去，这里直接写死内联，
      // 只要 JS 跑到了，图就一定有。
      document.body.style.setProperty(
        'background-image',
        'linear-gradient(rgba(0,0,0,' + (dim / 100) +
          '), rgba(0,0,0,' + (dim / 100) + ')), url("' + bg + '")'
      );
      document.body.style.setProperty('background-size', 'cover, cover');
      document.body.style.setProperty('background-position', 'center, center');
      document.body.style.setProperty('background-repeat', 'no-repeat, no-repeat');
      document.body.style.setProperty('background-attachment', 'fixed, fixed');
    } else {
      // 没设剧场背景：把剧场自己那层让出来，body 的背景交给全站背景脚本决定
      document.body.style.removeProperty('--theater-bg');
      document.body.classList.remove('theater-bg-on');
      document.body.style.removeProperty('--theater-bg-dim');
      root.classList.remove('theater-bg-on');
      // 没设剧场背景时，如果设了全站背景，body 图由上面那次 apply 铺；
      // 如果都没有，body 交给 CSS 的 var(--bg) 纯色兜底
      if (!appBg) {
        document.body.style.removeProperty('background-image');
        document.body.style.removeProperty('background-size');
        document.body.style.removeProperty('background-position');
        document.body.style.removeProperty('background-repeat');
        document.body.style.removeProperty('background-attachment');
      }
    }
  }

  applyTheaterBg();

  // 选一张图当背景：走 /api/upload，再存进设置
  $('bgFile').addEventListener('change', async () => {
    const file = $('bgFile').files && $('bgFile').files[0];

    if (!file) return;

    const status = $('bgStatus');
    status.textContent = '上传中…';

    try {
      const form = new FormData();
      form.append('image', file);

      const response = await fetch('/api/upload', { method: 'POST', body: form });
      const data = await response.json().catch(() => ({}));

      if (!response.ok) throw new Error(data.error || '上传失败');

      const save = await fetch('/api/settings/ui', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theater_bg: data.url })
      });

      if (!save.ok) throw new Error('保存失败');

      status.textContent = '换好了';
      await applyTheaterBg();
    } catch (error) {
      status.textContent = '失败：' + error.message;
    } finally {
      $('bgFile').value = '';
    }
  });

  $('bgClear').addEventListener('click', async () => {
    try {
      const response = await fetch('/api/settings/ui', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theater_bg: '' })
      });

      if (!response.ok) throw new Error('保存失败');

      $('bgStatus').textContent = '已经改回纯色';
      await applyTheaterBg();
    } catch (error) {
      $('bgStatus').textContent = '失败：' + error.message;
    }
  });

  $('bgDim').addEventListener('change', async () => {
    const dim = Number($('bgDim').value) || 0;

    try {
      await fetch('/api/settings/ui', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theater_bg_dim: dim })
      });

      await applyTheaterBg();
    } catch (error) {}
  });

  // 右下角这颗按钮放什么：骰子 / 生图 / 不显示，存 /api/settings/ui
  async function applyTheaterFab() {
    let action = 'dice';

    try {
      const response = await fetch('/api/settings/ui');
      const data = await response.json();
      action = (data && data.settings && data.settings.theater_fab) || 'dice';
    } catch (error) {}

    $('diceFab').hidden = action !== 'dice';
    $('fabDraw').hidden = action !== 'draw';
  }

  applyTheaterFab();

  document.querySelectorAll('[data-fab-pick]').forEach((button) => {
    button.addEventListener('click', async () => {
      const action = button.dataset.fabPick;

      try {
        const response = await fetch('/api/settings/ui', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ theater_fab: action })
        });

        if (!response.ok) throw new Error('保存失败');

        document.querySelectorAll('[data-fab-pick]').forEach((item) => {
          item.classList.toggle('on', item === button);
        });

        await applyTheaterFab();
      } catch (error) {
        alert('保存失败：' + error.message);
      }
    });
  });

  // 换对话模型：先看收藏的，再按文件夹分组，点一下立刻切换
  $('modelBtn').addEventListener('click', () => {
    openSheet('modelSheet');
    loadModelChoices();
  });

  // 换对话模型：收藏折叠 + 按站点加载这个 API 能用的模型
  async function loadModelChoices() {
    const box = $('modelSheetBody');

    if (!box) return;

    box.textContent = '读取中…';

    try {
      const response = await fetch('/api/models');
      const rows = await response.json().catch(() => []);

      if (!response.ok || !Array.isArray(rows)) {
        throw new Error('读不到模型列表');
      }

      // 只列能当对话用的（生图模型不会写剧情）
      const chatRows = rows.filter((row) => !row.is_image);

      // 剧场回复可以在模型页单独指定；没指定就跟随默认
      let taskModelId = 0;

      try {
        const taskRes = await fetch('/api/model-tasks');
        const taskData = await taskRes.json().catch(() => ({}));
        const item = (taskData.tasks || []).filter((task) => task.task === 'theater')[0];
        taskModelId = Number(item && item.model_id) || 0;
      } catch (error) {}

      const current = chatRows.filter((row) => Number(row.id) === taskModelId)[0] ||
        chatRows.filter((row) => row.is_default)[0] ||
        chatRows[0];

      if (!chatRows.length) {
        box.textContent = '还没有对话模型，去「模型 API」加一个。';
        return;
      }

      box.innerHTML = '';

      const group = document.createElement('div');
      group.className = 'model-pick';
      box.appendChild(group);

      // 搜索：按名称 / 模型名 / 站点名 / 地址找已保存的模型
      const searchInput = document.createElement('input');
      searchInput.type = 'search';
      searchInput.className = 'model-pick-search';
      searchInput.placeholder = '搜索已保存的模型 / 站点';

      const searchResults = document.createElement('div');
      searchResults.className = 'model-pick-body';
      searchResults.hidden = true;

      box.insertBefore(searchInput, group);
      box.appendChild(searchResults);

      const searchText = (row) => [row.name, row.model, row.site_name, row.base_url]
        .filter(Boolean).join(' ').toLowerCase();

      const applySearch = () => {
        const query = searchInput.value.trim().toLowerCase();

        searchResults.innerHTML = '';

        if (!query) {
          group.hidden = false;
          searchResults.hidden = true;
          return;
        }

        group.hidden = true;
        searchResults.hidden = false;

        const matches = chatRows.filter((row) => searchText(row).includes(query));

        if (!matches.length) {
          const empty = document.createElement('div');
          empty.className = 'model-search-empty';
          empty.textContent = '没找到匹配的模型';
          searchResults.appendChild(empty);
          return;
        }

        matches.forEach((row) => {
          const label = row.name + (row.model ? ' · ' + row.model : '') +
            (row.site_name ? ' · ' + row.site_name : '');
          searchResults.appendChild(choice(
            label,
            Boolean(current && Number(current.id) === Number(row.id)),
            (button) => pick(row, button)
          ));
        });
      };

      searchInput.addEventListener('input', applySearch);

      const pick = async (row, button) => {
        button.disabled = true;

        try {
          const response = await fetch('/api/model-tasks', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ task: 'theater', model_id: row.id })
          });

          if (!response.ok) {
            throw new Error('切换失败');
          }

          closeSheets();
        } catch (error) {
          button.disabled = false;
          alert('切换失败：' + error.message);
        }
      };

      const choice = (text, on, onclick) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'model-choice' + (on ? ' on' : '');
        button.textContent = text;
        button.disabled = on;
        button.addEventListener('click', () => onclick(button));
        return button;
      };

      // 收藏：默认折起来
      const favs = chatRows.filter((row) => row.favorite);

      if (favs.length) {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'model-pick-title model-pick-toggle';
        toggle.textContent = '收藏（' + favs.length + '）';

        const favBody = document.createElement('div');
        favBody.className = 'model-pick-body';
        favBody.hidden = true;

        favs.forEach((row) => {
          favBody.appendChild(choice(
            row.name + (row.model ? ' · ' + row.model : ''),
            Boolean(current && Number(current.id) === Number(row.id)),
            (button) => pick(row, button)
          ));
        });

        toggle.addEventListener('click', () => {
          favBody.hidden = !favBody.hidden;
          toggle.classList.toggle('open', !favBody.hidden);
        });

        group.appendChild(toggle);
        group.appendChild(favBody);
      }

      // 站点：点开一个站，才去拉这家 API 能用的模型
      const sites = [];

      chatRows.forEach((row) => {
        const url = String(row.base_url || '').trim().replace(/\/+$/, '');
        let site = sites.filter((item) => item.url === url)[0];

        if (!site) {
          site = {
            url,
            name: String(row.site_name || '').trim() ||
              url.replace(/^https?:\/\//i, '') || '未命名站点',
            rows: []
          };
          sites.push(site);
        }

        site.rows.push(row);
      });

      if (sites.length) {
        const title = document.createElement('div');
        title.className = 'model-pick-title';
        title.textContent = '其他站点';
        group.appendChild(title);
      }

      sites.forEach((site) => {
        const head = document.createElement('button');
        head.type = 'button';
        head.className = 'model-choice model-site';
        head.textContent = site.name + '（' + site.rows.length + '）';

        const siteBody = document.createElement('div');
        siteBody.className = 'model-site-body';
        siteBody.hidden = true;

        head.addEventListener('click', async () => {
          if (!siteBody.hidden) {
            siteBody.hidden = true;
            return;
          }

          siteBody.hidden = false;

          if (siteBody.dataset.loaded === '1') return;

          siteBody.textContent = '读取中…';

          try {
            const res = await fetch('/api/sites/catalog', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ model_id: site.rows[0].id })
            });
            const data = await res.json().catch(() => ({}));

            if (!res.ok || !Array.isArray(data.models)) {
              throw new Error(data.error || '拉不到模型列表');
            }

            siteBody.innerHTML = '';
            siteBody.dataset.loaded = '1';

            data.models.forEach((item) => {
              const modelId = String(item.id || '');
              if (!modelId) return;

              const saved = site.rows.filter((row) => String(row.model) === modelId)[0];

              if (saved) {
                siteBody.appendChild(choice(
                  saved.name + ' · ' + saved.model,
                  Boolean(current && Number(current.id) === Number(saved.id)),
                  (button) => pick(saved, button)
                ));
                return;
              }

              siteBody.appendChild(choice(
                modelId,
                false,
                async (button) => {
                  button.disabled = true;

                  try {
                    const create = await fetch('/api/models', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        name: modelId,
                        base_url: site.url,
                        model: modelId,
                        site_name: site.name,
                        is_default: 0,
                        is_image: 0
                      })
                    });

                    if (!create.ok) throw new Error('添加失败');

                    const created = await create.json().catch(() => ({}));

                    if (!created.id) throw new Error('添加失败');

                    const bind = await fetch('/api/model-tasks', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ task: 'theater', model_id: created.id })
                    });

                    if (!bind.ok) throw new Error('绑定失败');

                    closeSheets();
                  } catch (error) {
                    button.disabled = false;
                    alert('切换失败：' + error.message);
                  }
                }
              ));
            });
          } catch (error) {
            siteBody.textContent = '加载失败：' + error.message;
          }
        });

        group.appendChild(head);
        group.appendChild(siteBody);
      });
    } catch (error) {
      box.textContent = '读取失败：' + error.message;
    }
  }

  $('backBtn').addEventListener('click', () => {
    window.nocturneBack();
  });

  $('backTheater').addEventListener('click', () => {
    location.href = '/theater.html';
  });

  $('sendAction').addEventListener('click', () => {
    const text = $('actionText').value.trim();
    if (!text) return;
    $('actionText').value = '';
    sendAction(text);
  });

  $('rollDice').addEventListener('click', async () => {
    const formula = $('diceFormula').value;
    const modifier = Number($('diceModifier').value || 0);
    const fullFormula = formula + (
      modifier > 0 ? '+' + modifier : modifier < 0 ? String(modifier) : ''
    );

    try {
      $('diceResult').textContent = '投掷中...';

      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/dice',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ formula: fullFormula })
        }
      );

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || '投掷失败');
      }

      $('diceResult').textContent =
        data.message.content + '\n' +
        '总点数：' + data.result.total;

      await loadMessages();
    } catch (error) {
      $('diceResult').textContent = '投掷失败：' + error.message;
    }
  });

  // 修正面板里：列出最近的剧情段落让她挑「顺便读哪几段」
  async function loadCorrectRefs() {
    const box = $('correctRefs');
    if (!box) return;

    box.textContent = '读取中…';

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/history?limit=60'
      );
      const data = await response.json().catch(() => ({}));

      if (!response.ok) throw new Error(data.error || '读取失败');

      const steps = Array.isArray(data.steps) ? data.steps : [];

      box.innerHTML = '';

      if (!steps.length) {
        box.textContent = '还没有可回顾的剧情。';
        return;
      }

      steps.slice().reverse().forEach((step) => {
        const row = document.createElement('label');
        row.className = 'worldbook-row';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = String(step.narration_id);

        const text = document.createElement('span');
        text.className = 'worldbook-title';
        text.textContent = '第 ' + (Number(step.index) + 1) + ' 段：' + (step.preview || '');

        row.appendChild(checkbox);
        row.appendChild(text);
        box.appendChild(row);
      });
    } catch (error) {
      box.textContent = '读取失败：' + error.message;
    }
  }

  function selectedRefIds() {
    const ids = [];

    document.querySelectorAll('#correctRefs input:checked').forEach((input) => {
      const n = Number(input.value);
      if (n > 0) ids.push(n);
    });

    return ids;
  }

  $('saveRewrite').addEventListener('click', async () => {
    const content = $('correctionText').value.trim();
    if (!content) return;

    try {
      $('saveRewrite').textContent = '重写中...';
      $('saveRewrite').disabled = true;

      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/rewrite',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content, refs: selectedRefIds() })
        }
      );

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || '修正失败');
      }

      $('correctionText').value = '';
      closeSheets();

      if (data.needs_next) {
        // 修正之后要重写当前这一段，不是接着往下写（跟以前一样的问题）
        await sendAction('', { force: true, rewriteOf: latestNarrationId });
      } else {
        await loadMessages();
      }
    } catch (error) {
      alert('修正失败：' + error.message);
    } finally {
      $('saveRewrite').textContent = '保存并重写';
      $('saveRewrite').disabled = false;
    }
  });

  async function createBranch(upTo) {
    const upToId = Number(upTo) || 0;
    const payload = upToId > 0
      ? { up_to_message_id: upToId, title: (session.title || '剧情') + ' · 分支' }
      : {};

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/fork',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }
      );

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || '创建分支失败');
      }

      location.href = '/theater-play.html?session=' + data.session.id;
    } catch (error) {
      alert('创建分支失败：' + error.message);
    }
  }

  // 从以前的进度开分支：先拉一份步骤列表，点哪一步就从哪一步开
  async function openHistoryBranch() {
    const list = $('historyBranchList');
    const status = $('historyBranchStatus');

    list.textContent = '正在加载…';
    status.textContent = '';
    status.classList.remove('error');
    status.hidden = true;

    openSheet('historyBranchSheet');

    let steps = [];

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId + '/history?limit=40'
      );

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(data.error || '加载不了历史进度');
      }

      steps = Array.isArray(data.steps) ? data.steps : [];
    } catch (error) {
      list.textContent = '';
      status.classList.add('error');
      status.hidden = false;
      status.textContent = '加载失败：' + error.message;
      return;
    }

    if (!steps.length) {
      list.textContent = '还没有可以开分支的进度。';
      return;
    }

    list.innerHTML = '';

    steps
      .slice()
      .reverse()
      .forEach((step) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'history-step';
        row.dataset.branchUpTo = String(
          Number(step.options_id) || Number(step.narration_id) || 0
        );

        const title = document.createElement('div');
        title.className = 'history-step-title';
        title.textContent = '第 ' + (Number(step.index) + 1) + ' 步';

        const preview = document.createElement('div');
        preview.className = 'history-step-sub';
        preview.textContent = step.preview || '（这一段没有预览文字）';

        row.appendChild(title);
        row.appendChild(preview);
        list.appendChild(row);
      });
  }

  async function deleteCurrentSession() {
    if (!confirm('确定删除当前剧情？删了就找不回来了。')) return;

    try {
      const response = await fetch(
        '/api/theater/sessions/' + sessionId,
        { method: 'DELETE' }
      );

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || '删除失败');
      }

      location.href = '/theater.html';
    } catch (error) {
      alert('删除失败：' + error.message);
    }
  }

  $('saveDirection').addEventListener('click', () => {
    setDirection($('directionText').value.trim());
    closeSheets();
    renderStory();
  });

  $('branchSessionBtn').addEventListener('click', createBranch);
  $('deleteSessionBtn').addEventListener('click', deleteCurrentSession);

  $('chaptersContent').addEventListener('click', async (event) => {
    if (event.target.id === 'chapterBranchBtn') {
      createBranch();
      return;
    }

    if (event.target.id === 'chapterPrevBranchBtn') {
      openHistoryBranch();
      return;
    }

    const openRow = event.target.closest('[data-open-session]');
    if (openRow) {
      location.href = '/theater-play.html?session=' + openRow.dataset.openSession;
      return;
    }

    const delRow = event.target.closest('[data-del-session]');
    if (delRow) {
      if (!confirm('确定删除这个剧情？')) return;

      try {
        const response = await fetch(
          '/api/theater/sessions/' + delRow.dataset.delSession,
          { method: 'DELETE' }
        );
        const data = await response.json();

        if (!response.ok) {
          throw new Error(data.error || '删除失败');
        }

        await renderChapters();
      } catch (error) {
        alert('删除失败：' + error.message);
      }
    }
  });

  $('historyBranchList').addEventListener('click', (event) => {
    const row = event.target.closest('[data-branch-up-to]');
    if (!row) return;

    const upTo = Number(row.dataset.branchUpTo);
    if (!upTo) return;

    createBranch(upTo);
  });

  document.querySelectorAll('[data-panel]').forEach((button) => {
    button.addEventListener('click', () => {
      const panel = button.dataset.panel;

      if (panel === 'memory') {
        openSheet('memorySheet');
        loadMemories();
        return;
      }

      openSheet(panel + 'Sheet');

      if (panel === 'album') {
        renderAlbum();
      }

      if (panel === 'correct') {
        loadCorrectRefs();
      }
    });
  });

  // 右上角的「⋯」打开「更多」
  $('moreBtn').addEventListener('click', () => {
    openSheet('moreSheet');
    renderFabPick();
    renderMetaSwitch();
  });

  // 旁白下面的用量 / 世界书命中：跟聊天页共用同一个开关
  const SHOW_META_KEY = 'nocturne-show-meta';

  function renderMetaSwitch() {
    let on = false;
    try {
      on = localStorage.getItem(SHOW_META_KEY) === '1';
    } catch (e) {
      on = false;
    }

    document.querySelectorAll('[data-show-meta]').forEach((button) => {
      button.classList.toggle('on', (button.dataset.showMeta === '1') === on);
    });
  }

  document.querySelectorAll('[data-show-meta]').forEach((button) => {
    button.addEventListener('click', () => {
      const on = button.dataset.showMeta === '1';

      try {
        localStorage.setItem(SHOW_META_KEY, on ? '1' : '0');
      } catch (e) {
        // 存不下也不影响本次
      }

      renderMetaSwitch();
      renderStory();
    });
  });

  // 这个剧场用哪些世界书条目
  $('worldbookBtn').addEventListener('click', () => {
    openSheet('worldbookSheet');
    loadWorldbookChoices();
  });

  async function loadWorldbookChoices() {
    const list = $('worldbookList');
    if (!list) return;

    list.textContent = '读取中…';

    try {
      const response = await fetch('/api/theater/sessions/' + sessionId + '/worldbook');
      const data = await response.json().catch(() => ({}));

      if (!response.ok) throw new Error(data.error || '读取失败');

      const entries = Array.isArray(data.entries) ? data.entries : [];
      const selected = Array.isArray(data.selected) ? data.selected : [];

      list.innerHTML = '';

      if (!entries.length) {
        list.textContent = '这个世界的世界书里还没有条目。';
        return;
      }

      entries.forEach((entry) => {
        const row = document.createElement('label');
        row.className = 'worldbook-row';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = String(entry.id);
        checkbox.checked = selected.includes(Number(entry.id));

        const text = document.createElement('span');
        text.className = 'worldbook-title';
        text.textContent = entry.title + (Number(entry.enabled) === 1 ? '' : '（已停用）');

        row.appendChild(checkbox);
        row.appendChild(text);
        list.appendChild(row);
      });
    } catch (error) {
      list.textContent = '读取失败：' + error.message;
    }
  }

  $('worldbookSave').addEventListener('click', async () => {
    const ids = [];

    document.querySelectorAll('#worldbookList .worldbook-row input:checked').forEach((input) => {
      ids.push(Number(input.value));
    });

    try {
      const response = await fetch('/api/theater/sessions/' + sessionId + '/worldbook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids })
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok) throw new Error(data.error || '保存失败');

      closeSheets();
      alert(ids.length ? '已保存：这个剧场只用你勾的 ' + ids.length + ' 条' : '已保存：全部条目都可用');
    } catch (error) {
      alert('保存失败：' + error.message);
    }
  });

  // ---- 剧场记忆 ----
  async function loadMemories() {
    const list = $('memoryList');
    if (!list) return;

    list.textContent = '读取中…';

    try {
      const response = await fetch('/api/theater/sessions/' + sessionId + '/memories');
      const data = await response.json();
      const rows = (data && data.memories) || [];

      list.textContent = '';

      if (!rows.length) {
        list.textContent = '还没有记忆。写下想一直记住的事。';
        return;
      }

      rows.forEach((row) => {
        const box = document.createElement('div');
        box.className = 'memory-row';

        const text = document.createElement('span');
        text.className = 'memory-text';
        text.textContent = row.content;

        const del = document.createElement('button');
        del.className = 'memory-del';
        del.type = 'button';
        del.textContent = '删';
        del.dataset.memoryDel = String(row.id);

        box.appendChild(text);
        box.appendChild(del);
        list.appendChild(box);
      });
    } catch (error) {
      list.textContent = '读取失败：' + error.message;
    }
  }

  $('memoryBtn').addEventListener('click', () => {
    openSheet('memorySheet');
    loadMemories();
  });

  $('memoryAdd').addEventListener('click', async () => {
    const input = $('memoryInput');
    const content = input.value.trim();

    if (!content) {
      input.focus();
      return;
    }

    try {
      const response = await fetch('/api/theater/sessions/' + sessionId + '/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content })
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) throw new Error(data.error || '保存失败');

      input.value = '';
      loadMemories();
    } catch (error) {
      alert('保存失败：' + error.message);
    }
  });

  $('memoryList').addEventListener('click', async (event) => {
    const del = event.target.closest('[data-memory-del]');
    if (!del) return;

    if (!confirm('删掉这条记忆？')) return;

    try {
      const response = await fetch('/api/theater/memories/' + del.dataset.memoryDel, {
        method: 'DELETE'
      });

      if (!response.ok) throw new Error('删除失败');

      loadMemories();
    } catch (error) {
      alert(error.message);
    }
  });

  // ---- 检索记录 ----
  let searchTimer = null;

  async function runSearch() {
    const list = $('searchList');
    const keyword = $('searchInput').value.trim();

    if (!keyword) {
      list.textContent = '';
      return;
    }

    list.textContent = '搜寻中…';

    try {
      const response = await fetch('/api/theater/sessions/' + sessionId + '/search?q=' + encodeURIComponent(keyword));
      const data = await response.json();
      const rows = (data && data.results) || [];

      list.textContent = '';

      if (!rows.length) {
        list.textContent = '没找到相关的剧情。';
        return;
      }

      const roleLabel = { user: '我的行动', narration: '旁白', character: '角色' };

      rows.forEach((row) => {
        const button = document.createElement('button');
        button.className = 'search-row';
        button.type = 'button';
        button.dataset.searchGo = String(row.id);
        button.dataset.searchRole = String(row.role || '');

        const role = document.createElement('span');
        role.className = 'search-role';
        role.textContent = roleLabel[row.role] || row.role;

        const body = document.createElement('span');
        const plain = String(row.content || '').replace(/\s+/g, ' ').trim();
        body.textContent = plain.length > 90 ? plain.slice(0, 90) + '…' : plain;

        button.appendChild(role);
        button.appendChild(body);
        list.appendChild(button);
      });
    } catch (error) {
      list.textContent = '搜索失败：' + error.message;
    }
  }

  $('searchBtn').addEventListener('click', () => {
    openSheet('searchSheet');
    $('searchInput').focus();
  });

  $('searchInput').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 300);
  });

  $('searchList').addEventListener('click', (event) => {
    const row = event.target.closest('[data-search-go]');
    if (!row) return;

    const id = row.dataset.searchGo;
    const role = row.dataset.searchRole || '';

    // 旁白和角色是 narrationRow，用户行动是 userRow，各自有标记
    let target = null;

    if (role === 'user') {
      target = document.querySelector('[data-user-row="' + id + '"]');
    } else {
      target = document.querySelector('[data-narration-row="' + id + '"]');
    }

    closeSheets();

    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center', inline: 'nearest' });
      target.classList.add('flash');
      setTimeout(() => target.classList.remove('flash'), 1200);
    }
  });

  // 「更多」里当前选中的那颗右下角按钮
  async function renderFabPick() {
    let action = 'dice';

    try {
      const response = await fetch('/api/settings/ui');
      const data = await response.json();
      action = (data && data.settings && data.settings.theater_fab) || 'dice';
    } catch (error) {}

    document.querySelectorAll('[data-fab-pick]').forEach((item) => {
      item.classList.toggle('on', item.dataset.fabPick === action);
    });
  }

  document.querySelectorAll('[data-close]').forEach((button) => {
    button.addEventListener('click', closeSheets);
  });

  $('sheetBackdrop').addEventListener('click', closeSheets);

  loadAll().catch((error) => {
    showStoryError(error && error.message, loadAll);
  });
})();
