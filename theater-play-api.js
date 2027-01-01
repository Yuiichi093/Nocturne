const { getActiveWorldId } = require('./worlds');
const { getWorldbookContext } = require('./worldbook');
const { getCalendarContext } = require('./calendar-context');
const { callModel, requestChat, getTaskModelRow } = require('./llm');

module.exports = function (app, db) {
  function cleanText(value) {
    return String(value ?? '').trim();
  }

  function parseMessageMeta(raw) {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(String(raw));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
      return null;
    }
  }

  // 剧场的世界书勾选用 JSON 数组存在 worldbook_ids 列里；空 / 坏了都当「不限制」
  function parseWorldbookIds(raw) {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(String(raw));
      if (!Array.isArray(parsed)) return null;
      const ids = parsed.map((item) => Number(item)).filter((item) => item > 0);
      return ids.length ? ids : null;
    } catch (error) {
      return null;
    }
  }

  // 模型有时会把推理/创作说明写进正文，例如：
  // （注意：这里出现的人是砂金。接下来可以给用户选项去反应。）
  // 这些不是剧情，必须清掉。
  function stripMetaNotes(text) {
    const metaWord = /(注意|提示|备注|说明|PS|P\.S)/;
    const lines = String(text || '').split(/\n+/);

    const kept = lines.filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return true;
      if (/^[（(【\[]/.test(trimmed) && /[）)】\]]$/.test(trimmed)) {
        if (metaWord.test(trimmed)) return false;
      }
      return true;
    });

    return kept.join('\n')
      .replace(/[（(][^（）()]{0,60}?(注意|提示|备注|说明)[^（）()]{0,60}?[）)]/g, '')
      // 去掉混进正文的格式标记
      .replace(/^\s*(【\s*(?:旁白|对白)\s*】\s*[:：]?\s*)+/, '')
      .replace(/^【\s*(?:旁白|对白|选项)\s*】\s*$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function safeJsonParse(text, fallback) {
    try {
      return JSON.parse(text);
    } catch (e) {
      return fallback;
    }
  }

  // ---------- 省钱：剧情记忆档位 ----------
  // 一步剧场最贵的是「把全部历史 + 全员角色卡 + 世界书再发一遍」，
  // 所以这里只压缩老的、最近几步原样保留，观感不变但输入小很多。
  const THEATER_CONTEXT_LIMITS = [12, 20, 40];
  const THEATER_CONTEXT_DEFAULT = 20;
  const LEAN_KEEP_RECENT = 8;
  const LEAN_OLD_CONTENT_CHARS = 160;
  const CAST_MAX_CHARS = 120;
  const CAST_MAX_COUNT = 8;
  const WORLDBOOK_MAX_CHARS = 1200;

  // 读 app_settings 里的两个键：真实 key 是 ui_ 前缀（设置界面写的），
  // 兼容不带前缀的写法；脏值一律回默认（精简开、带 20 步）。
  function readTheaterCostSettings() {
    const rows = db.prepare(`
      SELECT key, value FROM app_settings
      WHERE key IN (
        'ui_theater_lean', 'ui_theater_context_limit',
        'theater_lean', 'theater_context_limit'
      )
    `).all();

    const saved = {};

    for (const row of rows) {
      saved[row.key] = String(row.value == null ? '' : row.value).trim();
    }

    const leanRaw = saved.ui_theater_lean !== undefined
      ? saved.ui_theater_lean
      : saved.theater_lean;
    const limitRaw = saved.ui_theater_context_limit !== undefined
      ? saved.ui_theater_context_limit
      : saved.theater_context_limit;
    const limit = Number(limitRaw);

    return {
      lean: leanRaw === '0' || leanRaw === '1' ? leanRaw : '1',
      contextLimit: THEATER_CONTEXT_LIMITS.indexOf(limit) >= 0
        ? limit
        : THEATER_CONTEXT_DEFAULT
    };
  }

  // 哪些历史条目算「剧情」：选项（options）不进提示词，插画（narrator）本来
  // 就只截 200 字、也不占「最近 8 条」的名额，只压缩真正的长剧情。
  function historyToPrompt(row) {
    return row.role === 'user' ||
      row.role === 'narration' ||
      row.role === 'character' ||
      row.role === 'dice';
  }

  // 老剧情只留开头 160 字（够模型知道发生过什么），尾巴用「…（略）」标出来
  function leanHistoryContent(content) {
    const text = String(content == null ? '' : content);

    if (text.length <= LEAN_OLD_CONTENT_CHARS) return text;

    return text.slice(0, LEAN_OLD_CONTENT_CHARS) + '…（略）';
  }

  // 世界书按总字数封顶，截断时补省略号
  function trimWorldbook(text, maxChars) {
    const value = String(text == null ? '' : text);

    if (value.length <= maxChars) return value;

    return value.slice(0, maxChars) + '…';
  }

  function buildChatUrl(baseUrl) {
    const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (clean.endsWith('/chat/completions')) return clean;
    return clean + '/chat/completions';
  }

  function parseOptionLines(text) {
    return String(text || '')
      .split(/\n+/)
      .map((line) => line.trim())
      .filter((line) => /^[A-DＡ-Ｄ][.、:：\)]\s*/.test(line))
      .map((line) => line.replace(/^[A-DＡ-Ｄ][.、:：\)]\s*/, '').trim())
      .filter(Boolean);
  }

  function parseTheaterJson(text) {
    const raw = String(text || '').trim();
    const fallbackOptions = ['继续观察', '开口询问', '暂时离开', '做点别的'];

    // 1. 先尝试 JSON
    let jsonText = raw;
    const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) jsonText = fence[1].trim();

    const first = jsonText.indexOf('{');
    const last = jsonText.lastIndexOf('}');

    if (first >= 0 && last > first) {
      try {
        const data = JSON.parse(jsonText.slice(first, last + 1));
        const narration = cleanText(data.narration || data.text || '');
        const options = Array.isArray(data.options)
          ? data.options.map((item) => cleanText(item)).filter(Boolean).slice(0, 6)
          : [];

        if (narration || options.length) {
          return {
            narration: stripMetaNotes(narration || raw),
            options
          };
        }
      } catch (e) {}
    }

    // 2. 再尝试【旁白】/【选项】格式
    let narration = raw;
    let optionBlock = '';

    const narrationMatch = raw.match(/【旁白】\s*([\s\S]*?)(?=【选项】|$)/);
    const optionsMatch = raw.match(/【选项】\s*([\s\S]*)/);

    if (narrationMatch) narration = narrationMatch[1].trim();
    if (optionsMatch) optionBlock = optionsMatch[1];

    let options = parseOptionLines(optionBlock);

    // 3. 最后尝试从全文里找 A/B/C/D 行
    if (!options.length) {
      options = parseOptionLines(raw);
    }

    if (options.length) {
      return {
        narration: stripMetaNotes(narration || raw),
        options: options.slice(0, 6)
      };
    }

    // 走到这里说明既不是 JSON 也解析不出选项。
    // 如果原文看着就是一段没合上的 JSON，宁可报错重试，
    // 也不能把 `{"narration": ...` 这种半截东西写进剧情。
    if (raw.trim().startsWith('{') || raw.includes('"narration"')) {
      throw new Error('模型返回的 JSON 不完整，请重试');
    }

    return {
      narration: stripMetaNotes(raw),
      options: []
    };
  }


  // ---------- 剧场插画 ----------

  // 生图请求是回去打自己进程里的 /api/generate-image，
  // 端口必须和 server.js 的 listening 端口一致。
  function localPort() {
    return Number(process.env.PORT) || 8787;
  }

  function imageModelRow(id) {
    if (id) {
      return db.prepare('SELECT * FROM model_profiles WHERE id = ?').get(id);
    }

    return db.prepare(`
      SELECT * FROM model_profiles
      WHERE is_image = 1
      ORDER BY is_default DESC, id DESC
      LIMIT 1
    `).get();
  }

  // 写画面描述要的是文本模型，别挑到生图模型头上；
  // 可以在模型页单独指定「剧场生图描述」用哪个，没指定就跟随默认
  function textModelRow() {
    return getTaskModelRow('theater_prompt');
  }

  // 模型经常把解释、引号、前缀一起吐出来，这里只留干净的一行画面描述
  function cleanImagePrompt(text) {
    const raw = String(text || '').trim();

    const withoutFence = raw.replace(/```[a-zA-Z]*/g, '').replace(/```/g, '');

    const firstLine = withoutFence
      .split(/\n+/)
      .map((line) => line.trim())
      .filter(Boolean)[0] || '';

    return firstLine
      .replace(/^(画面描述|插画描述|场景描述|画面|描述)\s*[:：]\s*/, '')
      .replace(/^[「『"'【\s]+/, '')
      .replace(/[」』"'】\s]+$/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300);
  }

  // 只取剧情消息，选项那行不是剧情
  function recentSceneRows(sessionId, limit) {
    return db.prepare(`
      SELECT role, content, image_url
      FROM theater_messages
      WHERE session_id = ? AND role <> 'options'
      ORDER BY id DESC
      LIMIT ?
    `).all(sessionId, Number(limit) || 10).reverse();
  }

  // 兜底：模型怎么都写不出描述时，直接拿最近几段剧情的文字拼一段当描述。
  // 剧情本身就是画面描写，够模型画一张了，总比直接报错让她画不成强。
  function fallbackImagePrompt(session) {
    const rows = recentSceneRows(session.id, 8);

    const parts = rows.map((row) => {
      if (row.role === 'dice') return '';
      if (row.role === 'narrator') return '';
      return String(row.content || '')
        .replace(/\s+/g, ' ')
        .replace(/[「」“”"]/g, '')
        .trim();
    }).filter((line) => line.length >= 8);

    if (!parts.length) return '';

    const text = parts.slice(-3).join('；');
    return text.slice(0, 300);
  }

  // 她写的中文画面描述不直接丢给生图模型：交给文本模型翻成英文标签/句子，
  // 不成功就返回原句，让后面的生图接口再兜一层
  async function translateScenePrompt(prompt, nameMap) {
    translateScenePrompt.lastOk = false;
    const result = await translateScenePromptInner(prompt, nameMap);
    translateScenePrompt.lastOk = result.ok;
    return result.text;
  }

  async function translateScenePromptInner(prompt, nameMap) {
    const text = cleanText(prompt);

    if (!text || !/[\u4e00-\u9fff]/.test(text)) return { text: text, ok: true };

    const modelRow = textModelRow();

    if (!modelRow) return { text: text, ok: false };

    // 提示词里写的是中文名（「花雪一」），翻译后要保住名字里的中文或固定英文写法，
    // 不然翻丢了就认不出这是谁、参考图也配不上
    const keepNames = Array.isArray(nameMap)
      ? nameMap.filter((name) => cleanText(name))
      : [];

    // 中文名不能原样留在 NAI 提示词里（站点会把 CJK 直接删掉/400），
    // 所以统一约定一个英文写法，生成时再补一句「这张画面里有哪些人」，
    // 让参考图说明里的别名和提示词对得上
    const nameMapText = keepNames.length
      ? '\n画里的人名统一写成固定英文写法，不要意译成别的词：' +
        keepNames.map((name) => {
          const english = keepNames.indexOf(name) === 0
            ? 'Character A'
            : 'Character ' + String.fromCharCode(65 + keepNames.indexOf(name));
          return '「' + cleanText(name) + '」→ ' + english;
        }).join('；')
      : '';

    try {
      const result = await callModel({
        modelRow,
        system: [
          '你是翻译。把用户给的中文画面描述翻译成英文提示词，用于 Stable Diffusion / NovelAI 生图。',
          '要求：保留画面里看得见的信息（人物外观、衣饰、姿势、表情、场景、光线、时间），用逗号分隔的英文标签或短句。',
          '不要解释，不要引号，不要编号，只输出英文提示词本身。' + nameMapText
        ].join('\n'),
        user: text,
        temperature: 0.2,
        maxTokens: 300,
        timeoutMs: 30000,
        usageSource: 'image_prompt_translate'
      });

      const translated = cleanImagePrompt(result && result.content)
        .replace(/^["'\u201c\u201d]+|["'\u201c\u201d]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();

      if (translated && !/[\u4e00-\u9fff]/.test(translated) && /[A-Za-z]/.test(translated)) {
        return { text: translated, ok: true };
      }
    } catch (error) {}

    return { text: text, ok: false };
  }

  // 让文本模型根据最近剧情写一句画面描述（不是台词，是画面）
  // 她写的那一句「我想看的画面」：只当成想看什么，不当成完整提示词，
  // 要跟最近剧情一起交给文本模型，由模型写出一句有剧情背景的英文画面描述
  async function writeImagePrompt(session, script, history, imageModel, wish, wantChinese) {
    const rows = Array.isArray(history) && history.length
      ? history
      : recentSceneRows(session.id, 10);

    if (!rows.length) {
      throw new Error('这一章还没有剧情内容，先让故事跑几轮再画');
    }

    const modelRow = textModelRow();

    if (!modelRow) {
      throw new Error('还没有配置文本模型，没法自动写画面描述；你可以自己写一句再生成');
    }

    const roleLabel = {
      narration: '旁白',
      user: '用户行动',
      character: '角色',
      narrator: '已有的插画',
      dice: '投掷结果'
    };

    const sceneText = rows.map((row) => {
      const label = roleLabel[row.role] || '剧情';
      const content = String(row.content || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 400);
      return '【' + label + '】' + content;
    }).filter((line) => line.replace(/^【[^】]*】/, '').trim()).join('\n');

    const isNai = !wantChinese && imageModel &&
      /^nai-diffusion-/i.test(cleanText(imageModel.model));

    const system = [
      '你是一个插画师，负责给互动小说画插画。',
      '根据下面的最近剧情，写一段可以直接交给文生图模型的画面描述。',
      '先读剧情，把这一帧该有的动作、情绪、关系、气氛写进描述；她如果说了「想看什么」，就把它放进这一帧里，不要只翻译她那句话。',
      '要求：',
      '1. 只写这一帧看得见的东西：环境、光线、时间、人物姿态与表情、衣饰、前景和背景。',
      '2. 不要写对白，不要抄任何台词原文，不要写"他说/她说"，不要总结剧情，不要写"接下来"。',
      '3. 不要出现引号、编号、括号备注、创作说明。',
      '4. 用第三人称描述，不要用"你"。',
      // NAI 只吃英文；模型名要英文，不能把中文原样塞进去。
      // 站点的 V4.5 还会把少于 10 个 CJK 的中文直接删掉，等于白写。
      isNai
        ? [
            '5. 只输出一行英文提示词，逗号分隔，50 到 100 个英文词，不要写中文。',
            '6. 用具体可见的画面去写：主角发型发色、瞳色、表情、姿势、身上穿的衣服和配饰、手里拿的东西、所在环境和光线；',
            '   剧情里的专有名词（人名、地名、物品）用英文音译或意译，不要照抄中文。',
            '7. 有多个角色时写清「谁在画面左边/右边、离镜头远近、彼此朝向」，不要分不清谁是谁。',
            '   互动场景要写出姿态：谁伸手/靠近/低头/回头，另一个人的目光落在哪、手停在半空还是收回来、向前凑还是后退；两个人对视还是错开眼神要写清。',
            '8. 不写多余品质词堆叠，保留自然流畅的英文描述即可。'
          ].join('\n')
        : '5. 只输出一行中文，60 到 120 字。'
    ].join('\n');

    const wishText = cleanText(wish).slice(0, 300);

    const user = [
      '剧本：' + script.title,
      script.premise ? '背景：' + String(script.premise).slice(0, 400) : '',
      '',
      '最近剧情（旧→新）：',
      sceneText,
      wishText ? '她想看什么（只作参考，不要照抄原话）：' + wishText : '',
      wishText ? '合起来写一句画面描述：要有剧情里刚发生的动作和情绪，也要包含她想看的元素；不要写成翻译。' : ''
    ].filter(Boolean).join('\n');

    const result = await callModel({
      modelRow,
      system,
      user,
      temperature: 0.9,
      maxTokens: 800,
      timeoutMs: 60000,
      usageSource: 'image_prompt'
    });

    const prompt = cleanImagePrompt(result.content);

    if (!prompt) {
      throw new Error('模型没写出画面描述，稍后再试，或者自己写一句');
    }

    return prompt;
  }

  // 身份卡 / 角色设定图都是 /uploads/ 相对地址，统一清洗一下
  function refImageUrl(value) {
    let url = cleanText(value);

    if (!url) return '';

    if (/^https?:\/\//i.test(url)) {
      try {
        url = new URL(url).pathname || '';
      } catch (e) {
        return '';
      }
    }

    return url.startsWith('/uploads/') ? url : '';
  }

  function ownerRefImages(ownerType, ownerId, legacyUrl) {
    let rows = [];

    try {
      rows = db.prepare(`
        SELECT image_url FROM ref_images
        WHERE owner_type = ? AND owner_id = ?
        ORDER BY sort ASC, id ASC
      `).all(ownerType, ownerId);
    } catch (e) {
      rows = [];
    }

    const list = [];

    rows.forEach((row) => {
      const url = refImageUrl(row.image_url);
      if (url && !list.includes(url)) list.push(url);
    });

    if (!list.length) {
      const legacy = refImageUrl(legacyUrl);
      if (legacy) list.push(legacy);
    }

    return list;
  }

  // 跟 ownerRefImages 同一批图，但把每张的说明（发色/瞳色/服装）一起带出来
  function ownerRefLabels(ownerType, ownerId, legacyUrl) {
    let rows = [];

    try {
      rows = db.prepare(`
        SELECT image_url, label FROM ref_images
        WHERE owner_type = ? AND owner_id = ?
        ORDER BY sort ASC, id ASC
      `).all(ownerType, ownerId);
    } catch (e) {
      rows = [];
    }

    const map = {};

    rows.forEach((row) => {
      const url = refImageUrl(row.image_url);
      const label = cleanText(row.label);

      if (url && label && !map[url]) map[url] = label;
    });

    return map;
  }

  // 角色的全局设定图：角色自己的 + 它绑的用户人设的（跟生图接口的兜底逻辑一致）
  function characterRefImages(characterId) {
    if (!Number(characterId)) return [];

    const character = db.prepare('SELECT * FROM characters WHERE id = ?')
      .get(characterId);

    if (!character) return [];

    const list = ownerRefImages('character', character.id, character.ref_image);

    let persona = null;

    if (Number(character.user_persona_id || 0) > 0) {
      persona = db.prepare('SELECT * FROM user_personas WHERE id = ?')
        .get(character.user_persona_id);
    }

    if (!persona) {
      persona = db.prepare(`
        SELECT * FROM user_personas
        ORDER BY is_default DESC, id DESC
        LIMIT 1
      `).get();
    }

    if (persona) {
      ownerRefImages('persona', persona.id, persona.ref_image).forEach((url) => {
        if (!list.includes(url)) list.push(url);
      });
    }

    return list;
  }

  // 本次生图用哪些参考图：身份卡优先，再补被画角色的设定图，去重、上限 4 张
  function buildSceneReferences(session, characterId, preferNames) {
    const merged = [];
    const sources = [];
    // 每张参考图属于谁：角色名 / 身份名。画图时按提示词里出现的人名挑图、按名字说清哪张是谁
    const owners = {};
    // 每个角色名下的参考图（去重、按出场顺序）
    const ownerRefs = {};
    // 提示词里点了名的角色（小写），用于多角色时优先保留各自的图
    const wantedNames = (Array.isArray(preferNames) ? preferNames : [])
      .map((name) => cleanText(name).toLowerCase())
      .filter(Boolean);

    function addAll(urls, tag, owner) {
      let used = false;

      (urls || []).forEach((url) => {
        if (merged.length >= MAX_REFS) return;
        if (merged.includes(url)) return;

        merged.push(url);
        refSources[url] = refSources[url] || tag;
        if (owner && !owners[url]) owners[url] = owner;
        used = true;
      });

      if (used) sources.push(tag);
    }

    const detail = {
      identity_name: cleanText(session.identity_name),
      identity_card_found: false,
      identity_refs: 0,
      other_identity_refs: 0,
      character_refs: 0
    };

    const script = db.prepare(
      'SELECT identities_json, cast_ids FROM theater_scripts WHERE id = ?'
    ).get(session.script_id);

    const identities = script
      ? safeJsonParse(script.identities_json, [])
      : [];
    const identityList = Array.isArray(identities) ? identities : [];

    const normalize = (value) => cleanText(value).replace(/\s+/g, '');
    const wanted = normalize(detail.identity_name);

    // 参考图可以是纯地址，也可以是 { url, label }（label 是她写的「这套是红衣版」）
    const refUrlOf = (entry) => refImageUrl(
      typeof entry === 'string' ? entry : (entry && entry.url)
    );

    const refLabelOf = (entry) => (entry && typeof entry === 'object'
      ? cleanText(entry.label)
      : '');

    const refsOf = (card) => (card && Array.isArray(card.ref_images)
      ? card.ref_images.map(refUrlOf).filter(Boolean)
      : []);

    // 单独留一份「地址 → 说明」，生成时按这个顺序告诉模型每一张管什么
    const labels = {};
    // 「地址 → 来源」（你的样子 / 角色设定 / 其他身份），画图弹窗按这个给参考图排序和标注
    const refSources = {};

    const remember = (card) => {
      (card && Array.isArray(card.ref_images) ? card.ref_images : []).forEach((entry) => {
        const url = refUrlOf(entry);
        const label = refLabelOf(entry);
        if (url && label && !labels[url]) labels[url] = label;
      });
    };

    // 一张身份卡上放了两版样子（比如换了造型的设定图）时，
    // 生图模型会被两张脸带跑。这里只按她排的顺序处理，
    // 但不再让别的身份卡/别的角色的图排在「这个人的脸」前面。
    // 有描述的图最多 5 张：身份卡 2 张 + 角色设定 2 张再留 1 张余量，
    // 免得写好的发色瞳色说明被 3 张的上限挤掉
    const MAX_REFS = 5;

    // 老会话（1.2.20 之前建的）身上没存 identity_refs，
    // 这时候回剧本里按身份名把那张身份卡的参考图捞出来，不然她会以为设定图没用上
    // 会话里存的身份图可能是 { url, label }（建会话时从身份卡抄过来的说明），
    // 先把地址抽出来，说明留着后面 remember 用
    let identityRefs = [];
    safeJsonParse(session.identity_refs, []).forEach((entry) => {
      const url = refImageUrl(entry && typeof entry === 'object' ? entry.url : entry);

      if (!url || identityRefs.includes(url)) return;

      identityRefs.push(url);

      const label = entry && typeof entry === 'object' ? cleanText(entry.label) : '';

      if (label && !labels[url]) labels[url] = label;
    });
    let identityTag = 'identity';
    let matchedCard = null;

    if (wanted) {
      // 先找名字完全一样的；找不到再退一步找「互相包含」的，
      // 免得会话里叫「雪一」、剧本卡片叫「花雪一」就白瞎了一张设定图
      matchedCard = identityList.find((item) => normalize(item && item.name) === wanted) || null;

      if (!matchedCard) {
        matchedCard = identityList.find((item) => {
          const name = normalize(item && item.name);
          return name && (name.includes(wanted) || wanted.includes(name));
        }) || null;
      }
    }

    detail.identity_card_found = Boolean(matchedCard);

    if (!identityRefs.length && matchedCard) {
      identityRefs = refsOf(matchedCard);
      if (identityRefs.length) identityTag = 'identity:script';
    }

    if (matchedCard) remember(matchedCard);

    detail.identity_refs = identityRefs.length;

    // 同一张剧本里其他身份卡上的设定图也带上：
    // 有的角色（比如另一个主角）设定图只挂在自己的身份卡上，角色栏里是空的
    const otherIdentityRefs = [];
    // 其他身份卡：地址 → 卡片名，多角色画图时按提示词里的人名认领
    const otherIdentityOwners = {};

    identityList.forEach((card) => {
      if (!card || card === matchedCard) return;
      if (normalize(card.name) === wanted) return;

      const cardName = cleanText(card.name);
      const cardUrls = refsOf(card);

      // 只有提示词里点名要画这张卡时才带上它，免得两个人画图被第三张脸带跑
      if (wantedNames.length && cardName &&
          !wantedNames.includes(cardName.toLowerCase())) {
        return;
      }

      cardUrls.forEach((url) => {
        if (!otherIdentityRefs.includes(url)) otherIdentityRefs.push(url);
        if (cardName && !otherIdentityOwners[url]) otherIdentityOwners[url] = cardName;
      });
    });

    detail.other_identity_refs = otherIdentityRefs.length;

    // 剧本里的角色：先被画的这个，再是其他角色
    const castIds = safeJsonParse(script && script.cast_ids, [])
      .map((id) => Number(id))
      .filter(Boolean);

    const orderedCast = [];
    if (Number(characterId)) orderedCast.push(Number(characterId));
    castIds.forEach((id) => {
      if (!orderedCast.includes(id)) orderedCast.push(id);
    });

    const characterRefs = [];
    // 角色名 → 它的参考图：多角色画图时按名字给每个人配自己的图
    const characterNames = {};
    const characterRefsByOwner = {};

    orderedCast.forEach((id) => {
      const row = db.prepare('SELECT name FROM characters WHERE id = ?').get(id);
      const name = cleanText(row && row.name);

      if (name) characterNames[id] = name;

      const list = characterRefImages(id);

      // 角色设定图上写的说明（发色、瞳色、服装）也带出来，按地址记进 labels
      const ownLabels = ownerRefLabels('character', id, '');

      try {
        const rowPersona = db.prepare(
          'SELECT user_persona_id FROM characters WHERE id = ?'
        ).get(id);
        let personaId = Number(rowPersona && rowPersona.user_persona_id) || 0;

        if (!personaId) {
          const fallbackPersona = db.prepare(`
            SELECT id FROM user_personas
            ORDER BY is_default DESC, id DESC
            LIMIT 1
          `).get();
          personaId = Number(fallbackPersona && fallbackPersona.id) || 0;
        }

        if (personaId) {
          const personaLabels = ownerRefLabels('persona', personaId, '');

          Object.keys(personaLabels).forEach((url) => {
            if (!ownLabels[url]) ownLabels[url] = personaLabels[url];
          });
        }
      } catch (e) {}

      Object.keys(ownLabels).forEach((url) => {
        if (!labels[url]) labels[url] = ownLabels[url];
      });

      if (name) {
        characterRefsByOwner[name] = characterRefsByOwner[name] || [];
        list.forEach((url) => {
          if (!characterRefsByOwner[name].includes(url)) characterRefsByOwner[name].push(url);
        });
      }

      list.forEach((url) => {
        if (!characterRefs.includes(url)) characterRefs.push(url);
      });
    });

    // 提示词里点了名的角色：把它的图整体提到最前，保证两个人一起画时不会被第三张挤掉
    let characterRefsOrdered = characterRefs;

    if (wantedNames.length) {
      const namedUrls = [];
      const restUrls = [];

      orderedCast.forEach((id) => {
        const name = characterNames[id];
        if (!name || !wantedNames.includes(name.toLowerCase())) return;

        (characterRefsByOwner[name] || []).forEach((url) => {
          if (!namedUrls.includes(url)) namedUrls.push(url);
        });
      });

      characterRefs.forEach((url) => {
        if (!namedUrls.includes(url)) restUrls.push(url);
      });

      if (namedUrls.length) characterRefsOrdered = namedUrls.concat(restUrls);
    }

    detail.character_refs = characterRefsOrdered.length;
    detail.character_names = characterNames;
    detail.character_refs_by_owner = characterRefsByOwner;
    detail.other_identity_owners = otherIdentityOwners;

    // 排位很重要：模型看图时默认第一张是「这个人长什么样」，
    // 所以本身份的图一定在最前，角色设定图第二，其他身份的图放最后
    addAll(identityRefs, identityTag);
    addAll(characterRefsOrdered, 'character');
    addAll(otherIdentityRefs, 'identity:other');

    // 给主角色的图标上属于谁：按地址找角色名（persona 的图会跟着角色走）
    orderedCast.forEach((id) => {
      const name = characterNames[id];
      if (!name) return;

      (characterRefsByOwner[name] || []).forEach((url) => {
        if (merged.includes(url) && !owners[url]) owners[url] = name;
      });
    });

    // 身份卡自己的图（你的样子）也标上身份名：弹窗里要能看出这张属于谁
    const selfIdentityName = cleanText(detail.identity_name);

    if (selfIdentityName) {
      identityRefs.forEach((url) => {
        if (merged.includes(url) && !owners[url]) owners[url] = selfIdentityName;
      });
    }

    Object.keys(otherIdentityOwners).forEach((url) => {
      if (merged.includes(url) && !owners[url]) owners[url] = otherIdentityOwners[url];
    });

    // 顺序固定下来，再交给前端说她听：多张图时先按第一张的脸来
    const roleTags = [];

    if (identityRefs.length) roleTags.push('你的样子');
    if (characterRefs.length) roleTags.push('角色设定');
    if (otherIdentityRefs.length) roleTags.push('其他身份');

    detail.reference_order = roleTags;

    // 每个地址配一句说明，前端挑图时要按地址对上，所以给成映射
    const labelMap = {};

    merged.forEach((url) => {
      if (labels[url]) labelMap[url] = labels[url];
    });

    // 每张图属于谁（角色名/身份名）：画图时按名字说清「哪张是谁」，也用来按提示词里的人名挑图
    const ownerMap = {};

    merged.forEach((url) => {
      if (owners[url]) ownerMap[url] = owners[url];
    });

    return {
      refImages: merged,
      sources,
      detail,
      refLabels: labelMap,
      refSources,
      refOwners: ownerMap
    };
  }

  // 有的家出错时回一坨 JSON，捞一句人话出来
  function imageErrorMessage(raw) {
    const text = cleanText(raw);

    if (!text) return '生图失败：服务商没有返回原因';

    const quoted = text.match(/"error"\s*:\s*"([^"]{1,200})"/i);
    if (quoted) return '生图失败：服务商返回 ' + quoted[1];

    return text.slice(0, 300);
  }

  // 提示词里点了哪些角色的名字：按剧本参演角色依次比对（大小写不敏感，
  // 名字互相包含也算，比如写「雪一」也能认领「花雪一」），返回命中的名字列表
  function mentionedCastNames(prompt, script) {
    const text = cleanText(prompt).toLowerCase();

    if (!text) return [];

    const castIds = safeJsonParse(script && script.cast_ids, [])
      .map((id) => Number(id))
      .filter(Boolean);
    const found = [];

    castIds.forEach((id) => {
      const row = db.prepare('SELECT name FROM characters WHERE id = ?').get(id);
      const name = cleanText(row && row.name);

      if (!name) return;

      const lower = name.toLowerCase();

      // 只按「提示词里写了这个名字/名字的一部分」来认，
      // 反过来「名字包含整句提示词」不算——那句「画了一个人」会被误当成点名
      if (text.includes(lower) ||
          (lower.length >= 3 && text.includes(lower.slice(1)))) {
        if (!found.includes(name)) found.push(name);
      }
    });

    return found;
  }

  // 把「哪张参考图是谁」压成一句给模型看的说明：
  // 多角色用英文别名（Character A / B，对应翻译时约定的人名写法）复述「谁对应第几张」；
  // 单角色不写名字，只带图上的备注，免得和提示词里的白描重复。
  // 给 NAI 用时只留 ASCII：站点会把 CJK 直接删掉，留在提示词里也是白写。
  function referenceOwnerNote(refs, refOwners, refLabels, aliases, asciiOnly) {
    const list = Array.isArray(refs) ? refs : [];
    const owners = refOwners || {};
    const labels = refLabels || {};
    const aliasMap = aliases || {};
    const grouped = [];

    list.forEach((url, index) => {
      const owner = cleanText(owners[url]);

      if (!owner) return;

      let group = grouped.find((item) => item.owner === owner);

      if (!group) {
        group = { owner: owner, indexes: [] };
        grouped.push(group);
      }

      group.indexes.push(index + 1);
    });

    // 每张图各说各的：「图 1：银发、红瞳、白裙」，
    // 让她写的发色/瞳色/服装绑死在对应那张图上，多发色时不串
    const perImageText = (indexes) => {
      const parts = indexes
        .map((number) => {
          const label = cleanText(labels[list[number - 1]]);
          if (!label) return '';
          const usable = asciiOnly
            ? label.replace(/[^\x20-\x7e]/g, '').trim()
            : label;
          if (!usable) return '';
          return (asciiOnly ? 'image ' : '图 ') + number + (asciiOnly ? ': ' : '：') + usable;
        })
        .filter(Boolean);

      return parts.join(asciiOnly ? '; ' : '；');
    };

    // 单角色（只有一个人的图）：说清这是人物外貌参考就行，不写名字
    if (grouped.length <= 1) {
      const allIndexes = list.map((url, index) => index + 1);
      const perText = perImageText(allIndexes);

      if (!perText) {
        return asciiOnly
          ? 'The reference image(s) show this character; keep their look from the reference.'
          : '';
      }

      if (asciiOnly) {
        return 'The reference image(s) show this character; each image says what it shows: ' +
          perText + '. Keep every detail exactly as described there (hair color, eye color, outfit).';
      }

      return '参考图里是这个人的样子，每张图说明里写了它管什么：' +
        perText + '。发色、瞳色、服装都按说明来，不要自己改。';
    }

    // 多角色：别只用 ref 序号。模型不知道「Character A」是谁，
    // 把人名和「第几张」绑在一起说，再补一句每个人只照自己的图
    const parts = grouped.map((group, index) => {
      const alias = cleanText(aliasMap[group.owner]) ||
        'Character ' + String.fromCharCode(65 + index);
      const perText = perImageText(group.indexes);
      const position = 'reference ' + group.indexes.join('+');
      const rawOwner = asciiOnly ? '' : cleanText(group.owner);
      const who = rawOwner && !/[\u4e00-\u9fff]/.test(rawOwner)
        ? (rawOwner + ' = ' + alias + ' (' + position + ')')
        : (alias + ' uses the ' + position);

      return perText ? who + ' — ' + perText : who;
    });

    return 'Reference images: ' + parts.join('; ') +
      '. Two separate people, each one looks only like their own reference image; ' +
      'do not blend their faces, hair or outfits, and keep each on their own body. ' +
      'Every image has its own description: hair color, eye color and outfit must match the image that is described, never another image.';
  }

  // 服务端内部调 /api/generate-image：复用它的模型选择、参考图和 base64 落盘逻辑。
  // 这是打自己进程的 HTTP 请求，会再过一遍登录守卫，所以要把当前用户的 cookie 带上，
  // 不然内部请求拿到的是 401「未登录」。
  async function requestTheaterImage(payload, cookie) {
    const url = 'http://127.0.0.1:' + localPort() + '/api/generate-image';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 240000);

    const headers = { 'Content-Type': 'application/json' };

    if (cookie) headers.Cookie = cookie;

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      const text = await response.text();

      let data = null;
      try {
        data = JSON.parse(text);
      } catch (e) {}

      return {
        ok: response.ok,
        status: response.status,
        data: data || {},
        text
      };
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new Error('生图超时，稍后再试');
      }
      throw new Error('调不到生图服务：' + (error.message || '未知错误'));
    } finally {
      clearTimeout(timer);
    }
  }

  async function generateTheaterOptions(modelRow, script, session, narration, history) {
    const fallback = ['继续观察', '开口询问', '暂时离开', '做点别的'];

    const worldId = Number(script.world_id || getActiveWorldId());
    const worldbook = getWorldbookContext(
      worldId,
      narration + '\n' + script.title,
      3000,
      parseWorldbookIds(session.worldbook_ids)
    );
    const calendar = getCalendarContext(worldId);

    const prompt = [
      '你是一个互动小说 / 跑团 GM。',
      '根据下面的剧情，生成 4 个用户下一步可以采取的行动选项。',
      '这四个选项要真的推动两个人之间的互动：至少两个是对对方刚才的话/动作做直接回应（追问、接话、戳破、靠近）、一个是他自己主动做的事、一个留给气氛变化或退开。',
      '别四个都是「继续观察 / 询问 / 离开」这种空泛动作，要写得出具体动作和对象，让对方下一轮有东西接。',
      '只输出 4 行，格式严格为：',
      'A. 选项一',
      'B. 选项二',
      'C. 选项三',
      'D. 选项四',
      '不要输出旁白，不要解释，不要 JSON，不要写任何括号备注。',
      '',
      '剧本：' + script.title,
      String(session.identity_role || '') === '上帝视角'
        ? '视角：上帝视角，用户不扮演角色，只是旁观并替主角选下一步；选项要写成第三人称主角能做的事。'
        : '用户身份：' + session.identity_name + '，' + session.identity_role,
      worldbook.text ? '【世界书】\n' + trimWorldbook(worldbook.text, WORLDBOOK_MAX_CHARS) : '',
      calendar || '',
      '',
      '最近剧情：',
      narration
    ].filter(Boolean).join('\n');

    // 推理模型有时会把 token 全花在推理上，或者格式跑偏，
    // 所以最多试 2 次，两次都失败才用兜底选项。
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await callModel({
          modelRow,
          system: prompt,
          user: '请生成 4 个下一步选项。',
          temperature: 0.9,
          // 选项就四行短句，不用给 1200；省下的都是钱
          maxTokens: 400,
          timeoutMs: 60000,
          usageSource: 'theater'
        });

        const options = parseOptionLines(result.content)
          .map((item) => stripMetaNotes(item.replace(/[（(][^）)]*[）)]/g, '')).trim())
          .filter(Boolean);

        if (options.length) {
          return options.slice(0, 4);
        }

        console.error('[剧场] 选项解析失败，原始内容：' + result.content.slice(0, 400));
      } catch (error) {
        console.error('[剧场] 生成选项失败（第 ' + (attempt + 1) + ' 次）：' + error.message);
      }
    }

    return fallback;
  }

  // ---------- 选项版本 ----------
  // 同一段旁白可以有好几批选项（换一批 / 手改），都留在 theater_messages 里，
  // meta_json 里记 narration_id + version；旧版本不删，前端才能翻回去看。
  function optionsMeta(row) {
    const meta = safeJsonParse(row && row.meta_json, {});

    return {
      options: Array.isArray(meta.options) ? meta.options : [],
      narration_id: Number(meta.narration_id) || 0,
      version: Number(meta.version) || 0,
      source: String(meta.source || ''),
      edited_at: String(meta.edited_at || ''),
      // 这一版选项当时配的是哪段旁白（重写后会跟旁白行不一致）
      narration: String(meta.narration || '')
    };
  }

  function lastNarrationOf(sessionId) {
    return db.prepare(`
      SELECT * FROM theater_messages
      WHERE session_id = ? AND role = 'narration'
      ORDER BY id DESC
      LIMIT 1
    `).get(sessionId) || null;
  }

  // 某段旁白的选项版本 = 这段旁白之后、下一段旁白之前的 options 行
  function optionRowsOfNarration(sessionId, narrationId) {
    const nextNarration = db.prepare(`
      SELECT id FROM theater_messages
      WHERE session_id = ? AND role = 'narration' AND id > ?
      ORDER BY id ASC
      LIMIT 1
    `).get(sessionId, narrationId);

    const upper = nextNarration ? Number(nextNarration.id) : Number.MAX_SAFE_INTEGER;

    return db.prepare(`
      SELECT * FROM theater_messages
      WHERE session_id = ? AND role = 'options' AND id > ? AND id < ?
      ORDER BY id ASC
    `).all(sessionId, narrationId, upper);
  }

  function versionedOptions(sessionId, narrationId) {
    return optionRowsOfNarration(sessionId, narrationId).map((row, index) => {
      const meta = optionsMeta(row);

      return {
        id: Number(row.id),
        options: meta.options,
        version: meta.version || index + 1,
        created_at: row.created_at,
        source: meta.source,
        edited_at: meta.edited_at,
        narration: meta.narration || ''
      };
    });
  }

  function nextOptionVersion(sessionId, narrationId) {
    const rows = optionRowsOfNarration(sessionId, narrationId);
    let max = 0;

    rows.forEach((row, index) => {
      const version = optionsMeta(row).version || index + 1;
      if (version > max) max = version;
    });

    return max + 1;
  }

  // 追加一版选项，返回这一版的对象（id / options / version / created_at / source）
  function insertOptionVersion(sessionId, narrationId, options, source, narration) {
    const version = nextOptionVersion(sessionId, narrationId);

    const result = db.prepare(`
      INSERT INTO theater_messages
        (session_id, role, content, meta_json)
      VALUES (?, 'options', '下一步', ?)
    `).run(
      sessionId,
      JSON.stringify({
        options,
        narration_id: Number(narrationId),
        version,
        source,
        narration: String(narration || '')
      })
    );

    const row = db.prepare('SELECT * FROM theater_messages WHERE id = ?')
      .get(Number(result.lastInsertRowid));
    const meta = optionsMeta(row);

    return {
      id: Number(row.id),
      options: meta.options,
      version: meta.version || version,
      created_at: row.created_at,
      source: meta.source || source,
      edited_at: '',
      narration: meta.narration || ''
    };
  }

  function normalizeOptionList(value) {
    if (!Array.isArray(value)) {
      return { error: '选项格式不对' };
    }

    const list = value.map((item) => cleanText(item)).filter(Boolean);

    if (list.length < 2 || list.length > 6) {
      return { error: '选项要保留 2 到 6 条' };
    }

    if (list.some((item) => item.length > 200)) {
      return { error: '单个选项最长 200 字' };
    }

    return { list };
  }

  app.post('/api/theater/sessions/:id/options/refresh', async (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const script = db.prepare('SELECT * FROM theater_scripts WHERE id = ?')
      .get(session.script_id);

    if (!script) {
      return res.status(404).json({ error: '剧本不存在' });
    }

    const modelRow = getTaskModelRow('theater');

    if (!modelRow) {
      return res.status(400).json({ error: '还没有配置模型 API' });
    }

    const lastNarration = db.prepare(`
      SELECT * FROM theater_messages
      WHERE session_id = ? AND role = 'narration'
      ORDER BY id DESC
      LIMIT 1
    `).get(session.id);

    if (!lastNarration) {
      return res.status(400).json({ error: '还没有旁白可以生成选项' });
    }

    const history = db.prepare(`
      SELECT role, content, image_url FROM theater_messages
      WHERE session_id = ? AND id < ?
      ORDER BY id DESC
      LIMIT 20
    `).all(session.id, lastNarration.id).reverse();

    const options = await generateTheaterOptions(
      modelRow,
      script,
      session,
      lastNarration.content,
      history
    );

    // 换一批选项：追加一版，旧的留着（以前是直接覆盖，旧版永远丢了）
    const version = insertOptionVersion(
      session.id,
      Number(lastNarration.id),
      options,
      'refresh'
    );

    res.json({
      ok: true,
      options,
      message: db.prepare('SELECT * FROM theater_messages WHERE id = ?')
        .get(version.id),
      narration_id: Number(lastNarration.id),
      version
    });
  });

  // 某段旁白的全部选项版本（默认最后一段），翻页条用
  app.get('/api/theater/sessions/:id/options', (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    let narrationId = Number(req.query.narration_id) || 0;

    if (narrationId > 0) {
      const narration = db.prepare(`
        SELECT id FROM theater_messages
        WHERE session_id = ? AND role = 'narration' AND id = ?
      `).get(session.id, narrationId);

      if (!narration) {
        return res.status(404).json({ error: '这一段旁白不存在' });
      }
    } else {
      const lastNarration = lastNarrationOf(session.id);

      if (!lastNarration) {
        return res.json({
          ok: true,
          narration_id: 0,
          total: 0,
          active_index: -1,
          versions: []
        });
      }

      narrationId = Number(lastNarration.id);
    }

    const versions = versionedOptions(session.id, narrationId);

    res.json({
      ok: true,
      narration_id: narrationId,
      total: versions.length,
      active_index: versions.length ? versions.length - 1 : -1,
      versions
    });
  });

  // 整个会话所有步骤的选项版本，一次拿全（历史卡片翻页用，切步骤不再发请求）
  app.get('/api/theater/sessions/:id/options/all', (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const narrations = db.prepare(`
      SELECT id FROM theater_messages
      WHERE session_id = ? AND role = 'narration'
      ORDER BY id ASC
    `).all(session.id);

    const groups = [];

    narrations.forEach((narration) => {
      const versions = versionedOptions(session.id, Number(narration.id));

      if (versions.length) {
        groups.push({
          narration_id: Number(narration.id),
          versions
        });
      }
    });

    res.json({ ok: true, groups });
  });

  // 只重新生成选项（旁白不动），追加新版本
  app.post('/api/theater/sessions/:id/options', async (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const script = db.prepare('SELECT * FROM theater_scripts WHERE id = ?')
      .get(session.script_id);

    if (!script) {
      return res.status(404).json({ error: '剧本不存在' });
    }

    const body = req.body || {};
    let narration = null;

    if (Number(body.narration_id) > 0) {
      narration = db.prepare(`
        SELECT * FROM theater_messages
        WHERE session_id = ? AND role = 'narration' AND id = ?
      `).get(session.id, Number(body.narration_id));
    } else {
      narration = lastNarrationOf(session.id);
    }

    if (!narration) {
      return res.status(400).json({ error: '还没有旁白可以生成选项' });
    }

    const modelRow = getTaskModelRow('theater');

    if (!modelRow) {
      return res.status(400).json({ error: '还没有配置模型 API' });
    }

    const history = db.prepare(`
      SELECT role, content, image_url FROM theater_messages
      WHERE session_id = ? AND id < ?
      ORDER BY id DESC
      LIMIT 20
    `).all(session.id, narration.id).reverse();

    const options = await generateTheaterOptions(
      modelRow,
      script,
      session,
      narration.content,
      history
    );

    const version = insertOptionVersion(
      session.id,
      Number(narration.id),
      options,
      'regenerate'
    );

    const versions = versionedOptions(session.id, Number(narration.id));

    res.json({
      ok: true,
      narration_id: Number(narration.id),
      total: versions.length,
      active_index: versions.length - 1,
      version,
      versions
    });
  });

  // 编辑任意一版选项（以前的版本也能改）
  app.put('/api/theater/options/:id', (req, res) => {
    const row = db.prepare(`
      SELECT * FROM theater_messages WHERE id = ? AND role = 'options'
    `).get(req.params.id);

    if (!row) {
      return res.status(404).json({ error: '这一版选项不见了' });
    }

    const body = req.body || {};
    const checked = normalizeOptionList(body.options);

    if (checked.error) {
      return res.status(400).json({ error: checked.error });
    }

    const meta = safeJsonParse(row.meta_json, {});

    meta.options = checked.list;
    meta.edited_at = new Date().toISOString();

    // 老数据没回填过的话，这里顺手补上归属，别让版本翻页找不到它
    if (!Number(meta.narration_id)) {
      const narration = db.prepare(`
        SELECT id FROM theater_messages
        WHERE session_id = ? AND role = 'narration' AND id < ?
        ORDER BY id DESC LIMIT 1
      `).get(row.session_id, row.id);

      if (narration) {
        meta.narration_id = Number(narration.id);
        meta.version = meta.version || nextOptionVersion(row.session_id, Number(narration.id));
      }
    }

    meta.source = meta.source || 'legacy';

    db.prepare('UPDATE theater_messages SET meta_json = ? WHERE id = ?')
      .run(JSON.stringify(meta), row.id);

    const updated = db.prepare('SELECT * FROM theater_messages WHERE id = ?')
      .get(row.id);

    res.json({
      ok: true,
      version: {
        id: Number(updated.id),
        options: checked.list,
        version: Number(meta.version) || 0,
        created_at: updated.created_at,
        source: String(meta.source || ''),
        edited_at: String(meta.edited_at || '')
      }
    });
  });

  // 删掉某一版选项；一段旁白至少留一版
  app.delete('/api/theater/options/:id', (req, res) => {
    const row = db.prepare(`
      SELECT * FROM theater_messages WHERE id = ? AND role = 'options'
    `).get(req.params.id);

    if (!row) {
      return res.status(404).json({ error: '这一版选项不见了' });
    }

    const meta = optionsMeta(row);
    let narrationId = meta.narration_id;

    if (!narrationId) {
      const narration = db.prepare(`
        SELECT id FROM theater_messages
        WHERE session_id = ? AND role = 'narration' AND id < ?
        ORDER BY id DESC LIMIT 1
      `).get(row.session_id, row.id);

      narrationId = narration ? Number(narration.id) : 0;
    }

    const siblings = narrationId
      ? optionRowsOfNarration(row.session_id, narrationId)
      : [row];

    if (siblings.length <= 1) {
      return res.status(400).json({ error: '这一步至少要留一版选项' });
    }

    db.prepare('DELETE FROM theater_messages WHERE id = ?').run(row.id);

    const left = narrationId
      ? versionedOptions(row.session_id, narrationId)
      : [];

    res.json({
      ok: true,
      removed: Number(row.id),
      narration_id: narrationId,
      total: left.length,
      active_index: left.length ? left.length - 1 : -1
    });
  });

  // 重选：把最后一段旁白和最后一批选项删掉，然后重新生成
  app.post('/api/theater/sessions/:id/undo', (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const lastNarration = db.prepare(`
      SELECT id FROM theater_messages
      WHERE session_id = ? AND role = 'narration'
      ORDER BY id DESC LIMIT 1
    `).get(session.id);

    let removed = 0;

    if (lastNarration) {
      // 这一段的所有选项版本一起删，不能只删最新一版，
      // 不然重选之后旧版本会挂在上一段旁边
      const versions = optionRowsOfNarration(session.id, Number(lastNarration.id));

      versions.forEach((row) => {
        db.prepare('DELETE FROM theater_messages WHERE id = ?').run(row.id);
        removed += 1;
      });

      db.prepare('DELETE FROM theater_messages WHERE id = ?').run(lastNarration.id);
      removed += 1;
    }

    res.json({ ok: true, removed });
  });

  // 整段重写：把最后一段旁白 + 这一步的所有选项版本一起删掉，
  // 前端收到 needs_next 后再走一次自然续写（sendAction('')）生成新的旁白+选项。
  // 删之前先确认模型可用，别把剧情删了才发现没配模型。
  app.post('/api/theater/sessions/:id/rewrite-last', (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const modelRow = getTaskModelRow('theater');

    if (!modelRow) {
      return res.status(400).json({ error: '还没有配置模型 API' });
    }

    const lastNarration = lastNarrationOf(session.id);

    if (!lastNarration) {
      return res.status(400).json({ error: '还没有旁白可以重写' });
    }

    // 重写不再删掉旧的旁白和选项，旧版本留在记录里（她想要能翻回去看到之前的内容）
    res.json({
      ok: true,
      needs_next: true,
      narration_id: Number(lastNarration.id),
      removed: 0
    });
  });

  // 撤回上一步：把最后一整步删掉，回到上一次的选项卡片，让她重新选。
  // 「一整步」= 她的行动 + 最后一段旁白 + 那批选项 + 这一步之后画的插画。
  app.post('/api/theater/sessions/:id/rollback', (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const lastNarration = db.prepare(`
      SELECT * FROM theater_messages
      WHERE session_id = ? AND role = 'narration'
      ORDER BY id DESC
      LIMIT 1
    `).get(session.id);

    // 上一批选项在最后一段旁白之前，它才是要回去的地方，不能被删
    const prevOptions = lastNarration
      ? db.prepare(`
          SELECT * FROM theater_messages
          WHERE session_id = ? AND role = 'options' AND id < ?
          ORDER BY id DESC
          LIMIT 1
        `).get(session.id, lastNarration.id)
      : null;

    if (!lastNarration || !prevOptions) {
      return res.status(400).json({ error: '已经回到开头了，没有更早的选项可以返回' });
    }

    let removed = 0;

    // 删除 + 更新时间要么一起成，要么一起不动
    db.exec('BEGIN');

    try {
      const result = db.prepare(`
        DELETE FROM theater_messages
        WHERE session_id = ? AND id > ?
      `).run(session.id, prevOptions.id);

      removed = Number(result.changes || 0);

      db.prepare(`
        UPDATE theater_sessions
        SET updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(session.id);

      db.exec('COMMIT');
    } catch (writeError) {
      db.exec('ROLLBACK');
      throw writeError;
    }

    res.json({ ok: true, removed, options: prevOptions });
  });

  // 「从以前的进度创建分支」用的步骤列表：每段旁白算一步，
  // 带上紧随它的那批选项 id，前端点一下就从那一刻开分支。
  app.get('/api/theater/sessions/:id/history', (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const requested = Number(req.query.limit);
    const limit = Number.isFinite(requested) && requested > 0
      ? Math.min(Math.floor(requested), 60)
      : 40;

    const rows = db.prepare(`
      SELECT id, role, content, meta_json, created_at
      FROM theater_messages
      WHERE session_id = ?
      ORDER BY id ASC
    `).all(session.id);

    // 每段旁白算一步，index 从 0 起（0 = 开头那段），按 id 升序
    const steps = [];
    let pending = null;

    rows.forEach((row) => {
      if (row.role === 'narration') {
        if (pending) steps.push(pending);

        pending = {
          narration_id: Number(row.id),
          options_id: 0,
          preview: '',
          created_at: row.created_at,
          index: steps.length,
          text: String(row.content == null ? '' : row.content),
          meta: parseMessageMeta(row.meta_json)
        };

        return;
      }

      // 紧随旁白的第一批选项才是这一步的选项
      if (pending && row.role === 'options' && !pending.options_id) {
        pending.options_id = Number(row.id);
      }
    });

    if (pending) steps.push(pending);

    steps.forEach((step) => {
      const plain = stripMetaNotes(step.text)
        .replace(/\s+/g, ' ')
        .trim();

      step.preview = plain.length > 40 ? plain.slice(0, 40) + '…' : plain;
      delete step.text;

      // 只挑前端要显示的那两项，别把整份 meta 都发下去
      const meta = step.meta || null;
      delete step.meta;

      const usage = meta && meta.usage && typeof meta.usage === 'object' ? meta.usage : null;

      step.usage = usage
        ? {
            prompt_tokens: Number(usage.prompt_tokens) || 0,
            completion_tokens: Number(usage.completion_tokens) || 0,
            total_tokens: Number(usage.total_tokens) || 0,
            cached_tokens: Number(
              usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens
            ) || 0
          }
        : null;

      step.worldbook_titles = Array.isArray(meta && meta.worldbook_titles)
        ? meta.worldbook_titles.map((item) => String(item)).filter(Boolean)
        : [];
    });

    // 太长就只回最近 limit 步；index 还是全局的，前端「第 N 步」不会错位
    const visible = steps.length > limit ? steps.slice(steps.length - limit) : steps;

    res.json({ ok: true, steps: visible });
  });

  // 翻旧账：在整个会话的剧情里搜关键词，回到那一段看看
  app.get('/api/theater/sessions/:id/search', (req, res) => {
    const session = db.prepare('SELECT id FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const keyword = cleanText(req.query.q);

    if (!keyword) {
      return res.json({ ok: true, results: [], total: 0 });
    }

    const like = '%' + keyword.replace(/[%_]/g, (c) => '\\' + c) + '%';

    const rows = db.prepare(`
      SELECT id, role, content, created_at
      FROM theater_messages
      WHERE session_id = ?
        AND role IN ('user', 'narration', 'character')
        AND content LIKE ? ESCAPE '\\'
      ORDER BY id DESC
      LIMIT 60
    `).all(session.id, like);

    res.json({ ok: true, total: rows.length, results: rows });
  });

  // ---- 这个剧场用哪些世界书条目 ----
  // 以前剧场一律用当前世界的所有条目；现在可以按剧场单独勾选。
  app.get('/api/theater/sessions/:id/worldbook', (req, res) => {
    const session = db.prepare(`
      SELECT s.id, s.world_id, s.worldbook_ids, sc.world_id AS script_world_id
      FROM theater_sessions s
      LEFT JOIN theater_scripts sc ON sc.id = s.script_id
      WHERE s.id = ?
    `).get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const worldId = Number(session.world_id || session.script_world_id || 0) || getActiveWorldId();

    const entries = db.prepare(`
      SELECT id, title, keys, category, enabled, constant
      FROM worldbook_entries
      WHERE world_id = ?
      ORDER BY priority DESC, id DESC
    `).all(worldId);

    const selected = parseWorldbookIds(session.worldbook_ids);

    res.json({
      ok: true,
      world_id: worldId,
      entries,
      selected: selected || [],
      // 空数组 = 没限制，全部条目都生效
      restricted: Boolean(selected)
    });
  });

  app.post('/api/theater/sessions/:id/worldbook', (req, res) => {
    const session = db.prepare('SELECT id FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const body = req.body || {};
    const ids = parseWorldbookIds(body.ids);

    db.prepare('UPDATE theater_sessions SET worldbook_ids = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(ids ? JSON.stringify(ids) : '', session.id);

    res.json({ ok: true, selected: ids || [], restricted: Boolean(ids) });
  });

  // ---- 剧场记忆：剧情跑到很后面，模型早把前面的设定忘了 ----
  app.get('/api/theater/sessions/:id/memories', (req, res) => {
    const session = db.prepare('SELECT id FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const rows = db.prepare(`
      SELECT * FROM theater_memories
      WHERE session_id = ?
      ORDER BY id ASC
    `).all(session.id);

    res.json({ ok: true, memories: rows });
  });

  app.post('/api/theater/sessions/:id/memories', (req, res) => {
    const session = db.prepare('SELECT id FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const content = cleanText((req.body || {}).content);

    if (!content) {
      return res.status(400).json({ error: '写点要记住的内容' });
    }

    const result = db.prepare(`
      INSERT INTO theater_memories (session_id, content)
      VALUES (?, ?)
    `).run(session.id, content.slice(0, 200));

    const row = db.prepare('SELECT * FROM theater_memories WHERE id = ?')
      .get(Number(result.lastInsertRowid));

    res.json({ ok: true, memory: row });
  });

  app.delete('/api/theater/memories/:id', (req, res) => {
    const row = db.prepare('SELECT * FROM theater_memories WHERE id = ?')
      .get(req.params.id);

    if (!row) {
      return res.status(404).json({ error: '这条记忆不存在' });
    }

    db.prepare('DELETE FROM theater_memories WHERE id = ?').run(row.id);
    res.json({ ok: true });
  });

  app.post('/api/theater/sessions/:id/next', async (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const script = db.prepare('SELECT * FROM theater_scripts WHERE id = ?')
      .get(session.script_id);

    if (!script) {
      return res.status(404).json({ error: '剧本不存在' });
    }

    const body = req.body || {};
    const action = cleanText(body.action);
    const direction = cleanText(body.direction);

    // 重写某一段：用它之前的历史重新生成，结果盖回那一段，不再接着往下写
    const rewriteOf = Number(body.rewrite_of) || 0;
    let rewriteTarget = null;

    if (rewriteOf > 0) {
      rewriteTarget = db.prepare(`
        SELECT * FROM theater_messages
        WHERE session_id = ? AND role = 'narration' AND id = ?
      `).get(session.id, rewriteOf) || null;

      if (!rewriteTarget) {
        return res.status(404).json({ error: '找不到要重写的那段旁白' });
      }
    }

    // 先确认模型可用，再写用户的行动，
    // 否则没配模型时会把这句话白白留在剧情里
    const modelRow = getTaskModelRow('theater');

    if (!modelRow) {
      return res.status(400).json({ error: '还没有配置模型 API' });
    }

    // 先把她的行动写进库；万一后面模型挂了，错误分支里会把它删掉，
    // 免得「再次生成」时同一句话出现两遍。
    let pendingUserId = 0;

    if (action) {
      const insertedAction = db.prepare(`
        INSERT INTO theater_messages (session_id, role, content)
        VALUES (?, 'user', ?)
      `).run(session.id, action);
      pendingUserId = Number(insertedAction.lastInsertRowid) || 0;
    }

    const castIds = safeJsonParse(script.cast_ids, []);
    const cast = castIds
      .map((id) => db.prepare(`
        SELECT id, name, handle, personality, background,
               speaking_style, persona
        FROM characters
        WHERE id = ?
      `).get(id))
      .filter(Boolean);

    // 角色卡只带摘要：每个角色 120 字、最多 8 个，多出来的写一行「（其余角色略）」
    const castTextParts = cast.slice(0, CAST_MAX_COUNT).map((item) => {
      const parts = [
        `角色名：${item.name}`,
        item.handle ? `用户名：${item.handle}` : '',
        item.personality ? `性格：${item.personality}` : '',
        item.background ? `背景：${item.background}` : '',
        item.speaking_style ? `说话方式：${item.speaking_style}` : '',
        item.persona ? `完整人设：${item.persona}` : ''
      ].filter(Boolean);
      const text = parts.join('\n');

      return text.length > CAST_MAX_CHARS ? text.slice(0, CAST_MAX_CHARS) + '…' : text;
    });

    if (cast.length > CAST_MAX_COUNT) {
      castTextParts.push('（其余角色略）');
    }

    const castText = castTextParts.join('\n\n');

    const corrections = db.prepare(`
      SELECT content, refs_json FROM theater_corrections
      WHERE session_id = ? AND active = 1
      ORDER BY id DESC
      LIMIT 5
    `).all(session.id);

    const correctionText = corrections.length
      ? corrections.map((item, index) => `${index + 1}. ${item.content}`).join('\n')
      : '无';

    // 修正时她指定要读的旧剧情：把那些旁白的内容找出来塞进提示词
    const refIds = [];

    corrections.forEach((item) => {
      try {
        const parsed = JSON.parse(String(item.refs_json || '[]'));
        if (Array.isArray(parsed)) {
          parsed.forEach((id) => {
            const n = Number(id);
            if (n > 0 && !refIds.includes(n)) refIds.push(n);
          });
        }
      } catch (error) {}
    });

    const refText = refIds.length
      ? db.prepare(`
          SELECT id, content FROM theater_messages
          WHERE session_id = ? AND role = 'narration' AND id IN (${refIds.map(() => '?').join(',')})
          ORDER BY id ASC
        `).all(session.id, ...refIds).map((row, index) => {
          const text = stripMetaNotes(String(row.content || '')).trim();
          const clipped = text.length > 1200 ? text.slice(0, 1200) + '…' : text;
          return `【第 ${index + 1} 段回顾】\n${clipped}`;
        }).join('\n\n')
      : '';

    // 她自己写下的记忆：不会因为对话太长被裁掉，每轮都带上
    const memories = db.prepare(`
      SELECT content FROM theater_memories
      WHERE session_id = ?
      ORDER BY id ASC
      LIMIT 40
    `).all(session.id);

    const memoryText = memories.length
      ? memories.map((item, index) => `${index + 1}. ${item.content}`).join('\n')
      : '';

    const costSettings = readTheaterCostSettings();

    // 重写时只把「这一段之前」的剧情当上下文，不然模型会以为已经写到这段了
    const history = (rewriteTarget
      ? db.prepare(`
          SELECT role, content, image_url, meta_json FROM theater_messages
          WHERE session_id = ? AND id < ?
          ORDER BY id DESC
          LIMIT ?
        `).all(session.id, Number(rewriteTarget.id), costSettings.contextLimit)
      : db.prepare(`
          SELECT role, content, image_url, meta_json FROM theater_messages
          WHERE session_id = ?
          ORDER BY id DESC
          LIMIT ?
        `).all(session.id, costSettings.contextLimit)
    ).reverse();

    const worldbook = getWorldbookContext(
      Number(script.world_id || getActiveWorldId()),
      history.map((row) => row.content).join('\n') + '\n' + action,
      3000,
      parseWorldbookIds(session.worldbook_ids)
    );

    const calendar = getCalendarContext(
      Number(script.world_id || getActiveWorldId())
    );

    const godMode = String(session.identity_role || '') === '上帝视角';

    const identityBlock = godMode
      ? '视角：上帝视角。用户不扮演任何角色，只是旁观故事，并在关键处替主角选择下一步。'
      : [
          `用户身份：${session.identity_name}，${session.identity_role}`,
          session.identity_desc ? `身份描述：${session.identity_desc}` : ''
        ].filter(Boolean).join('\n');

    const writingRules = godMode
      ? [
          '1. 用第三人称写，像小说旁白；不要用"你"来称呼读者。',
          '2. 旁白要具体、有画面感，不要总结式概括。',
          '3. 角色对白要符合角色人设。',
          '4. 可以自由描写所有角色；选项写成第三人称主角能做的事。',
          '5. 不要在正文里写任何括号注释、创作说明、推理过程，也不要写"接下来可以…"这类提示；只写故事本身。',
          '6. 旁白至少 1000 字，把这一段的动作、对话、环境和心理写足，别两三句就收。',
          '7. 这一段是两个人（或几个人）在面前互动：必须写成有来有回的对话和肢体反应，至少两轮「一个人说完/做完，另一个立刻接话、表情变了、动作跟上来」。',
          '   别写成一个人讲、另一个人安静听完；要写出停顿、抢话、追问、躲闪、靠近、退开、碰一下、没说完就低头这些小动作。',
          '8. 每个人开口都要贴合人设，句子里带出各自的目的和试探；心理描写写「谁心里怎么想、身体先做了什么反应」，不要只写旁白在解释。',
          '9. 严格按下面格式输出，不要输出 Markdown 代码块。'
        ]
      : [
          '1. 用第二人称"你"描述用户。',
          '2. 旁白要具体、有画面感，不要总结式概括。',
          '3. 角色对白要符合角色人设。',
          '4. 不要替用户做决定，不要替用户说台词。',
          '5. 不要在正文里写任何括号注释、创作说明、推理过程，也不要写"接下来可以…"这类提示；只写故事本身。',
          '6. 旁白至少 1000 字，把这一段的动作、对话、环境和心理写足，别两三句就收。',
          '7. 这一段是两个人（或几个人）在面前互动：必须写成有来有回的对话和肢体反应，至少两轮「一个人说完/做完，另一个立刻接话、表情变了、动作跟上来」。',
          '   别写成一个人讲、另一个人安静听完；要写出停顿、抢话、追问、躲闪、靠近、退开、碰一下、没说完就低头这些小动作。',
          '8. 每个人开口都要贴合人设，句子里带出各自的目的和试探；心理描写写「谁心里怎么想、身体先做了什么反应」，不要只写旁白在解释。',
          '   不要替"你"把下一步定死：把回应留给用户选，但对方要先把情绪和态度摆明白。',
          '9. 严格按下面格式输出，不要输出 Markdown 代码块。'
        ];

    const systemPrompt = [
      '你是一个互动小说 / 跑团 GM。',
      '你需要根据剧本、角色、用户身份、历史剧情和修正规则，续写一段旁白，并给出 4 个下一步选项。',
      '',
      `剧本标题：${script.title}`,
      script.subtitle ? `副标题：${script.subtitle}` : '',
      script.premise ? `背景：${script.premise}` : '',
      script.rules ? `世界规则：${script.rules}` : '',
      '',
      identityBlock,
      '',
      `参演角色：\n${castText || '无'}`,
      '',
      `持续修正规则：\n${correctionText}`,
      refText
        ? `【她让你回顾的旧剧情】（用来对齐前面发生过的事，别跟它们矛盾）\n${refText}`
        : '',
      memoryText
        ? `【这个剧场一直要记住的事】（每一段都要遵守，不能说忘就忘）\n${memoryText}`
        : '',
      worldbook.text ? `【世界书】\n${trimWorldbook(worldbook.text, WORLDBOOK_MAX_CHARS)}` : '',
      calendar ? calendar : '',
      '',
      direction ? `用户希望的剧情走向（参考用，不要直接照抄，也不要说破）：\n${direction}` : '',
      '',
      '写作要求：',
      ...writingRules,
      '【旁白】',
      '本段剧情',
      '【选项】',
      'A. 选项一',
      'B. 选项二',
      'C. 选项三',
      'D. 选项四'
    ].filter(Boolean).join('\n');

    const messages = [
      { role: 'system', content: systemPrompt }
    ];

    // 精简模式下：最近 8 条剧情原样，更早的只留开头 160 字。
    // 选项（options）本来就不进提示词，所以不占这 8 个名额。
    const leanOn = costSettings.lean === '1';
    const promptRowIndexes = [];

    history.forEach((row, index) => {
      if (historyToPrompt(row)) promptRowIndexes.push(index);
    });

    const olderCount = Math.max(0, promptRowIndexes.length - LEAN_KEEP_RECENT);
    const oldRowIndexes = new Set(
      leanOn ? promptRowIndexes.slice(0, olderCount) : []
    );

    history.forEach((row, index) => {
      const content = oldRowIndexes.has(index)
        ? leanHistoryContent(row.content)
        : row.content;

      if (row.role === 'user') {
        messages.push({ role: 'user', content });
      } else if (row.role === 'narration' || row.role === 'character') {
        // 历史里的旁白补回【旁白】标记，让模型照着格式学，
        // 不然它会以为上一轮就是纯散文，自己也只写散文、不给选项。
        messages.push({
          role: 'assistant',
          content: '【旁白】\n' + content
        });
      } else if (row.role === 'dice') {
        messages.push({ role: 'system', content: '[投掷结果] ' + content });
      } else if (row.role === 'narrator') {
        // 被隐藏的插画是她明确否定的那张，别再喂给模型带偏画面
        const imageMeta = safeJsonParse(row.meta_json, {});

        if (!(imageMeta && imageMeta.hidden === true)) {
          // 之前生成的插画只作为画面参考，不进正文
          messages.push({
            role: 'system',
            content: '[本段插画] ' + String(content || '').slice(0, 200)
          });
        }
      }
    });

    // 结尾再提醒一次格式，模型对最后一条指令更敏感
    messages.push({
      role: 'system',
      content: '格式提醒：本次回复必须包含【旁白】和【选项】两部分，【选项】下面必须有 A/B/C/D 四行，不能省略标记。'
    });

    const payload = {
      model: modelRow.model,
      messages,
      temperature: Number(modelRow.temperature ?? 0.8)
    };

    // 输出额度：不再无条件 3000。4 个选项写得完就行，
    // 但也不能压到 1200 以下，不然长旁白会被截断。
    const configuredTokens = Number(modelRow.max_tokens) || 0;
    payload.max_tokens = Math.min(Math.max(configuredTokens, 2000), 4000);

    const started = Date.now();

    try {
      // 推理模型会把额度花在思考上、正文为空，requestChat 里会自动翻额度重试；
      // retryOnLength：正文被截断（写了一半就断）也会加额度重来一次，避免只有几百字
      const { content: rawReply, data } = await requestChat(modelRow, payload, {
        timeoutMs: 90000,
        usageSource: 'theater',
        retryOnLength: true
      });

      const parsed = parseTheaterJson(rawReply);

      // 正文是空的就当这次没生成成功：别把一条空旁白写进剧情，
      // 前端也才能撤掉那句话、给出「再次生成」。
      if (!String(parsed.narration || '').trim()) {
        throw new Error('模型没有返回剧情内容');
      }

      let finalOptions = Array.isArray(parsed.options)
        ? parsed.options
        : [];

      if (!finalOptions.length) {
        finalOptions = await generateTheaterOptions(
          modelRow,
          script,
          session,
          parsed.narration,
          history
        );
      }

      // 原始回复只留在日志里，不写进数据库（每一轮 4KB，攒起来很占地方）
      const meta = {
        provider: modelRow.name,
        model: modelRow.model,
        usage: data.usage || null,
        latency_ms: Date.now() - started,
        context_messages: history.length,
        world_id: Number(script.world_id || getActiveWorldId()),
        worldbook_hits: worldbook.count,
        worldbook_titles: worldbook.hits
      };

      // 旁白 + 选项 + 更新时间必须一起成功，
      // 不然中途被打断就会留下「有旁白没选项」的半截回合
      const writeTurn = db.prepare(`
        INSERT INTO theater_messages
          (session_id, role, content, meta_json)
        VALUES (?, 'narration', ?, ?)
      `);

      const writeOptions = db.prepare(`
        INSERT INTO theater_messages
          (session_id, role, content, meta_json)
        VALUES (?, 'options', '下一步', ?)
      `);

      const touchSession = db.prepare(`
        UPDATE theater_sessions
        SET updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `);

      let narrationResult = null;
      let narrationId = 0;
      let optionsRow = null;

      db.exec('BEGIN');

      try {
        if (rewriteTarget) {
          // 重写：旁白原地换掉，旧内容记进 meta 里（留个底）
          const oldMeta = safeJsonParse(rewriteTarget.meta_json, {});
          const previous = Array.isArray(oldMeta.rewritten_previous)
            ? oldMeta.rewritten_previous.slice(-4)
            : [];

          previous.push({
            content: rewriteTarget.content,
            at: rewriteTarget.updated_at || rewriteTarget.created_at || ''
          });

          meta.rewritten_previous = previous;
          meta.rewritten_at = new Date().toISOString();

          db.prepare(`
            UPDATE theater_messages
            SET content = ?, meta_json = ?
            WHERE id = ?
          `).run(
            parsed.narration,
            JSON.stringify(meta),
            Number(rewriteTarget.id)
          );

          narrationId = Number(rewriteTarget.id);
        } else {
          narrationResult = writeTurn.run(
            session.id,
            parsed.narration,
            JSON.stringify(meta)
          );

          narrationId = Number(narrationResult.lastInsertRowid);
        }

        // 重写时选项走「追加一版」，旧的版本还留着能翻回去
        // 每一版都记下当时配的旁白，翻版本时旁白跟着变
        if (rewriteTarget) {
          const oldVersions = optionRowsOfNarration(session.id, narrationId);

          oldVersions.forEach((row) => {
            const rowMeta = safeJsonParse(row.meta_json, {});

            if (rowMeta.narration) return;

            rowMeta.narration = rewriteTarget.content;
            db.prepare(`
              UPDATE theater_messages SET meta_json = ? WHERE id = ?
            `).run(JSON.stringify(rowMeta), Number(row.id));
          });
        }

        const optionsRowResult = writeOptions.run(
          session.id,
          JSON.stringify({
            options: finalOptions,
            narration_id: narrationId,
            version: rewriteTarget
              ? nextOptionVersion(session.id, narrationId)
              : 1,
            source: rewriteTarget ? 'rewrite' : 'next',
            narration: rewriteTarget ? parsed.narration : ''
          })
        );

        optionsRow = db.prepare('SELECT * FROM theater_messages WHERE id = ?')
          .get(Number(optionsRowResult.lastInsertRowid));

        touchSession.run(session.id);
        db.exec('COMMIT');
      } catch (writeError) {
        db.exec('ROLLBACK');
        throw writeError;
      }

      res.json({
        ok: true,
        narration: db.prepare('SELECT * FROM theater_messages WHERE id = ?')
          .get(narrationId),
        options: optionsRow
      });
    } catch (error) {
      // 模型没接上：把刚才那条没被回复的行动删掉，前端重试时再重新写入
      if (pendingUserId) {
        try {
          db.prepare('DELETE FROM theater_messages WHERE id = ?').run(pendingUserId);
        } catch (cleanupError) {}
      }

      // requestChat 已经把人话写进 message 了，这里原样带出去
      res.status(error.status || 500).json({
        error: error.name === 'AbortError' ? '剧场生成超时' : error.message
      });
    }
  });
  // 画图前先问一次：这次会自动套用哪几张参考图，各自叫什么
  app.get('/api/theater/sessions/:id/references', (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const script = db.prepare('SELECT * FROM theater_scripts WHERE id = ?')
      .get(session.script_id);

    let characterId = Number(req.query.character_id || 0);

    if (!characterId && script) {
      const castIds = safeJsonParse(script.cast_ids, []);
      characterId = Number(castIds[0] || 0);
    }

    // 画图弹窗里让她选「这次画谁」：参考图要按被画的人重新排第一张
    const castIds = safeJsonParse(script && script.cast_ids, [])
      .map((id) => Number(id))
      .filter(Boolean);

    const castList = castIds.map((id) => {
      const row = db.prepare('SELECT id, name FROM characters WHERE id = ?').get(id);
      return row ? { id: Number(row.id), name: cleanText(row.name) } : null;
    }).filter(Boolean);

    // 弹窗里按名字把角色和参考图对上：提示词里写「花雪一」就用花雪一那张，
    // 写「不死途」就用不死途那张，所以这里把每张图属于谁一起带出去
    const sceneRefs = buildSceneReferences(session, characterId);

    res.json({
      images: sceneRefs.refImages.map((url) => ({
        url: url,
        label: sceneRefs.refLabels[url] || '',
        source: sceneRefs.refSources[url] || '',
        owner: sceneRefs.refOwners[url] || ''
      })),
      order: sceneRefs.detail.reference_order || [],
      character_id: characterId || 0,
      cast: castList.map((item) => Object.assign({}, item, {
        ref_count: (sceneRefs.detail.character_refs_by_owner || {})[item.name]
          ? sceneRefs.detail.character_refs_by_owner[item.name].length
          : 0
      })),
      identity_name: cleanText(sceneRefs.detail.identity_name)
    });
  });

  // 给当前这一幕生成一张插画，作为一条带图消息进对话流
  app.post('/api/theater/sessions/:id/image', async (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const script = db.prepare('SELECT * FROM theater_scripts WHERE id = ?')
      .get(session.script_id);

    if (!script) {
      return res.status(404).json({ error: '剧本不存在' });
    }

    const body = req.body || {};

    const modelRow = imageModelRow(Number(body.model_id || 0));

    if (!modelRow) {
      return res.status(400).json({
        error: '还没有设置生图模型。去「模型设置」里选一个支持生图的模型。'
      });
    }

    const requestedSize = cleanText(body.size);
    const size = /^\d{3,5}x\d{3,5}$/.test(requestedSize)
      ? requestedSize
      : '1024x1024';

    let prompt = cleanText(body.prompt).slice(0, 400);
    // 她只写了一句「想看什么」（比如「想看她在雪里回头」）时，不当完整提示词用，
    // 留着跟剧情一起交给文本模型写完整英文画面描述
    const wish = cleanText(body.wish).slice(0, 300);
    let autoPrompted = false;
    let autoPromptError = '';

    // 不写描述就让模型按最近剧情自己写一句画面；
    // 只写了一句 short wish 的也走这条，让她写的那句进到剧情上下文里
    if (!prompt) {
      if (!recentSceneRows(session.id, 10).length) {
        return res.status(400).json({
          error: '这一章还没有剧情内容，先让故事跑几轮再画'
        });
      }

      if (!textModelRow()) {
        return res.status(400).json({
          error: '还没有配置文本模型，没法自动写画面描述；你可以自己写一句再生成'
        });
      }

      try {
        prompt = await writeImagePrompt(session, script, null, modelRow, wish);
        autoPrompted = true;
      } catch (error) {
        console.error('[剧场生图] 自动写描述失败，改用剧情原文兜底：' + (error && error.message));

        const fallback = fallbackImagePrompt(session);

        if (!fallback) {
          return res.status(error.status || 502).json({
            error: '自动写画面描述失败：' + error.message + '；你也可以自己写一句描述再生成'
          });
        }

        prompt = fallback;
        autoPrompted = true;
        // 兜底成功也把原因带回去：下次生成可以直接复用上一句描述，省掉这一步
        autoPromptError = cleanText(error && error.message).slice(0, 160);
      }
    }

    // 她写的中文名字要翻成英文后才能发给模型，但「点了谁的名」得按原文认：
    // 先按原文认一遍角色，翻完英文再认一遍
    const mentionedBefore = mentionedCastNames(prompt, script);

    // NAI 只吃英文：她写的画面描述如果是中文，先翻成英文标签再发，
    // 没翻成也不拦着——生图接口里还有一层翻译/去中文的保底
    let promptTranslated = false;

    if (prompt && /^nai-diffusion-/i.test(cleanText(modelRow.model)) &&
        /[\u4e00-\u9fff]/.test(prompt)) {
      prompt = await translateScenePrompt(prompt, mentionedBefore);
      promptTranslated = Boolean(translateScenePrompt.lastOk) &&
        !/[\u4e00-\u9fff]/.test(cleanText(prompt));
    }

    // 翻译可能把人名意译没了，英文里再认一遍
    const mentionedCast = mentionedBefore.slice();
    mentionedCastNames(prompt, script).forEach((name) => {
      if (!mentionedCast.includes(name)) mentionedCast.push(name);
    });

    // 翻译时要求人名写成固定的 Character A / Character B，这里记下「谁对应哪个写法」，
    // 写参考图说明时用同一套别名
    const aliasMap = {};
    mentionedCast.forEach((name, index) => {
      aliasMap[name] = 'Character ' + String.fromCharCode(65 + index);
    });

    // 只在她确实写了中文名、要翻译时才补这段英文别名提示；
    // 英文提示词里夹中文名会被 NAI 删掉，反而把意思弄乱；
    // 「谁对应哪张图」由后面的 referenceOwnerNote 一并写清，这里只补别名
    if (mentionedBefore.length && promptTranslated) {
      const aliasList = mentionedBefore.map((name) => aliasMap[name]);
      const marker = mentionedBefore.length > 1
        ? '(' + aliasList.join(' / ') + ' are different people with their own reference image)'
        : '(' + aliasList[0] + ' looks like the reference image)';
      if (prompt && !prompt.includes(marker)) prompt = marker + ' ' + prompt;
    }

    // 参考图默认给剧本里的第一个角色，也可以显式传 character_id
    let characterId = Number(body.character_id || 0);

    if (!characterId) {
      const castIds = safeJsonParse(script.cast_ids, []);
      characterId = Number(castIds[0] || 0);
    }

    const sceneRefs = buildSceneReferences(session, characterId, mentionedCast);
    const characterRow = characterId
      ? db.prepare('SELECT name FROM characters WHERE id = ?').get(characterId)
      : null;
    const characterName = cleanText(characterRow && characterRow.name);

    // 前端明确挑了图就严格按她挑的来：一张都没勾就是 0 张，不许偷偷补全
    const refsPicked = body.refs_picked === true || Array.isArray(body.ref_images);

    // 挑选只决定「发哪几张」，说明按地址从剧本里补回来；
    // 前端如果传的是 { url, owner } 也认，owner 以页面当时显示的为准
    const pickedRefs = refsPicked
      ? (Array.isArray(body.ref_images) ? body.ref_images : [])
        .map((item) => {
          if (item && typeof item === 'object') {
            return {
              url: cleanText(item.url),
              owner: cleanText(item.owner)
            };
          }

          return { url: cleanText(item), owner: '' };
        })
        .filter((item) => item.url)
      : [];
    const pickedOwners = {};

    pickedRefs.forEach((item) => {
      if (item.url && item.owner) pickedOwners[item.url] = item.owner;
    });

    Object.keys(pickedOwners).forEach((url) => {
      if (!sceneRefs.refOwners[url]) sceneRefs.refOwners[url] = pickedOwners[url];
    });

    const refImages = refsPicked
      ? pickedRefs.map((item) => item.url)
      : sceneRefs.refImages;

    // 参考图各自是谁：多角色时把「哪张是谁」写进画面描述，
    // 画「花雪一靠在不死途肩上」时模型才知道两张脸分别对应谁
    const ownerNote = referenceOwnerNote(
      refImages,
      sceneRefs.refOwners,
      sceneRefs.refLabels,
      aliasMap,
      /^nai-diffusion-/i.test(cleanText(modelRow.model))
    );

    if (ownerNote && prompt && !prompt.includes(ownerNote)) {
      prompt = ownerNote + ' ' + prompt;
    }

    // 每张图的说明带上「属于谁」：花雪一（红衣版），不靠模型猜
    const refPayload = refImages.map((url) => {
      const parts = [];

      if (sceneRefs.refOwners[url]) parts.push(sceneRefs.refOwners[url]);
      if (sceneRefs.refLabels[url]) parts.push(sceneRefs.refLabels[url]);

      return parts.length
        ? { url: url, label: parts.join('：') }
        : url;
    });

    let result = null;

    try {
      result = await requestTheaterImage({
        prompt,
        size,
        // 有拼好的参考图就显式传，生图接口优先用它
        ref_images: refPayload.length ? refPayload : undefined,
        character_id: characterId || undefined,
        model_id: Number(body.model_id || 0) || undefined
      }, req.headers.cookie);
    } catch (error) {
      return res.status(502).json({ error: error.message });
    }

    if (!result.ok) {
      const rawMessage = cleanText(result.data && result.data.error) ||
        cleanText(result.text);

      const message = /"error"\s*:/.test(rawMessage)
        ? imageErrorMessage(rawMessage)
        : (rawMessage || '生图失败');

      return res.status(result.status === 400 ? 400 : 502)
        .json({ error: message });
    }

    const url = cleanText(result.data && result.data.url);

    if (!url) {
      return res.status(502).json({ error: '生图接口没有返回图片地址' });
    }

    const withReference = !!(result.data && result.data.with_reference);
    const referenceOrder = Array.isArray(sceneRefs.detail.reference_order)
      ? sceneRefs.detail.reference_order
      : [];
    const referenceError = cleanText(result.data && result.data.reference_error).slice(0, 200);

    const meta = {
      kind: 'image',
      provider: modelRow.name,
      model: modelRow.model,
      size,
      with_reference: withReference,
      auto_prompted: autoPrompted,
      character_id: characterId || 0,
      character_name: characterName
    };

    // 记一下这次参考图是从哪来的，排查「为什么没套上我的设定图」时有用
    if (refImages.length) {
      meta.reference_sources = sceneRefs.sources.slice();
      meta.reference_count = refImages.length;
      meta.reference_order = referenceOrder;
      meta.reference_labels = refImages
        .map((url) => sceneRefs.refLabels[url] || '')
        .filter(Boolean);
      meta.reference_owners = refImages
        .map((url) => sceneRefs.refOwners[url] || '')
        .filter(Boolean);
    } else {
      // 一张都没有：把「为什么没有」记下来，前端原样说给她听，省得她一直猜
      meta.reference_count = 0;
      meta.reference_missing = sceneRefs.detail || {};
    }

    // 有参考图却没套上时，把原因一起留在消息里，前端好如实告诉她
    if (!withReference && referenceError) {
      meta.reference_error = referenceError;
    }

    const inserted = db.prepare(`
      INSERT INTO theater_messages
        (session_id, role, content, image_url, meta_json)
      VALUES (?, 'narrator', ?, ?, ?)
    `).run(session.id, prompt, url, JSON.stringify(meta));

    db.prepare(`
      UPDATE theater_sessions
      SET updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(session.id);

    const message = db.prepare('SELECT * FROM theater_messages WHERE id = ?')
      .get(Number(inserted.lastInsertRowid));

    const imageResponse = {
      ok: true,
      message,
      prompt,
      auto_prompted: autoPrompted,
      auto_prompt_error: autoPromptError,
      with_reference: withReference,
      character_id: characterId || 0,
      character_name: characterName,
      reference_owners: refImages
        .map((url) => sceneRefs.refOwners[url] || '')
        .filter(Boolean)
    };

    if (!withReference && referenceError) {
      imageResponse.reference_error = referenceError;
    }

    res.json(imageResponse);
  });

  // 只让文本模型按最近剧情 + 她想看的写一句画面描述，给前端填进输入框让她改
  // 不生成图：这一步只产出文字，让她先看一眼再决定画不画
  app.post('/api/theater/sessions/:id/image-prompt', async (req, res) => {
    const session = db.prepare('SELECT * FROM theater_sessions WHERE id = ?')
      .get(req.params.id);

    if (!session) {
      return res.status(404).json({ error: '剧场会话不存在' });
    }

    const script = db.prepare('SELECT * FROM theater_scripts WHERE id = ?')
      .get(session.script_id);

    if (!script) {
      return res.status(404).json({ error: '剧本不存在' });
    }

    if (!recentSceneRows(session.id, 10).length) {
      return res.status(400).json({ error: '这一章还没有剧情内容，先让故事跑几轮再画' });
    }

    if (!textModelRow()) {
      return res.status(400).json({
        error: '还没有配置文本模型，没法按剧情写画面描述；你可以自己写一句再生成'
      });
    }

    const body = req.body || {};
    const modelRow = imageModelRow(Number(body.model_id || 0)) || imageModelRow(0);
    const wish = cleanText(body.wish).slice(0, 300);

    // 她想要英文提示词就直接给英文；默认给中文句子，她改起来顺口
    const wantEnglish = body.english === true ||
      (modelRow && /^nai-diffusion-/i.test(cleanText(modelRow.model)));

    try {
      const prompt = await writeImagePrompt(
        session,
        script,
        null,
        wantEnglish ? modelRow : null,
        wish,
        !wantEnglish
      );

      res.json({ ok: true, prompt, wish });
    } catch (error) {
      res.status(error.status || 502).json({
        error: '按剧情写画面描述失败：' + error.message
      });
    }
  });

  // ---------- 插画消息：隐藏 / 显示 / 删除 ----------
  // 插画 = role='narrator' 的行，meta_json 里可能挂着 hidden。
  // meta_json 可能是空串或坏 JSON：读不出当空对象，写的时候也照写不误，别 500。
  function narratorMessageFor(id, sessionId) {
    const messageId = Number(id);

    if (!Number.isInteger(messageId) || messageId <= 0) return null;

    const message = db.prepare('SELECT * FROM theater_messages WHERE id = ?')
      .get(messageId);

    if (!message || String(message.role) !== 'narrator') return null;

    // 会话必须在当前世界里；前端带的 session_id 也必须对得上
    const session = db.prepare('SELECT id, world_id FROM theater_sessions WHERE id = ?')
      .get(message.session_id);

    if (!session) return null;

    if (Number(session.world_id || 0) !== Number(getActiveWorldId() || 0)) return null;

    // 前端会带当前会话 id；带了就必须对得上，免得改到别的会话的插画
    const wanted = Number(sessionId) || 0;

    if (wanted && Number(message.session_id) !== wanted) return null;

    return message;
  }

  function writeNarratorMeta(message, mutate) {
    const meta = safeJsonParse(message.meta_json, {});

    mutate(meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {});

    const value = JSON.stringify(meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {});
    db.prepare('UPDATE theater_messages SET meta_json = ? WHERE id = ?')
      .run(value, message.id);

    return db.prepare('SELECT * FROM theater_messages WHERE id = ?').get(message.id);
  }

  function hideRoute(hidden) {
    return (req, res) => {
      const body = req.body || {};
      const message = narratorMessageFor(
        req.params.id,
        body.session_id || req.query.session_id
      );

      if (!message) {
        return res.status(404).json({ error: '这条插画不存在' });
      }

      const updated = writeNarratorMeta(message, (meta) => {
        if (hidden) meta.hidden = true;
        else delete meta.hidden;
      });

      res.json({ ok: true, hidden, message: updated });
    };
  }

  app.post('/api/theater/messages/:id/hide', hideRoute(true));
  app.post('/api/theater/messages/:id/unhide', hideRoute(false));

  app.delete('/api/theater/messages/:id', (req, res) => {
    const body = req.body || {};
    const message = narratorMessageFor(
      req.params.id,
      body.session_id || req.query.session_id
    );

    if (!message) {
      return res.status(404).json({ error: '这条插画不存在' });
    }

    db.prepare('DELETE FROM theater_messages WHERE id = ? AND role = \'narrator\'')
      .run(message.id);

    res.json({ ok: true, deleted: true, id: Number(message.id) });
  });
};
