// 全站背景：所有页面共用一张图，上面压一层可调的雾。
// 设置存在 /api/settings/ui 的 app_bg / app_bg_dim 里。
// 图直接写在 body 的内联 style 里，不走 CSS 变量的层叠，省得被别的规则盖掉。
(function () {
  function apply(bg, dim) {
    var body = document.body;
    var root = document.documentElement;

    if (!body) return;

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
      root.style.setProperty('background', 'transparent');
      root.classList.add('app-bg-on');
    } else {
      body.style.removeProperty('background-image');
      body.style.removeProperty('background-size');
      body.style.removeProperty('background-position');
      body.style.removeProperty('background-repeat');
      body.style.removeProperty('background-attachment');
      body.classList.remove('app-bg-on');
      root.style.removeProperty('background');
      root.classList.remove('app-bg-on');
    }
  }

  // 全站字体：每个名字对应一段字体栈，空就是系统默认
  // 全站字体：用系统里真有的字体族，不然都回退成同一个黑体，看起来一模一样
  var FONT_STACKS = {
    system: '',
    serif: 'serif',
    condensed: '"sans-serif-condensed", sans-serif-condensed, sans-serif',
    mono: 'monospace',
    casual: '"casual", cursive'
  };

  // 每种字体的额外手感：衬线体字重轻一点，等宽加一点字距
  var FONT_TWEAKS = {
    system: {},
    serif: { 'font-weight': '400', 'letter-spacing': '0.01em' },
    condensed: { 'letter-spacing': '0.02em' },
    mono: { 'letter-spacing': '0.01em' },
    casual: { 'letter-spacing': '0.01em' }
  };

function applyFont(name) {
    var root = document.documentElement;
    var stack = FONT_STACKS[name];

    if (stack) {
      root.style.setProperty('--app-font', stack);
    } else {
      root.style.removeProperty('--app-font');
    }
    // 光换字体族在手机上看不太出差别，衬线体 / 等宽顺手调一下字距
    if (name === 'serif') {
      root.style.setProperty('--app-font-tracking', '0.02em');
    } else if (name === 'mono') {
      root.style.setProperty('--app-font-tracking', '0.01em');
    } else {
      root.style.removeProperty('--app-font-tracking');
    }

    root.setAttribute('data-app-font', name || 'system');
  }

  function load() {
    fetch('/api/settings/ui')
      .then(function (response) { return response.json(); })
      .then(function (data) {
        var settings = (data && data.settings) || {};
        var bg = settings.app_bg || '';
        var dim = Number(settings.app_bg_dim);
        if (!isFinite(dim)) dim = 30;
        apply(bg, dim);
        applyFont(settings.app_font || 'system');
        window.__nocturneAppBg = { bg: bg, dim: dim, apply: apply };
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

    // 字体控件只出现在首页，其它页面没有就跳过
    var fontSelect = document.getElementById('appFont');
    if (fontSelect) {
      fontSelect.addEventListener('change', function () {
        var name = fontSelect.value || 'system';
        applyFont(name);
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
            apply(settings.app_bg || data.url, Number(settings.app_bg_dim) || 30);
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
            apply('', Number(settings.app_bg_dim) || 30);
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
          if (window.__nocturneAppBg) window.__nocturneAppBg.dim = value;
        }).catch(function () {});
      });
    }

    // 每次进页面把滑条和状态对齐一次
    fetch('/api/settings/ui')
      .then(function (response) { return response.json(); })
      .then(function (data) {
        var settings = (data && data.settings) || {};
        if (dim) dim.value = Number(settings.app_bg_dim) || 30;
        if (status) {
          status.textContent = settings.app_bg
            ? '正在用这张图铺满所有页面。'
            : '选一张图，所有页面都会透出来。';
        }
      })
      .catch(function () {});
  }

  function start() {
    load();
    bindControls();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
