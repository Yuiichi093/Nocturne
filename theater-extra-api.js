module.exports = function (app, db) {
  function cleanText(value) {
    return String(value ?? '').trim();
  }

  function rollDice(formula) {
    const text = String(formula || '1d20').trim().toLowerCase();
    const match = text.match(/^(\d*)d(\d+)([+-]\d+)?$/i);

    if (!match) {
      throw new Error('投掷格式不对，例如 1d20、2d6+3');
    }

    const count = Math.min(Math.max(Number(match[1] || 1), 1), 20);
    const sides = Math.min(Math.max(Number(match[2] || 20), 2), 1000);
    const modifier = Number(match[3] || 0);

    const rolls = [];

    for (let i = 0; i < count; i += 1) {
      rolls.push(Math.floor(Math.random() * sides) + 1);
    }

    const sum = rolls.reduce((total, value) => total + value, 0);
    const total = sum + modifier;

    return {
      formula: text,
      count,
      sides,
      modifier,
      rolls,
      subtotal: sum,
      total
    };
  }

  app.post('/api/theater/sessions/:id/dice', (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const formula = cleanText(req.body && req.body.formula) || '1d20';

    let result;

    try {
      result = rollDice(formula);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }

    const modifierText = result.modifier === 0
      ? ''
      : result.modifier > 0
        ? ' + ' + result.modifier
        : ' - ' + Math.abs(result.modifier);

    const content = '投掷 ' + result.formula + '：' +
      result.rolls.join(' + ') + modifierText +
      ' = ' + result.total;

    const meta = {
      type: 'dice',
      formula: result.formula,
      count: result.count,
      sides: result.sides,
      modifier: result.modifier,
      rolls: result.rolls,
      subtotal: result.subtotal,
      total: result.total
    };

    const insert = db.prepare(`
      INSERT INTO theater_messages
        (session_id, role, content, meta_json)
      VALUES (?, 'dice', ?, ?)
    `).run(session.id, content, JSON.stringify(meta));

    db.prepare(`
      UPDATE theater_sessions
      SET updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(session.id);

    const message = db.prepare('SELECT * FROM theater_messages WHERE id = ?')
      .get(Number(insert.lastInsertRowid));

    res.json({
      ok: true,
      result,
      message
    });
  });

  app.get('/api/theater/sessions/:id/corrections', (req, res) => {
    const rows = db.prepare(`
      SELECT * FROM theater_corrections
      WHERE session_id = ?
      ORDER BY id DESC
    `).all(req.params.id);

    res.json(rows);
  });

  app.post('/api/theater/sessions/:id/corrections', (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const content = cleanText(req.body && req.body.content);

    if (!content) {
      return res.status(400).json({ error: '修正内容不能为空' });
    }

    const insert = db.prepare(`
      INSERT INTO theater_corrections
        (session_id, content, active)
      VALUES (?, ?, 1)
    `).run(session.id, content);

    const correction = db.prepare('SELECT * FROM theater_corrections WHERE id = ?')
      .get(Number(insert.lastInsertRowid));

    res.json({ ok: true, correction });
  });

  app.post('/api/theater/sessions/:id/rewrite', (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const content = cleanText(req.body && req.body.content);

    if (!content) {
      return res.status(400).json({ error: '修正内容不能为空' });
    }

    // 她挑的「顺便读一下」的旧剧情：narration id 数组，存成 JSON
    let refs = [];

    if (Array.isArray(req.body && req.body.refs)) {
      refs = req.body.refs
        .map((item) => Number(item))
        .filter((item) => item > 0);
    }

    db.prepare(`
      INSERT INTO theater_corrections
        (session_id, content, active, refs_json)
      VALUES (?, ?, 1, ?)
    `).run(session.id, content, refs.length ? JSON.stringify(refs) : '');

    // 修正后也不删旧的旁白和选项，旧版本留在记录里能翻回去看。
    // 只要还有内容就触发一次重新生成。
    const hasStory = db.prepare(`
      SELECT id FROM theater_messages
      WHERE session_id = ? AND role IN ('narration', 'options')
      LIMIT 1
    `).get(session.id);

    res.json({
      ok: true,
      correction: content,
      deleted_options: 0,
      deleted_narration: 0,
      needs_next: Boolean(hasStory)
    });
  });
};
