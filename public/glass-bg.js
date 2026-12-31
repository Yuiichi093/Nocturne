// 全站背景：所有页面共用一张图，上面压一层可调的雾。
// 设置存在 /api/settings/ui 的 app_bg / app_bg_dim 里。
// 图直接写在 body 的内联 style 里，不走 CSS 变量的层叠，省得被别的规则盖掉。
(function () {
  // 压暗 0 是合法值：只有缺失 / 非数字才回落到 30，别把 0 当「没填」
  function normalizeDim(dim) {
    var value = Number(dim);
    return isFinite(value) ? value : 30;
  }

  // 应用即记下。上传 / 清除 / 调压暗后马上跳去别的页面，
  // 那边第一帧就拿最新的图和压暗值，而不是上一次的缓存。
  function remember(bg, dim) {
    try {
      localStorage.setItem('nocturne-bg-cache', JSON.stringify({ bg: bg, dim: dim }));
    } catch (e) {}
  }

  // 把背景先铺到 <html> 上：body 还没解析出来时页面也有图，
  // 而且 html.app-bg-on 的毛玻璃规则从第一帧就生效，不会再闪一帧老样式。
  function applyRoot(bg, dim) {
    var root = document.documentElement;
    if (!root) return;
    dim = normalizeDim(dim);

    if (bg) {
      root.style.setProperty(
        'background-image',
        'linear-gradient(rgba(0,0,0,' + (dim / 100) + '), rgba(0,0,0,' + (dim / 100) + ')), url("' + bg + '")'
      );
      root.style.setProperty('background-size', 'cover');
      root.style.setProperty('background-position', 'center');
      root.style.setProperty('background-repeat', 'no-repeat');
      root.style.setProperty('background-attachment', 'fixed');
      root.classList.add('app-bg-on');
    } else {
      root.style.removeProperty('background-image');
      root.style.removeProperty('background-size');
      root.style.removeProperty('background-position');
      root.style.removeProperty('background-repeat');
      root.style.removeProperty('background-attachment');
      root.classList.remove('app-bg-on');
    }
  }

  function apply(bg, dim) {
    var body = document.body;

    dim = normalizeDim(dim);
    bg = bg || '';

    remember(bg, dim);
    if (window.__nocturneAppBg) {
      window.__nocturneAppBg.bg = bg;
      window.__nocturneAppBg.dim = dim;
    }

    if (!body) {
      applyRoot(bg, dim);
      return;
    }

    if (bg) {
      body.style.setProperty(
        'background-image',
        'linear-gradient(rgba(0,0,0,' + (dim / 100) + '), rgba(0,0,0,' + (dim / 100) + ')), url("' + bg + '")'
      );
      body.style.setProperty('background-size', 'cover, cover');
      body.style.setProperty('background-position', 'center, center');
      body.style.setProperty('background-repeat', 'no-repeat, no-repeat');
      body.style.setProperty('background-attachment', 'fixed, fixed');
      body.classList.add('app-bg-on');
    } else {
      body.style.removeProperty('background-image');
      body.style.removeProperty('background-size');
      body.style.removeProperty('background-position');
      body.style.removeProperty('background-repeat');
      body.style.removeProperty('background-attachment');
      body.classList.remove('app-bg-on');
    }

    applyRoot(bg, dim);
  }

  // 先挂上：剧场页等其它脚本在 load() 之前就会拿它恢复全站背景
  window.__nocturneAppBg = { bg: '', dim: 30, apply: apply };

  // 全站字体：中文和英文要分开说，不然中文全是默认黑体。
  // OPPO Serif SC 装在系统里但没登记进 fonts.xml，只能 local() 点名要它。
  var FONT_STACKS = {
    system: '',
    serif: '"App Serif CJK", "OPPO Serif SC", "OPPO_Serif_SC", "Noto Serif CJK SC", serif',
    'noto-serif': '"App Noto Serif CJK", "Noto Serif CJK SC", serif',
    'noto-sans': '"App Noto Sans CJK", "Noto Sans CJK SC", sans-serif',
    wenkai: '"App WenKai GB", "LXGW WenKai GB Lite", "Klee One", cursive',
    rounded: '"App WenYuan Rounded", "WenYuan Rounded SC", sans-serif',
    condensed: '"sans-serif-condensed", sans-serif-condensed, sans-serif',
    mono: 'monospace',
    casual: '"casual", cursive',
    'hand-cn': '"App Long Cang", "Long Cang", cursive'
  };

  // 把系统里的中文字体注册进来。它们大多没登记进 fonts.xml，写名字找不到，
  // 所以服务端直接从 /system/fonts 读出来发给我们（见 font-api.js）。
  // 字体加载失败（state=error）后 Chrome 会一直记着这次失败，
  // 所以失败时把 @font-face 整段删掉重建，顺便给地址加个戳重试一次。
  var cjkFontRetry = 0;

  function registerCjkFonts(force) {
    var existing = document.getElementById('app-font-cjk');

    if (existing) {
      if (!force) return;
      existing.parentNode.removeChild(existing);
    }

    var cjkRange = '';

    // 重试时给字体地址加 ?r=N，绕开浏览器对失败结果的记忆
    var bust = cjkFontRetry ? ('?r=' + cjkFontRetry) : '';

    var faces = [
      '@font-face { font-family: "App Serif CJK";' +
        ' src: local("OPPO Serif SC"), local("OPPO_Serif_SC"),' +
        ' url("/fonts/serif-cjk.ttf' + bust + '") format("truetype");' +
        ' font-display: swap;' + cjkRange + ' }',
      '@font-face { font-family: "App Noto Serif CJK";' +
        ' src: url("/fonts/cjk-serif.ttf' + bust + '") format("truetype");' +
        ' font-display: swap;' + cjkRange + ' }',
      '@font-face { font-family: "App Noto Sans CJK";' +
        ' src: url("/fonts/cjk-sans.ttf' + bust + '") format("truetype");' +
        ' font-display: swap;' + cjkRange + ' }',
      '@font-face { font-family: "App WenKai GB";' +
        ' src: url("/fonts/wenkai.ttf' + bust + '") format("truetype");' +
        ' font-display: swap;' + cjkRange + ' }',
      '@font-face { font-family: "App WenYuan Rounded";' +
        ' src: url("/fonts/wenyuan-rounded.otf' + bust + '");' +
        ' font-display: swap;' + cjkRange + ' }',
      '@font-face { font-family: "App Long Cang";' +
        ' src: url("/fonts/long-cang.ttf' + bust + '");' +
        ' font-display: swap;' + cjkRange + ' }'
    ];

    var style = document.createElement('style');
    style.id = 'app-font-cjk';
    style.textContent = faces.join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  registerCjkFonts();

  function applyFont(name) {
    var root = document.documentElement;
    var stack = FONT_STACKS[name];

    if (stack) {
      root.style.setProperty('--app-font', stack);
    } else {
      root.style.removeProperty('--app-font');
    }
    // 光换字体族在手机上看不太出差别，衬线体 / 等宽顺手调一下字距
    if (name === 'serif' || name === 'noto-serif') {
      root.style.setProperty('--app-font-tracking', '0.02em');
    } else if (name === 'mono') {
      root.style.setProperty('--app-font-tracking', '0.01em');
    } else {
      root.style.removeProperty('--app-font-tracking');
    }

    root.setAttribute('data-app-font', name || 'system');
    checkFont(name || 'system');
  }

  // 在首页那行小字里报一下字体加载情况，页面上能直接看到
  function checkFont(name) {
    var el = document.getElementById('appFontStatus');

    if (!el) return;
    if (name === 'system') {
      el.textContent = '';
      return;
    }

    var family = FONT_STACKS[name] || '';
    var m = family.match(/^"([^"]+)"/);
    el.textContent = '字体加载中…';

    if (!m || !document.fonts || !document.fonts.load) {
      el.textContent = '';
      return;
    }

    var familyName = m[1];

    // 中文和英文分开测：有些字体（手写/等宽/窄体）只有英文字形，
    // 拿中文去测会误报「没加载出来」，其实它确实加载了，只是没有中文。
    function probe() {
      return Promise.all([
        document.fonts.load('16px "' + familyName + '"', '中文测试')
          .then(function (rows) { return !!(rows && rows.length); })
          .catch(function () { return false; }),
        document.fonts.load('16px "' + familyName + '"', 'abc')
          .then(function (rows) { return !!(rows && rows.length); })
          .catch(function () { return false; })
      ]);
    }

    // 失败过一次的字体记录：Chrome 会把失败结果记住，不会自己重试，
    // 所以这里重建 @font-face（带个新地址）再试，最多一次。
    var retried = false;

    function attempt(result) {
      var hasCjk = result[0];
      var hasLatin = result[1];

      if (hasCjk) {
        el.textContent = '字体已加载（含中文）：' + familyName;
        return;
      }

      if (hasLatin) {
        el.textContent = '字体已加载，但这套没有中文字形：' + familyName;
        return;
      }

      // 失败：先把 @font-face 重建一遍（带新地址）再试一次
      if (!retried) {
        retried = true;
        cjkFontRetry += 1;
        registerCjkFonts(true);
        el.textContent = '字体加载失败，正在重试…';
        probe().then(attempt);
        return;
      }

      // 再翻一下 document.fonts，看这个族在不在、状态是什么，方便排查
      var detail = '';
      try {
        var faces = document.fonts ? Array.from(document.fonts) : [];
        var hit = faces.filter(function (face) {
          return face && face.family && face.family.indexOf(familyName.replace(/^"|"$/g, '')) >= 0;
        });
        if (!hit.length) {
          detail = '，@font-face 没注册';
        } else {
          detail = '，state=' + hit.map(function (face) {
            return face.status + (face.error ? '（' + face.error.name + '）' : '');
          }).join(',');
        }
      } catch (error) {
        detail = '，查状态失败';
      }

      el.textContent = '字体没加载出来（' + familyName + detail + '）';
    }

    probe().then(attempt);
  }

  // 字号和粗细：字号缩放走 --font-scale（全站字号都乘这个数），
  // 粗细用 text-stroke 往上加，手机上没有别的办法让字真的变粗。
  function applySize(percent) {
    var root = document.documentElement;
    var value = Number(percent);

    if (!isFinite(value) || value <= 0) value = 100;
    root.style.setProperty('--font-scale', String(value / 100));
    root.setAttribute('data-app-font-size', String(value));

    var slider = document.getElementById('appFontSize');
    if (slider) slider.value = String(value);
  }

  function applyWeight(step) {
    var root = document.documentElement;
    var value = Number(step);

    if (!isFinite(value) || value < 0) value = 0;
    if (value > 60) value = 60;

    // 0 就是不加粗，1 档 = 0.01px，最多 0.6px，再多字就糊了
    if (value > 0) {
      root.style.setProperty('--app-font-stroke', String(value / 100) + 'px');
    } else {
      root.style.removeProperty('--app-font-stroke');
    }
    root.setAttribute('data-app-font-weight', String(value));

    var slider = document.getElementById('appFontWeight');
    if (slider) slider.value = String(value);
  }

  // 本地缓存：进新页面时先从缓存把字体、字号、粗细铺上，
  // 不等 /api/settings/ui 回来，避免刚进剧场/切回首页时先闪一帧系统字体。
  function rememberType(settings) {
    try {
      localStorage.setItem('nocturne-type-cache', JSON.stringify({
        font: settings.app_font || 'system',
        size: settings.app_font_size,
        weight: settings.app_font_weight
      }));
    } catch (e) {}
  }

  function applyType(name, size, weight) {
    var root = document.documentElement;
    var font = name || 'system';
    var stack = FONT_STACKS[font] || '';

    if (stack) {
      root.style.setProperty('--app-font', stack);
    } else {
      root.style.removeProperty('--app-font');
    }

    if (font === 'serif' || font === 'noto-serif') {
      root.style.setProperty('--app-font-tracking', '0.02em');
    } else if (font === 'mono') {
      root.style.setProperty('--app-font-tracking', '0.01em');
    } else {
      root.style.removeProperty('--app-font-tracking');
    }
    root.setAttribute('data-app-font', font);

    var sizeValue = Number(size);
    if (!isFinite(sizeValue) || sizeValue <= 0) sizeValue = 100;
    root.style.setProperty('--font-scale', String(sizeValue / 100));
    root.setAttribute('data-app-font-size', String(sizeValue));

    var weightValue = Number(weight);
    if (!isFinite(weightValue) || weightValue < 0) weightValue = 0;
    if (weightValue > 60) weightValue = 60;
    if (weightValue > 0) {
      root.style.setProperty('--app-font-stroke', String(weightValue / 100) + 'px');
    } else {
      root.style.removeProperty('--app-font-stroke');
    }
    root.setAttribute('data-app-font-weight', String(weightValue));

    var fontSelect = document.getElementById('appFont');
    if (fontSelect && fontSelect.value !== font) fontSelect.value = font;
    var sizeSlider = document.getElementById('appFontSize');
    if (sizeSlider && Number(sizeSlider.value) !== sizeValue) {
      sizeSlider.value = String(sizeValue);
    }
    var weightSlider = document.getElementById('appFontWeight');
    if (weightSlider && Number(weightSlider.value) !== weightValue) {
      weightSlider.value = String(weightValue);
    }
  }

  function unfreezeType() {
    var root = document.documentElement;
    if (root.getAttribute('data-app-font-frozen') !== 'on') return;
    root.removeAttribute('data-app-font-frozen');
  }

  function waitForFontsAndUnfreeze() {
    var root = document.documentElement;
    if (root.getAttribute('data-app-font-frozen') !== 'on') return;
    var font = root.getAttribute('data-app-font') || '';
    if (font === 'system' || !document.fonts || !document.fonts.ready) {
      window.setTimeout(unfreezeType, 120);
      return;
    }
    var timer = window.setTimeout(unfreezeType, 1500);
    document.fonts.ready.then(function () {
      window.clearTimeout(timer);
      unfreezeType();
    }).catch(function () {
      window.clearTimeout(timer);
      unfreezeType();
    });
  }

  function applyCachedType() {
    try {
      var cached = JSON.parse(localStorage.getItem('nocturne-type-cache') || 'null');
      if (!cached) return;
      var root = document.documentElement;
      if (cached.font && cached.font !== 'system') {
        root.setAttribute('data-app-font-frozen', 'on');
      }
      applyType(cached.font, cached.size, cached.weight);
      if (cached.font && cached.font !== 'system') {
        waitForFontsAndUnfreeze();
      }
    } catch (e) {}
  }

  function load() {
    fetch('/api/settings/ui')
      .then(function (response) { return response.json(); })
      .then(function (data) {
        var settings = (data && data.settings) || {};
        var bg = settings.app_bg || '';
        var dim = normalizeDim(settings.app_bg_dim);
        rememberType(settings);
        // apply() 里会同步写缓存和 window.__nocturneAppBg，不用再重复一遍；
        // 剧场页由 theater-play.js 统一写 body 背景（可能盖着剧场图），
        // 这里只更新 html 层，别把剧场那张图冲掉
        if (document.documentElement.classList.contains('theater-bg-on')) {
          applyRoot(bg, dim);
        } else {
          apply(bg, dim);
        }
        applyType(settings.app_font, settings.app_font_size, settings.app_font_weight);
        var fontSelect = document.getElementById('appFont');
        if (fontSelect) fontSelect.value = settings.app_font || 'system';
      })
      .catch(function () {});
  }

  // 首页「全站背景」那组控件的交互
  function bindControls() {
    var pick = document.getElementById('appBgPick');
    var file = document.getElementById('appBgInput');
    var clear = document.getElementById('appBgClear');
    var dim = document.getElementById('appBgDim');
    var status = document.getElementById('appBgStatus');

    // 字体 / 字号 / 粗细控件只出现在首页，其它页面没有就跳过
    var sizeSlider = document.getElementById('appFontSize');
    if (sizeSlider) {
      sizeSlider.addEventListener('input', function () {
        applySize(sizeSlider.value);
      });
      sizeSlider.addEventListener('change', function () {
        applySize(sizeSlider.value);
        applyType(
          (document.getElementById('appFont') && document.getElementById('appFont').value) || 'system',
          sizeSlider.value,
          (document.getElementById('appFontWeight') && document.getElementById('appFontWeight').value) || 0
        );
        fetch('/api/settings/ui', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ app_font_size: Number(sizeSlider.value) })
        }).catch(function () {});
      });
    }

    var weightSlider = document.getElementById('appFontWeight');
    if (weightSlider) {
      weightSlider.addEventListener('input', function () {
        applyWeight(weightSlider.value);
      });
      weightSlider.addEventListener('change', function () {
        applyWeight(weightSlider.value);
        applyType(
          (document.getElementById('appFont') && document.getElementById('appFont').value) || 'system',
          (document.getElementById('appFontSize') && document.getElementById('appFontSize').value) || 100,
          weightSlider.value
        );
        fetch('/api/settings/ui', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ app_font_weight: Number(weightSlider.value) })
        }).catch(function () {});
      });
    }

    var fontSelect = document.getElementById('appFont');
    if (fontSelect) {
      fontSelect.addEventListener('change', function () {
        var name = fontSelect.value || 'system';
        applyFont(name);
        applyType(
          name,
          (document.getElementById('appFontSize') && document.getElementById('appFontSize').value) || 100,
          (document.getElementById('appFontWeight') && document.getElementById('appFontWeight').value) || 0
        );
        fetch('/api/settings/ui', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ app_font: name })
        }).catch(function () {});
      });
    }

    if (!pick || !file) return;

    function save(patch) {
      return fetch('/api/settings/ui', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
      }).then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          if (!response.ok) throw new Error(data.error || '保存失败');
          return data;
        });
      });
    }

    pick.addEventListener('click', function () {
      file.click();
    });

    file.addEventListener('change', function () {
      var chosen = file.files && file.files[0];

      if (!chosen) return;

      if (status) status.textContent = '上传中…';

      var form = new FormData();
      form.append('image', chosen);

      fetch('/api/upload', { method: 'POST', body: form })
        .then(function (response) {
          return response.json().catch(function () { return {}; }).then(function (data) {
            if (!response.ok) throw new Error(data.error || '上传失败');
            return data;
          });
        })
        .then(function (data) {
          return save({ app_bg: data.url }).then(function (saved) {
            var settings = (saved && saved.settings) || {};
            if (status) status.textContent = '换好了';
            apply(settings.app_bg || data.url, normalizeDim(settings.app_bg_dim));
          });
        })
        .catch(function (error) {
          if (status) status.textContent = '失败：' + (error && error.message);
        })
        .then(function () {
          file.value = '';
        });
    });

    if (clear) {
      clear.addEventListener('click', function () {
        save({ app_bg: '' })
          .then(function (saved) {
            var settings = (saved && saved.settings) || {};
            if (status) status.textContent = '已经换回纯色';
            apply('', normalizeDim(settings.app_bg_dim));
          })
          .catch(function (error) {
            if (status) status.textContent = '失败：' + (error && error.message);
          });
      });
    }

    if (dim) {
      dim.addEventListener('change', function () {
        var value = Number(dim.value);

        if (!isFinite(value)) value = 30;

        save({ app_bg_dim: value }).then(function () {
          var current = window.__nocturneAppBg || { bg: '' };
          apply(current.bg || '', value);
        }).catch(function () {});
      });
    }

    // 每次进页面把滑条和状态对齐一次
    fetch('/api/settings/ui')
      .then(function (response) { return response.json(); })
      .then(function (data) {
        var settings = (data && data.settings) || {};
        if (dim) dim.value = normalizeDim(settings.app_bg_dim);
        if (status) {
          status.textContent = settings.app_bg
            ? '正在用这张图铺满所有页面。'
            : '选一张图，所有页面都会透出来。';
        }
      })
      .catch(function () {});
  }

  // 身子一出现就先按上次记下的背景把 class 和背景图铺上——
  // 不能等 DOMContentLoaded：新页面第一帧会先按没有 app-bg-on 的老样式画出来，
  // 就那一下闪成「以前的样式」。用 mutation observer 抢在渲染前贴上。
  function applyCachedBg() {
    try {
      var cached = JSON.parse(localStorage.getItem('nocturne-bg-cache') || 'null');
      if (!cached) return;
      if (cached.bg) {
        apply(cached.bg, cached.dim);
      } else if (window.__nocturneAppBg) {
        window.__nocturneAppBg.dim = normalizeDim(cached.dim);
      }
    } catch (e) {}
  }

  // 不等 body：head 里一执行就先铺到 html 上，第一帧就带图、带毛玻璃规则；
  // body 出现后再补一次内联背景。
  function earlyApply() {
    applyCachedType();
    applyCachedBg();

    if (document.body) return;

    var observer = new MutationObserver(function () {
      if (document.body) {
        observer.disconnect();
        applyCachedBg();
      }
    });

    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  earlyApply();

  function start() {
    applyCachedBg();
    load();
    bindControls();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
