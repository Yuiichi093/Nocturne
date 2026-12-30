// 用量账本：每次调模型的 token 和估算花费（今天 / 最近 7 天 / 最近 30 天）
// 路由：GET /api/usage/summary?days=1|7|30、GET /api/usage/logs?limit=20
module.exports = function (app, db) {
  // 默认单价按 DeepSeek V3.2 标价：每百万 token 多少元
  const DEFAULT_PRICE = { input: 2, output: 3, cache_hit: 0.2 };

  const PRICE_KEYS = {
    input: 'usage_price_input',
    output: 'usage_price_output',
    cache_hit: 'usage_price_cache'
  };

  const DAY_CHOICES = [1, 7, 30];

  function readPrice() {
    const rows = db.prepare(`
      SELECT key, value FROM app_settings
      WHERE key IN ('usage_price_input', 'usage_price_output', 'usage_price_cache')
    `).all();

    const saved = {};

    for (const row of rows) {
      saved[row.key] = String(row.value == null ? '' : row.value).trim();
    }

    const pick = (key, fallback) => {
      const value = Number(saved[key]);
      return Number.isFinite(value) && value >= 0 ? value : fallback;
    };

    // 允许在 app_settings 里覆盖单价（每百万 token 元数），脏值回默认
    return {
      input: pick(PRICE_KEYS.input, DEFAULT_PRICE.input),
      output: pick(PRICE_KEYS.output, DEFAULT_PRICE.output),
      cache_hit: pick(PRICE_KEYS.cache_hit, DEFAULT_PRICE.cache_hit)
    };
  }

  // 输入分两档计价：缓存命中便宜，未命中按原价
  function costOf(price, inputTokens, outputTokens, cacheHitTokens) {
    const input = Math.max(0, Number(inputTokens) || 0);
    const output = Math.max(0, Number(outputTokens) || 0);
    const hit = Math.min(Math.max(0, Number(cacheHitTokens) || 0), input);
    const miss = Math.max(0, input - hit);

    const yuan =
      (miss * price.input + hit * price.cache_hit + output * price.output) / 1e6;

    // 金额是估算，留 4 位小数就够看
    return Number(yuan.toFixed(4));
  }

  // 一条账的钱：按次计费的行记了 cost_yuan，直接用；其他的按 token 算
  function rowCost(row, price) {
    if (row && row.cost_yuan !== null && row.cost_yuan !== undefined && row.cost_yuan !== '') {
      return Number(row.cost_yuan) || 0;
    }

    return costOf(
      price,
      Number(row && row.input_tokens) || 0,
      Number(row && row.output_tokens) || 0,
      Number(row && row.cache_hit_tokens) || 0
    );
  }

  // 本地自然日：今天是本地 00:00 起，7 天/30 天往前推
  function localDayStartSql(days) {
    const offset = '-' + Math.max(0, days - 1) + ' days';
    const row = db.prepare(`
      SELECT datetime('now', 'localtime', 'start of day', ?) AS start
    `).get(offset);

    return row && row.start;
  }

  function parseDays(req) {
    const query = req.query || {};

    if (String(query.today || '') === '1') return 1;

    const days = Number(query.days);

    return DAY_CHOICES.includes(days) ? days : 1;
  }

  function parseLimit(req) {
    const limit = Number((req.query || {}).limit);
    if (!Number.isFinite(limit) || limit <= 0) return 20;
    return Math.min(Math.floor(limit), 100);
  }

  app.get('/api/usage/summary', (req, res) => {
    const days = parseDays(req);
    const price = readPrice();
    const start = localDayStartSql(days);

    // 逐行算钱：按次计费的行带有 cost_yuan，token 计费的行按上面单价估。
    // 明细量很小（一个人一个月的调用量），直接全读出来按天/按来源聚合最准。
    const rows = db.prepare(`
      SELECT id, created_at, source, model, input_tokens, output_tokens,
             cache_hit_tokens, total_tokens, cost_yuan
      FROM usage_logs
      WHERE created_at >= ?
      ORDER BY id ASC
    `).all(start);

    const bucket = () => ({
      calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      cache_hit_tokens: 0,
      cost_yuan: 0
    });

    const total = bucket();
    const bySourceMap = new Map();
    const byDayMap = new Map();

    for (const row of rows) {
      const cost = rowCost(row, price);

      const add = (target) => {
        target.calls += 1;
        target.input_tokens += Number(row.input_tokens) || 0;
        target.output_tokens += Number(row.output_tokens) || 0;
        target.total_tokens += Number(row.total_tokens) || 0;
        target.cache_hit_tokens += Number(row.cache_hit_tokens) || 0;
        target.cost_yuan += cost;
      };

      add(total);

      const source = String(row.source || 'chat');
      if (!bySourceMap.has(source)) bySourceMap.set(source, bucket());
      add(bySourceMap.get(source));

      const day = String(row.created_at || '').slice(0, 10);
      if (!byDayMap.has(day)) byDayMap.set(day, bucket());
      add(byDayMap.get(day));
    }

    const roundCost = (target) => {
      target.cost_yuan = Number((Number(target.cost_yuan) || 0).toFixed(4));
      return target;
    };

    const bySource = Array.from(bySourceMap.entries())
      .map(([source, v]) => roundCost({
        source,
        calls: v.calls,
        input_tokens: v.input_tokens,
        output_tokens: v.output_tokens,
        total_tokens: v.total_tokens,
        cost_yuan: v.cost_yuan
      }))
      .sort((a, b) => b.input_tokens - a.input_tokens);

    const byDay = Array.from(byDayMap.entries())
      .map(([day, v]) => roundCost({
        day,
        calls: v.calls,
        input_tokens: v.input_tokens,
        output_tokens: v.output_tokens,
        total_tokens: v.total_tokens,
        cost_yuan: v.cost_yuan
      }))
      .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));

    res.json({
      ok: true,
      days,
      total: roundCost({
        calls: total.calls,
        input_tokens: total.input_tokens,
        output_tokens: total.output_tokens,
        total_tokens: total.total_tokens,
        cache_hit_tokens: total.cache_hit_tokens,
        cost_yuan: total.cost_yuan
      }),
      by_source: bySource,
      by_day: byDay,
      price
    });
  });

  app.get('/api/usage/logs', (req, res) => {
    const price = readPrice();
    const limit = parseLimit(req);

    const rows = db.prepare(`
      SELECT
        id, created_at, source, model,
        input_tokens, output_tokens, cache_hit_tokens, total_tokens,
        character_id, character_name, cost_yuan
      FROM usage_logs
      ORDER BY id DESC
      LIMIT ?
    `).all(limit);

    res.json({
      ok: true,
      logs: rows.map((row) => ({
        id: Number(row.id),
        created_at: String(row.created_at || ''),
        source: String(row.source || 'chat'),
        model: String(row.model || ''),
        input_tokens: Number(row.input_tokens) || 0,
        output_tokens: Number(row.output_tokens) || 0,
        cache_hit_tokens: Number(row.cache_hit_tokens) || 0,
        total_tokens: Number(row.total_tokens) || 0,
        character_id: Number(row.character_id) || 0,
        character_name: String(row.character_name || ''),
        cost_yuan: rowCost(row, price)
      }))
    });
  });
};
