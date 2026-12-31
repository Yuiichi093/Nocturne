(function () {
  var WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  function two(value) {
    return value < 10 ? '0' + value : String(value);
  }

  function updateClock() {
    const clock = document.getElementById('clock');
    const date = document.getElementById('date');

    if (!clock || !date) return;

    const now = new Date();

    // 24 小时制，手动补零，避免不同系统 locale 把 00:05 显示成 24:05 或 12 小时制。
    clock.textContent = two(now.getHours()) + ':' + two(now.getMinutes());
    // 和 App 里其它日期同一套：MM-DD 周X。
    date.textContent = two(now.getMonth() + 1) + '-' + two(now.getDate()) + ' ' +
      WEEKDAYS[now.getDay()];
  }

  updateClock();

  setInterval(updateClock, 1000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) updateClock();
  });
})();
