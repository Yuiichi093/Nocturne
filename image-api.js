'use strict';
// 生图：接 OpenAI 兼容的 /images/generations。
// 生成完的图存进 data/uploads，和普通上传的图一样能长期用。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { prepareV45Reference } = require('./nai-ref-image');

function register(app, db) {
  // 每个账号的图片目录不一样，只能在请求上下文里现取；
  // db.uploadsDir() 不带参数时会按当前请求的账号解析
  function uploadDir() {
    const dir = db.uploadsDir();
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function cleanText(value) {
    return String(value == null ? '' : value).trim();
  }

  const NAI_DEFAULT_NEGATIVE = 'lowres, bad anatomy, bad hands, text, watermark';
  const NAI_DEFAULT_STEPS = 28;
  const NAI_DEFAULT_SCALE = 5;
  const NAI_DEFAULT_SAMPLER = 'k_euler';
  const NAI_SAMPLERS = [
    'k_euler',
    'k_euler_ancestral',
    'k_dpmpp_2s_ancestral',
    'k_dpmpp_2m',
    'k_dpmpp_2m_sde',
    'k_dpmpp_3m_sde',
    'k_dpmpp_sde',
    'k_lms',
    'k_heun',
    'k_dpm_2',
    'k_dpm_2_ancestral',
    'k_dpm_fast',
    'k_dpm_adaptive',
    'ddim',
    'ddim_v3'
  ];

  function parseHeaders(text) {
    try {
      return JSON.parse(text || '{}') || {};
    } catch (e) {
      return {};
    }
  }

  function imageModel(id) {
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

  // 各家的 base_url 写法不一：有的带 /v1，有的不带，有的直接给到接口
  function buildUrls(baseUrl, endpoint) {
    const clean = cleanText(baseUrl).replace(/\/+$/, '');
    const tail = '/' + endpoint;

    if (clean.endsWith(tail)) return [clean];

    if (/\/v\d+$/.test(clean)) return [clean + tail];

    return [clean + '/v1' + tail, clean + tail];
  }

  // 中转 / 站点回了一整个网页（HTML）当错误页：多半是地址给错了，
  // 或者那条路径被拦下来了。给一句看得懂的话，别把 <!doctype...> 整段贴给用户
  function looksLikeHtml(text, contentType) {
    const type = String(contentType || '').toLowerCase();
    if (/text\/html|application\/xhtml/i.test(type)) return true;

    const head = String(text || '').replace(/^\uFEFF/, '').trim().slice(0, 64).toLowerCase();
    return /^<!doctype|^<html|^<head|^<body|^<!--/.test(head);
  }

  function htmlPageTitle(text) {
    const match = String(text || '').match(/<title[^>]*>([\s\S]{0,120}?)<\/title>/i);
    return match ? cleanText(match[1]) : '';
  }

  function htmlErrorText(text) {
    const title = htmlPageTitle(text).slice(0, 60);
    return '生图接口返回了一个网页（HTML' + (title ? '，标题「' + title + '」' : '') +
      '），不是图片数据：多半是 Base URL 不对，或者那条路径被站点拦住了';
  }

  // 看文件头认格式：不以 PNG/JPEG/WebP 开头的基本都是坏图或错误页
  function sniffImageExt(buffer) {
    if (!buffer || buffer.length < 12) return '';

    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return '.png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return '.jpg';
    if (buffer.slice(0, 4).toString('latin1') === 'RIFF' &&
        buffer.slice(8, 12).toString('latin1') === 'WEBP') return '.webp';

    return '';
  }

  function saveImage(buffer, ext) {
    // 以真实文件头为准，避免把 jpg 存成 .png 打不开
    const sniffed = sniffImageExt(buffer);

    const safeExt = sniffed || ([ '.png', '.jpg', '.jpeg', '.webp' ].includes(ext)
      ? ext
      : '.png');
    const name = Date.now() + '-' + crypto.randomBytes(4).toString('hex') + safeExt;
    fs.writeFileSync(path.join(uploadDir(), name), buffer);
    return '/uploads/' + name;
  }

  // 把一个参考图地址变成可上传的文件；不认识 / 不存在 / 重复的都丢掉
  function refEntry(url, existing) {
    let clean = cleanText(url);

    if (!clean) return null;

    const original = clean;

    // 老数据里可能存的是 http 开头的完整地址，取 pathname 再判断
    if (/^https?:\/\//i.test(clean)) {
      try {
        clean = new URL(clean).pathname || '';
      } catch (e) {
        return null;
      }
    }

    if (!clean.startsWith('/uploads/')) return null;

    const file = path.join(uploadDir(), path.basename(clean));

    if (!fs.existsSync(file)) return null;

    if (existing.some((item) => item.file === file)) return null;

    return {
      file,
      name: path.basename(file),
      url: original,
      mime: 'image/' + (path.extname(file).slice(1).toLowerCase() || 'png')
        .replace('jpg', 'jpeg')
    };
  }

  // 参考图：角色自己的（可以多张）+ 它的用户人设的（也可以多张）
  function referenceImages(characterId) {
    const files = [];

    function push(url) {
      const entry = refEntry(url, files);
      if (entry) files.push(entry);
    }

    function pushOwner(ownerType, ownerId, legacyUrl) {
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

      if (rows.length) {
        rows.forEach((row) => {
          const entry = refEntry(row.image_url, files);

          if (!entry) return;

          const label = cleanText(row.label);

          if (label) entry.label = label;

          files.push(entry);
        });
      } else {
        push(legacyUrl);
      }
    }

    if (characterId) {
      const character = db.prepare('SELECT * FROM characters WHERE id = ?')
        .get(characterId);

      if (character) {
        pushOwner('character', character.id, character.ref_image);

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

        if (persona) pushOwner('persona', persona.id, persona.ref_image);
      }
    }

    // 一下子塞太多参考图有的家会拒，最多四张
    return files.slice(0, 4);
  }

  // 显式指定参考图（剧场身份卡 + 角色设定图拼好的列表）：有就优先用它
  function referenceImagesFromUrls(urls) {
    const files = [];

    if (!Array.isArray(urls)) return files;

    urls.forEach((item) => {
      // 也能收 { url, label }：她写的说明跟着一起带给模型
      const url = typeof item === 'string' ? item : (item && item.url);
      const entry = refEntry(url, files);

      if (!entry) return;

      if (item && typeof item === 'object' && item.label) {
        entry.label = cleanText(item.label);
      }

      files.push(entry);
    });

    // 她挑了几张就发几张，不收窄到 4 张
    return files;
  }

  // 有的平台 HTTP 200 但 body 里是错误（魔搭就是 errors.message），别当成「返回格式不认识」
  // NAI 系列模型只认英文提示词：中文会被站点直接拒掉（"含不受支持的中文字符"）。
  // 所以发过去之前先检查，必要的话用文本模型翻成英文。
  function hasChinese(text) {
    return /[\u4e00-\u9fff]/.test(String(text || ''));
  }

  function isNaiModel(modelName) {
    return /^nai-diffusion-/i.test(cleanText(modelName));
  }

  // 把 NAI 模型的英文要求翻译成人话；不是这类报错就原样返回
  function naiPromptHint(message) {
    const text = cleanText(message);

    if (/不支持的?中文字符|中文.*(字符|提示词)|CJK|only.*English|English.*only/i.test(text) &&
        /prompt|提示词/i.test(text)) {
      return '这个模型只接受英文提示词：把画面描述换成英文标签或英文句子再试' +
        '（例如：a red apple on a white table, simple background）';
    }

    if (/Error encoding v4 director references|director reference|non-200 response: 400/i.test(text)) {
      return 'NAI 精准参考要求参考图是固定画布（1024×1536 / 1536×1024 / 1472×1472），' +
        '图没对上尺寸就被拒了；已自动缩放重试过一次还不行的话，换张方形或竖版图再试';
    }

    return text;
  }

  function imageApiError(data) {
    if (!data) return '';

    const errors = data.errors || data.error;

    if (!errors) return '';

    const message = typeof errors === 'string'
      ? errors
      : (errors.message || errors.code || '');

    const text = cleanText(message);

    if (/authentication|unauthorized|invalid.*token|api[ _]key/i.test(text)) {
      return 'API Key 不对或者没权限：' + text.slice(0, 120);
    }

    if (/balance|quota|insufficient/i.test(text)) {
      return '平台说额度不够：' + text.slice(0, 120);
    }

    // 参考图被平台无视/拒收时常见的说法，翻译成人话
    if (/unknown (parameter|field)|unrecognized|unexpected (keyword|parameter)|invalid.*image|not support/i.test(text)) {
      return '这个模型不认图里的内容（可能不支持带参考图），只按文字画了';
    }

    if (/不支持的?中文字符|中文.*(字符|提示词)|CJK/i.test(text) && /prompt|提示词/i.test(text)) {
      return naiPromptHint(text);
    }

    return text ? '生图接口报错：' + text.slice(0, 160) : '';
  }

  // 魔搭这类平台：提交后不直接给图，只回一个 task_id，得再轮询任务接口。
  // 轮询时带上 X-ModelScope-Task-Type: image_generation，否则拿不到结果。
  async function pollAsyncImage(modelRow, headers, taskId, waitMsOverride) {
    const base = cleanText(modelRow.base_url).replace(/\/+$/, '');
    const root = base.replace(/\/v\d+$/, '');
    const candidates = [base + '/tasks/' + encodeURIComponent(taskId)];
    if (root !== base) candidates.push(root + '/v1/tasks/' + encodeURIComponent(taskId));

    const pollHeaders = { ...headers, 'X-ModelScope-Task-Type': 'image_generation' };

    // 带参考图的单子普遍更慢，超时等太久；纯文字的还是两分半
    const waitMs = Number(waitMsOverride || process.env.ROLEPHONE_POLL_MS || 0) || 170000;
    const deadline = Date.now() + waitMs;
    let lastStatus = '';

    while (Date.now() < deadline) {
      for (const url of candidates) {
        try {
          const response = await fetch(url, { method: 'GET', headers: pollHeaders });
          const text = await response.text();

          if (!response.ok) {
            lastStatus = text.slice(0, 160);
            continue;
          }

          let data = null;
          try { data = JSON.parse(text); } catch (e) {}

          const status = cleanText(data && data.task_status).toUpperCase();
          lastStatus = status || lastStatus;

          if (status === 'SUCCEED') {
            // 各家的成功响应长得不一样：output 可能是链接、数组、对象，
            // 也可能直接把 data[0].url / data[0].b64_json 放在顶层
            const links = collectImageLinks(data);

            if (!links.length) {
              throw new Error('生图任务成功，但返回里没找到图片：' +
                cleanText(text).slice(0, 160));
            }

            const link = links[0];

            // base64 直返的不用再去下载
            if (link.startsWith('data:')) {
              return saveImage(
                Buffer.from(link.slice(link.indexOf(',') + 1), 'base64'),
                '.png'
              );
            }

            const imageResponse = await fetch(link);
            const buffer = Buffer.from(await imageResponse.arrayBuffer());

            // 有时候「成功」了但图是空的：别把 0 字节当成一张黑图存下来
            if (!buffer.length) {
              throw new Error('任务成功但下载回来的图是空的：' + link.slice(0, 120));
            }

            return saveImage(buffer, '.png');
          }

          if (status === 'FAILED') {
            const detail = describeTaskError(data);
            throw new Error('生图任务失败：' + (detail || '平台没给原因').slice(0, 120));
          }

          break; // 这个地址通了但还在跑，直接等下一轮
        } catch (error) {
          // 任务已经结束的结论直接抛；网络抖动只是记一下接着试
          if (/任务/.test(error.message || '')) throw error;
          lastStatus = error.message || lastStatus;
        }
      }

      await new Promise((resolve) => setTimeout(resolve, 2500));
    }

    throw new Error('生图任务等待超时（' + (lastStatus || '还在跑') + '），稍后去任务里看结果');
  }

  // 没有 /images/edits 的平台（魔搭这类）：参考图可以走异步任务 + image_url 参数。
  // 先提交一个任务，再轮询拿结果；这条路不通就老实退回纯文字生成。
  // 从任务结果里翻出图片链接：output 是链接/数组/对象，或者顶层 data[0].url
  function collectImageLinks(data) {
    const links = [];
    const push = (value) => {
      if (Array.isArray(value)) {
        value.forEach(push);
        return;
      }

      const text = cleanText(value);
      if (text && /^https?:\/\//i.test(text)) links.push(text);
    };

    const output = data && data.output;

    if (Array.isArray(output)) {
      output.forEach(push);
    } else if (output && typeof output === 'object') {
      push(output.image_url);
      push(output.url);
      if (Array.isArray(output.images)) output.images.forEach(push);
    } else {
      push(output);
    }

    push(data && data.image_url);
    push(data && data.url);

    // 有的中转把图放在 data.images / data.image_urls / data.urls 里
    if (data && data.data && typeof data.data === 'object' && !Array.isArray(data.data)) {
      const box = data.data;
      push(box.image_url);
      push(box.url);
      push(box.image);
      push(box.images);
      push(box.image_urls);
      push(box.urls);
      push(box.output_images);
    }

    if (Array.isArray(data && data.images)) data.images.forEach(push);
    if (Array.isArray(data && data.image_urls)) data.image_urls.forEach(push);
    if (Array.isArray(data && data.urls)) data.urls.forEach(push);

    // 魔搭实际返回：output_images: ["https://..."]，input.outputs 是空对象
    if (Array.isArray(data && data.output_images)) {
      data.output_images.forEach(push);
    }

    push(data && data.output_image);

    const rows = data && data.data;

    if (Array.isArray(rows)) {
      rows.forEach((row) => {
        push(row && row.url);
        push(row && row.image_url);
      });
    }

    // 也接受 base64 直返：落盘后给个本地地址
    const b64 = (Array.isArray(rows) && rows[0] && rows[0].b64_json) ||
      (data && data.b64_json);

    if (!links.length && b64) {
      links.push('data:image/png;base64,' + cleanText(b64));
    }

    return links;
  }

  // 任务失败时把平台的原话压成一句
  function describeTaskError(data) {
    const raw = data && (data.message || data.error || data.errors);

    if (!raw) return '';

    if (typeof raw === 'string') return raw;

    if (Array.isArray(raw)) return raw.map((item) => item && (item.message || item)).join('；');

    return cleanText(raw.message || raw.code || JSON.stringify(raw));
  }

  // 参考图优先走「内嵌 base64」：图只出现在这一次请求里，不会变成任何公开地址。
  // 平台不认 base64 时才退回公网链接（手机本地的 /uploads 平台本来就取不到）。
  function refToImageUrl(ref) {
    const direct = cleanText(ref.url);

    if (/^https?:\/\//i.test(direct) && !/\/uploads\//.test(direct)) {
      return direct;
    }

    try {
      const buffer = fs.readFileSync(ref.file);
      const mime = cleanText(ref.mime) || 'image/png';
      return 'data:' + mime + ';base64,' + buffer.toString('base64');
    } catch (e) {
      return '';
    }
  }

  // 一层参考图 = 一组 image_url（要么全是 base64，要么全是链接）
  function referenceCandidates(refs) {
    const embedded = refs.map(refToImageUrl).filter((url) => url.startsWith('data:'));

    if (embedded.length) return [embedded];

    const linked = refs
      .map((ref) => cleanText(ref.url))
      .filter((url) => /^https?:\/\//i.test(url));

    return linked.length ? [linked] : [];
  }

  // NAI 的精准参考（Precise Reference）只对 V4.5 和 V5 Full / Curated 开放。
  // V5 Full Medium 与 V4 全系不支持，别把参考图发给它们。
  function naiPreciseReferenceModel(model) {
    return /^nai-diffusion-(4-5-(full|curated)|5-(full|curated))$/i
      .test(cleanText(model));
  }

  function naiModel(model) {
    return /^nai-diffusion-/i.test(cleanText(model));
  }

  // 画师串 / 画风串只拼在描述前面，不替她改写法；已经原样写在描述里就不重复拼
  function naiPrompt(modelRow, prompt) {
    const text = String(prompt || '');
    const heads = [];

    const artist = cleanText(modelRow && modelRow.nai_artist);
    const style = cleanText(modelRow && modelRow.style_prompt);

    if (artist && !text.includes(artist)) heads.push(artist);
    if (style && !text.includes(style)) heads.push(style);

    return heads.length ? heads.join(', ') + ', ' + text : text;
  }

  // 画风串：所有生图模型都生效，拼在提示词最前面
  function withStylePrompt(modelRow, prompt) {
    const style = cleanText(modelRow && modelRow.style_prompt);

    if (!style || String(prompt || '').includes(style)) return prompt;

    return style + ', ' + prompt;
  }

  // 和默认值完全一样时继续走原来的接口，别因为点开保存过一次就换了路
  function naiSettingsConfigured(modelRow) {
    return Boolean(
      cleanText(modelRow.nai_artist) ||
      cleanText(modelRow.nai_negative) ||
      cleanText(modelRow.nai_seed) ||
      (Number(modelRow.nai_steps) !== NAI_DEFAULT_STEPS) ||
      (Number(modelRow.nai_scale) !== NAI_DEFAULT_SCALE) ||
      (cleanText(modelRow.nai_sampler) !== NAI_DEFAULT_SAMPLER)
    );
  }

  function naiStepsValue(modelRow) {
    const steps = Number(modelRow.nai_steps);

    if (!Number.isFinite(steps)) return NAI_DEFAULT_STEPS;

    return Math.min(50, Math.max(1, Math.round(steps)));
  }

  function naiScaleValue(modelRow) {
    const scale = Number(modelRow.nai_scale);

    if (!Number.isFinite(scale)) return NAI_DEFAULT_SCALE;

    return Math.min(20, Math.max(0, scale));
  }

  function naiSamplerValue(modelRow) {
    const sampler = cleanText(modelRow.nai_sampler);

    return NAI_SAMPLERS.includes(sampler) ? sampler : NAI_DEFAULT_SAMPLER;
  }

  function naiSeedValue(modelRow) {
    const seed = cleanText(modelRow.nai_seed);

    if (/^\d{1,10}$/.test(seed) && Number(seed) <= 4294967295) {
      return Number(seed);
    }

    return Math.floor(Math.random() * 4294967295);
  }

  // V5 用「character_mainoutfit」才能连服装一起参考；V4.5 只有 character。
  function naiReferenceType(model) {
    return /^nai-diffusion-5-/i.test(cleanText(model))
      ? 'character_mainoutfit'
      : 'character';
  }

  function naiDimensions(size) {
    const match = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(cleanText(size));

    if (!match) return { width: 832, height: 1216 };

    const width = Number(match[1]);
    const height = Number(match[2]);

    if (!width || !height) return { width: 832, height: 1216 };

    return { width, height };
  }

  // NAI 原生生图回来的是一整个 ZIP（里面是 image_0.png）。
  // 这里从 ZIP 的中央目录里取第一张图，不引新依赖；不是图片就报错，
  // 不会把压缩包当成图片存下来。
  function extractZipImage(buffer) {
    if (!buffer || buffer.length < 22) return null;

    const rawExt = sniffImageExt(buffer);

    if (rawExt) return { buffer, ext: rawExt };

    const eocd = buffer.lastIndexOf(
      Buffer.from([0x50, 0x4b, 0x05, 0x06])
    );

    if (eocd < 0) return null;

    const count = buffer.readUInt16LE(eocd + 10);
    let offset = buffer.readUInt32LE(eocd + 16);

    for (let i = 0; i < count; i += 1) {
      if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
        return null;
      }

      const method = buffer.readUInt16LE(offset + 10);
      const compressedSize = buffer.readUInt32LE(offset + 20);
      const nameLength = buffer.readUInt16LE(offset + 28);
      const extraLength = buffer.readUInt16LE(offset + 30);
      const commentLength = buffer.readUInt16LE(offset + 32);
      const localOffset = buffer.readUInt32LE(offset + 42);
      const name = buffer.slice(offset + 46, offset + 46 + nameLength).toString('utf8');

      if (/\.(png|jpe?g|webp)$/i.test(name)) {
        if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
          return null;
        }

        const localNameLength = buffer.readUInt16LE(localOffset + 26);
        const localExtraLength = buffer.readUInt16LE(localOffset + 28);
        const start = localOffset + 30 + localNameLength + localExtraLength;
        const compressed = buffer.slice(start, start + compressedSize);
        let data = null;

        try {
          if (method === 0) data = compressed;
          else if (method === 8) data = zlib.inflateRawSync(compressed);
        } catch (e) {
          return null;
        }

        if (!data) return null;

        const ext = sniffImageExt(data);

        return ext ? { buffer: data, ext } : null;
      }

      offset += 46 + nameLength + extraLength + commentLength;
    }

    return null;
  }

  function naiErrorText(text) {
    const raw = cleanText(text);

    if (!raw) return '';

    try {
      const data = JSON.parse(raw);
      return imageApiError(data) || cleanText(data && data.message) ||
        cleanText(data && data.error && data.error.message) || raw.slice(0, 300);
    } catch (e) {
      return raw.slice(0, 300);
    }
  }

  // 站点自己的 OpenAI Chat 生图格式：最后一条 user 消息的 content 是一个 JSON 字符串，
  // 内层字段 prompt / size [w,h] / character_references 等；参考图走 character_references
  // （V4.5 支持 character / style / character&style，服务端自己缩放到 1024×1536 黑底画布）。
  // 这是空悲切这类中转文档里写明的「精准参考」用法，原生 /ai/generate-image 反而收不稳。
  // NovelAI 官方桌面端的精准参考上传方式：multipart，一个 request JSON 分块
  // （不带 filename）+ 每张参考图一个 director_ref_N 分块；JSON 里只写
  // director_reference_images_cached 引用分块名，不再塞 base64。
  function naiPreciseReferenceBody(payload, images) {
    const refs = Array.isArray(images) ? images : [];

    if (!refs.length) return null;

    const params = { ...(payload.parameters || {}) };
    delete params.director_reference_images;
    params.director_reference_images_cached = refs.map((_b64, index) => ({
      cache_secret_key: crypto.randomBytes(32).toString('hex'),
      data: 'director_ref_' + index
    }));

    const request = { ...payload, parameters: params };
    const boundary = '----NocturneNai' + crypto.randomBytes(16).toString('hex');
    const chunks = [];
    const push = (value) => {
      chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8'));
    };

    push('--' + boundary + '\r\n');
    push('Content-Disposition: form-data; name="request"\r\n');
    push('Content-Type: application/json\r\n\r\n');
    push(JSON.stringify(request));
    push('\r\n');

    refs.forEach((b64, index) => {
      push('--' + boundary + '\r\n');
      push('Content-Disposition: form-data; name="director_ref_' + index +
        '"; filename="blob"\r\n');
      push('Content-Type: image/png\r\n\r\n');
      push(Buffer.from(b64, 'base64'));
      push('\r\n');
    });

    push('--' + boundary + '--\r\n');

    return {
      body: Buffer.concat(chunks),
      contentType: 'multipart/form-data; boundary=' + boundary
    };
  }

  async function requestNaiChatReference(modelRow, headers, prompt, size, refs) {
    const usableRefs = Array.isArray(refs) ? refs.slice(0, 16) : [];
    const { width, height } = naiDimensions(size);
    const model = cleanText(modelRow.model);
    const isV5 = /^nai-diffusion-5-/i.test(model);
    const type = naiReferenceType(model);

    const characterRefs = [];

    for (const ref of usableRefs) {
      try {
        const raw = fs.readFileSync(ref.file);
        let buffer = raw;

        let mime = 'image/png';

        if (/^nai-diffusion-4-5-/i.test(model)) {
          // V4.5 精准参考服务端会自己缩放；本地先规整到合法 PNG，免得站点解不开
          const prepared = prepareV45Reference(raw);

          if (prepared) {
            buffer = prepared;
          } else if (/^\xff\xd8\xff/.test(raw.slice(0, 3).toString('latin1'))) {
            mime = 'image/jpeg';
          } else if (/^RIFF....WEBP/.test(raw.slice(0, 12).toString('latin1'))) {
            mime = 'image/webp';
          }
        }

        characterRefs.push({
          image: 'data:' + mime + ';base64,' + buffer.toString('base64'),
          type,
          strength: 1,
          ...(isV5 ? {} : { fidelity: 1 })
        });
      } catch (e) {}
    }

    if (usableRefs.length && !characterRefs.length) {
      throw new Error('参考图读不出来，没法带图生成');
    }

    const negative = cleanText(modelRow.nai_negative) || NAI_DEFAULT_NEGATIVE;

    const inner = {
      prompt,
      negative_prompt: negative,
      size: [width, height],
      steps: naiStepsValue(modelRow),
      scale: naiScaleValue(modelRow),
      sampler: naiSamplerValue(modelRow),
      image_format: 'png'
    };

    const seed = naiSeedValue(modelRow);

    if (Number.isFinite(Number(seed)) && Number(seed) > 0) {
      inner.seed = Number(seed);
    }

    if (characterRefs.length) inner.character_references = characterRefs;

    // 多张参考图时试着用「多角色 + 坐标」把两张脸物理分开：
    // 官方文档没写 character_references 和 characters 怎么对应，这里只做
    // 一次尝试：给每张参考图配一个角色条目，左右错开摆，免得模型把两张脸揉成一个人。
    // （V4.5 只认英文提示词，角色提示里只放 Character A/B 这种短标签。）
    if (usableRefs.length > 1 && /^nai-diffusion-4-5-/i.test(model)) {
      const layout = ['B2', 'D4', 'A2', 'E4', 'A4', 'E2'];
      inner.use_coords = true;
      inner.characters = usableRefs.slice(0, layout.length).map((ref, index) => ({
        prompt: 'Character ' + String.fromCharCode(65 + index) +
          (ref.label ? ', ' + String(ref.label).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim() : ''),
        position: layout[index]
      }));
    }

    const body = {
      model,
      messages: [{ role: 'user', content: JSON.stringify(inner) }],
      stream: false
    };

    let lastError = '';

    for (const url of buildUrls(modelRow.base_url, 'chat/completions')) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 240000);

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal
        });

        const text = await response.text();

        if (!response.ok) {
          lastError = naiErrorText(text) || ('HTTP ' + response.status);

          if (response.status === 404 || response.status === 405) continue;

          throw new Error(lastError);
        }

        let data = null;

        try {
          data = JSON.parse(text);
        } catch (e) {}

        const content = cleanText(
          data && data.choices && data.choices[0] &&
          data.choices[0].message && data.choices[0].message.content
        );

        // 站点文档：回复 content 里是 Markdown 图片 ![image_0](data:image/png;base64,...)
        const matches = [];
        const pattern = /!\[[^\]]*\]\((data:image\/[^;)]+;base64,[^)]+)\)/g;
        let match = null;

        while ((match = pattern.exec(content)) !== null) {
          matches.push(match[1]);
        }

        if (!matches.length && /^data:image\//.test(content)) matches.push(content);

        if (matches.length) {
          const first = matches[0];
          const base64 = first.slice(first.indexOf(',') + 1);
          return { url: saveImage(Buffer.from(base64, 'base64'), '.png') };
        }

        // 有的中转会把图放 data[] 或 zip 里，兜一下
        const rows = data && Array.isArray(data.data) ? data.data : [];
        const firstRow = rows.find((row) => row && (row.b64_json || row.url)) || null;

        if (firstRow && firstRow.b64_json) {
          return { url: saveImage(Buffer.from(firstRow.b64_json, 'base64'), '.png') };
        }

        if (firstRow && firstRow.url) {
          const imageResponse = await fetch(firstRow.url);
          const buffer = Buffer.from(await imageResponse.arrayBuffer());

          if (buffer.length) return { url: saveImage(buffer, '.png') };
        }

        const image = extractZipImage(Buffer.from(text, 'utf8'));

        if (image) return { url: saveImage(image.buffer, image.ext) };

        throw new Error(naiErrorText(content) || 'Chat 生图返回里没有图片');
      } catch (error) {
        if (error.name === 'AbortError') throw new Error('NAI Chat 生图超时');
        lastError = error.message || lastError;
      } finally {
        clearTimeout(timer);
      }
    }

    throw new Error(lastError || 'Chat 生图接口不可用');
  }

  async function requestNaiImage(modelRow, headers, prompt, size, refs) {
    const model = cleanText(modelRow.model);
    const { width, height } = naiDimensions(size);
    const usableRefs = Array.isArray(refs) ? refs.slice(0, 16) : [];
    const images = [];

    for (const ref of usableRefs) {
      try {
        const raw = fs.readFileSync(ref.file);
        // NAI V4.5 的精准参考只收三种画布；别的尺寸会被站点拒掉，
        // 所以先等比缩放、居中贴到最近的画布（黑底）再发。
        const prepared = /^nai-diffusion-4-5-/i.test(model)
          ? prepareV45Reference(raw)
          : null;

        images.push((prepared || raw).toString('base64'));
      } catch (e) {
        // 文件不在了就跳过，别让整张图都生不出来
      }
    }

    if (usableRefs.length && !images.length) {
      throw new Error('参考图读不出来，没法带图生成');
    }

    const negative = cleanText(modelRow.nai_negative) || NAI_DEFAULT_NEGATIVE;
    const referenceType = naiReferenceType(model);
    const hasRefs = images.length > 0;
    const payload = {
      input: prompt,
      model,
      action: 'generate',
      parameters: {
        params_version: 4,
        width,
        height,
        scale: naiScaleValue(modelRow),
        sampler: naiSamplerValue(modelRow),
        steps: naiStepsValue(modelRow),
        n_samples: 1,
        seed: naiSeedValue(modelRow),
        uc: negative,
        ucPresetId: 'none',
        qualityPresetId: 'none',
        dynamic_thresholding: false,
        controlnet_strength: 1,
        legacy: false,
        add_original_image: true,
        cfg_rescale: 0,
        noise_schedule: 'native',
        image_format: 'png',
        use_coords: false,
        legacy_v3_extend: false,
        legacy_uc: false,
        normalize_reference_strength_multiple: true,
        v4_prompt: {
          caption: { base_caption: prompt, char_captions: [] },
          use_coords: false,
          use_order: true
        },
        v4_negative_prompt: {
          caption: { base_caption: negative, char_captions: [] },
          legacy_uc: false
        },
        characterPrompts: [],
        ...(hasRefs ? {
          director_reference_images: images,
          director_reference_descriptions: images.map(() => ({
            caption: { base_caption: referenceType, char_captions: [] },
            legacy_uc: false
          })),
          director_reference_information_extracted: images.map(() => 1),
          director_reference_strength_values: images.map(() => 1),
          director_reference_secondary_strength_values: images.map(() => 0)
        } : {})
      },
      use_new_shared_trial: true
    };

    let lastError = '';
    // 有参考图就走官方那套 multipart（request 分块 + director_ref_N 二进制分块）：
    // 把 base64 直接塞 JSON 的旧写法，NovelAI 会当没看见甚至报内部错误
    const multipartRefBody = images.length
      ? naiPreciseReferenceBody(payload, images)
      : null;

    for (const url of buildUrls(modelRow.base_url, 'ai/generate-image')) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 240000);

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: multipartRefBody
            ? { ...headers, 'Content-Type': multipartRefBody.contentType,
              Accept: 'application/zip, application/octet-stream' }
            : { ...headers, 'Content-Type': 'application/json' },
          body: multipartRefBody ? multipartRefBody.body : JSON.stringify(payload),
          signal: controller.signal
        });

        const buffer = Buffer.from(await response.arrayBuffer());

        if (!response.ok) {
          lastError = naiErrorText(buffer.toString('utf8')) ||
            ('HTTP ' + response.status);

          // 只有路径不存在才试下一个候选地址，权限 / 模型错误不重复打
          if (response.status === 404 || response.status === 405) continue;

          throw new Error(lastError);
        }

        const image = extractZipImage(buffer);

        if (image) {
          return { url: saveImage(image.buffer, image.ext) };
        }

        const plain = buffer.toString('utf8');

        throw new Error(looksLikeHtml(plain, response.headers.get('content-type'))
          ? htmlErrorText(plain)
          : (naiErrorText(plain) || 'NAI 生图返回里没有图片'));
      } catch (error) {
        if (error.name === 'AbortError') {
          throw new Error('NAI 生图超时');
        }

        throw error;
      } finally {
        clearTimeout(timer);
      }
    }

    throw new Error(lastError || 'NAI 原生接口不可用');
  }

  async function requestImageWithReferenceTask(modelRow, headers, prompt, size, refs) {
    const sets = referenceCandidates(refs);

    if (!sets.length) {
      throw new Error('参考图读不出来，没法带图生成');
    }

    let lastError = '';

    for (const imageUrls of sets) {
      const payload = {
        model: modelRow.model,
        prompt,
        n: 1,
        size: size || '1024x1024',
        image_url: imageUrls.length === 1 ? imageUrls[0] : imageUrls
      };

      // base64 的那份要报错时别把整串贴回界面
      const isEmbedded = imageUrls[0].startsWith('data:');

      for (const url of buildUrls(modelRow.base_url, 'images/generations')) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 60000);

        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: controller.signal
          });

          const text = await response.text();

          if (!response.ok) {
            // 这个地址已经通了（只是拒了带图请求），别再换别的地址重提，免得排队两单
            lastError = response.status === 404 || response.status === 405
              ? '这家不接受带参考图的请求（HTTP ' + response.status + '）'
              : (looksLikeHtml(text, response.headers.get('content-type'))
                ? '接口返回了一个网页（HTTP ' + response.status + '），不是图片数据'
                : text.slice(0, 160));
            break;
          }

          let data = null;
          try { data = JSON.parse(text); } catch (e) {}

          const first = data && data.data && data.data[0];
          const links = data ? collectImageLinks(data) : [];

          if (looksLikeHtml(text, response.headers.get('content-type'))) {
            lastError = '接口返回了一个网页（HTML），不是图片数据（Base URL 可能不对）';
            break;
          }

          if (first && first.url) {
            const imageResponse = await fetch(first.url);
            const buffer = Buffer.from(await imageResponse.arrayBuffer());
            return { url: saveImage(buffer, '.png') };
          }

          if (!first && links.length) {
            const link = links[0];

            if (link.startsWith('data:')) {
              return { url: saveImage(Buffer.from(link.slice(link.indexOf(',') + 1), 'base64'), '.png') };
            }

            const imageResponse = await fetch(link);
            const buffer = Buffer.from(await imageResponse.arrayBuffer());
            if (!buffer.length) throw new Error('图下载回来是空的');
            return { url: saveImage(buffer, '.png') };
          }

          const taskId = cleanText(data && (data.task_id || (data.data && data.data.task_id)));

          if (taskId) {
            // 带参考图的单子比纯文字慢，多给一点时间
            return { url: await pollAsyncImage(modelRow, headers, taskId, 280000) };
          }

          const apiError = imageApiError(data);

          if (apiError) {
            lastError = isEmbedded ? '平台不认内嵌图片：' + apiError : apiError;
          }
        } catch (error) {
          if (error.name === 'AbortError') {
            lastError = '参考图提交超时';
            break;
          }

          // 任务已经跑完的结论不用再换别的形式重试
          if (/任务/.test(error.message || '')) throw error;

          lastError = error.message || lastError;
          break;
        } finally {
          clearTimeout(timer);
        }
      }

      // base64 不行就换链接试一次；两种都不行就传最后一次的错
    }

    throw new Error(lastError || '参考图这条路没走通');
  }

  // 有参考图时，某些平台（典型是 nai-diffusion 这类）不认 image_url，
  // 直接把参考图原样拼成一张图回来，看着「出了图」其实跟我们没关系。
  // 这里只看图片自身的像素宽度：它正好等于某张参考图的宽度（或几张宽度之和），
  // 就基本可以肯定平台把参考图当成品返回了。
  function looksLikeReferenceSheet(filePath, refs) {
    let head;

    try {
      const fd = fs.openSync(filePath, 'r');
      head = Buffer.alloc(64);
      fs.readSync(fd, head, 0, 64, 0);
      fs.closeSync(fd);
    } catch (e) {
      return false;
    }

    // 只认 PNG / JPEG / WEBP 的常见写法，认不出就当没有
    let width = 0;

    if (head.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      width = head.readUInt32BE(16);
    } else if (head.slice(0, 4).toString('hex') === '52494646') {
      // WEBP: RIFF....WEBP
      const chunk = head.slice(12, 16).toString('ascii');
      if (chunk === 'VP8X') width = 1 + head.readUIntLE(24, 3);
    } else if (head[0] === 0xff && head[1] === 0xd8) {
      // JPEG：扫段找 SOF
      return false;
    }

    if (!width) return false;

    const widths = refs.map((ref) => {
      try {
        const fd = fs.openSync(ref.file, 'r');
        const buf = Buffer.alloc(32);
        fs.readSync(fd, buf, 0, 32, 0);
        fs.closeSync(fd);
        if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
          return buf.readUInt32BE(16);
        }
        return 0;
      } catch (e) {
        return 0;
      }
    }).filter(Boolean);

    if (!widths.length) return false;

    if (widths.includes(width)) return true;

    return widths.reduce((sum, w) => sum + w, 0) === width;
  }

  // 平台一次只收一张图时，没法把多张真拼成一张（这里不带图像编码依赖），
  // 退而求其次：挑第一张当身份参考，其余的风格/服装写进提示词里。
  function referenceSheetFallback(refs) {
    if (refs.length < 2) return '';

    return '另外还有 ' + (refs.length - 1) + ' 张参考图分别参考服装和气质，' +
      '以第一张的脸为主。';
  }

  // 1x1 小图探参考图接口时用；拼图不参与探测

  // 带参考图的请求：OpenAI 的 /images/edits 走 multipart
  async function requestImageWithReference(modelRow, prompt, size, refs, allowMulti) {
    const headers = { ...parseHeaders(modelRow.extra_headers) };

    if (!headers.Authorization && !headers.authorization) {
      headers.Authorization = 'Bearer ' + modelRow.api_key;
    }

    // 她给每张图写了说明（比如「这套是红衣版」），按顺序原样交给模型
    const labels = (refs || [])
      .map((ref) => cleanText(ref && ref.label))
      .filter(Boolean);

    const labelLine = labels.length
      ? '（参考图依次是：' + labels.join('；') + '。）'
      : '';

    // 多张参考图时把「哪张管什么」说清楚，不然模型会把两张脸揉在一起
    const referencePrompt = refs.length > 1
      ? '提供了 ' + refs.length + ' 张参考图。第 1 张是这个人的样子，' +
        '以第 1 张的脸、发型和瞳色为准，第 2 张及以后的只参考服装、氛围和场景。' +
        '不要把不同参考图里的人混成同一个人，也不要照抄参考图里的姿势。' +
        labelLine + '现在就画这一幕：' + prompt
      : '参考图里是人物外貌参考（发型、瞳色、服装、气质）。' +
        '按这些特征来画，不要照抄姿势。' + labelLine + '现在就画这一幕：' + prompt;

    const urls = buildUrls(modelRow.base_url, 'images/edits');
    const truncated = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);

    // 有的家只认 image，有的只认 image[]。以前同一张图两个字段一起给，
    // 有些中转会当成重复参数直接 400，所以改成两次尝试：
    // 第一次所有参考图都用 image，失败再全部用 image[]。
    // 有的家（Agnes 这类）只认单数 image 且一次只能一张，多张会 400；
    // 所以按「全部一起 / 只第一张」×「image / image[]」四种组合依次试。
    // new-api 这类中转还会把原样的转发请求当成没带文件，报「请上传一个 image 文件」，
    // 所以 file 上传失败时再补一次「JSON 里 image 字段是参考图的名字」的写法
    const fieldVariants = ['image', 'image[]'];
    let lastError = '';

    // 有些中转（new-api 一类）的 /images/edits 只把 multipart 当 JSON 读：
    // 它认 content-type 是 application/json 的 image 字段，而不是文件 part。
    // 所以再留一条 JSON + base64 的写法兜底。
    const buildJsonReferenceBody = (picked) => {
      const encoded = picked.map((ref) => {
        const raw = fs.readFileSync(ref.file);
        const buffer = /^nai-diffusion-4-5-/i.test(cleanText(modelRow.model))
          ? (prepareV45Reference(raw) || raw)
          : raw;

        return Buffer.from(buffer).toString('base64');
      });

      return {
        model: modelRow.model,
        prompt: picked.length < refs.length
          ? referencePrompt + referenceSheetFallback(refs)
          : referencePrompt,
        n: 1,
        size: size || '1024x1024',
        image: encoded.length === 1 ? encoded[0] : encoded
      };
    };


    // 顺序：原样多张 → 只塞第一张（+ 提示词说明还参考了别的图）
    const pickedSets = !allowMulti
      ? [refs.slice(0, 1)]
      : (refs.length > 1 ? [refs, refs.slice(0, 1)] : [refs]);

    // 发一次 multipart 带图请求，成功就返回图片地址；失败返回一句精简的错因
    const sendReferenceOnce = async (url, picked, field, jsonReference) => {
      if (!picked.length) return { done: true, error: '' };

      const form = new FormData();
      const chosenPrompt = picked.length < refs.length
        ? referencePrompt + referenceSheetFallback(refs)
        : referencePrompt;

      if (jsonReference) {
        // new-api 这类中转：multipart 里 image 字段写成参考图的“名字”，
        // 文件用真正的 multipart part 上传，JSON 由中转自己拼
        form.append('image', picked.length === 1 ? picked[0].name : JSON.stringify(picked.map((ref) => ref.name)));
      } else {
        picked.forEach((ref) => {
          const raw = fs.readFileSync(ref.file);
          const buffer = /^nai-diffusion-4-5-/i.test(cleanText(modelRow.model))
            ? (prepareV45Reference(raw) || raw)
            : raw;
          const blob = new Blob([buffer], { type: ref.mime });
          form.append(field, blob, ref.name);
        });
      }

      form.append('model', modelRow.model);
      form.append('prompt', chosenPrompt);
      form.append('n', '1');
      form.append('size', size || '1024x1024');

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 180000);

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: form,
          signal: controller.signal
        });

        const text = await response.text();

        if (response.ok) {
          let data = null;
          try {
            data = JSON.parse(text);
          } catch (e) {}

          const rows = data && Array.isArray(data.data) ? data.data : [];
          const first = rows.find((row) => row && (row.b64_json || row.url)) || rows[0] || null;
          const links = data ? collectImageLinks(data) : [];

          if (first && first.b64_json) {
            return { done: true, url: saveImage(Buffer.from(first.b64_json, 'base64'), '.png') };
          }

          if (first && first.url) {
            const imageResponse = await fetch(first.url);
            const buffer = Buffer.from(await imageResponse.arrayBuffer());
            return { done: true, url: saveImage(buffer, '.png') };
          }

          if (!first && links.length) {
            const link = links[0];

            if (link.startsWith('data:')) {
              return { done: true, url: saveImage(Buffer.from(link.slice(link.indexOf(',') + 1), 'base64'), '.png') };
            }

            const imageResponse = await fetch(link);
            const buffer = Buffer.from(await imageResponse.arrayBuffer());
            if (!buffer.length) throw new Error('图下载回来是空的');
            return { done: true, url: saveImage(buffer, '.png') };
          }

          const taskId = cleanText(data && (data.task_id || (data.data && data.data.task_id)));

          if (taskId) {
            try {
              return { done: true, url: await pollAsyncImage(modelRow, headers, taskId) };
            } catch (error) {
              return { done: false, error: field + '：' + truncated(error.message) };
            }
          }

          return {
            done: false,
            error: picked.length > 1 ? '多张参考图没被接受，改成只带第 1 张又试了' :
              '参考图接口返回格式不认识（接口已通，但返回里没有图）'
          };
        }

        return {
          done: false,
          error: looksLikeHtml(text, response.headers.get('content-type'))
            ? '参考图接口返回了一个网页（HTTP ' + response.status + '），不是图片数据'
            : (truncated(text) || ('参考图接口 HTTP ' + response.status))
        };
      } catch (error) {
        if (error.name === 'AbortError') throw new Error('生图超时');
        return { done: false, error: field + '：' + truncated(error.message) };
      } finally {
        clearTimeout(timer);
      }
    };

    // JSON + base64 的 /images/edits 写法（new-api 那类中转只认这个）
    const sendReferenceJsonOnce = async (url, picked) => {
      if (!picked.length) return { done: true, error: '' };

      const body = buildJsonReferenceBody(picked);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 180000);

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal
        });

        const text = await response.text();

        if (response.ok) {
          let data = null;
          try {
            data = JSON.parse(text);
          } catch (e) {}

          const rows = data && Array.isArray(data.data) ? data.data : [];
          const first = rows.find((row) => row && (row.b64_json || row.url)) || rows[0] || null;
          const links = data ? collectImageLinks(data) : [];

          if (first && first.b64_json) {
            return { done: true, url: saveImage(Buffer.from(first.b64_json, 'base64'), '.png') };
          }

          if (first && first.url) {
            const imageResponse = await fetch(first.url);
            const buffer = Buffer.from(await imageResponse.arrayBuffer());
            return { done: true, url: saveImage(buffer, '.png') };
          }

          if (!first && links.length) {
            const link = links[0];
            if (link.startsWith('data:')) {
              return { done: true, url: saveImage(Buffer.from(link.slice(link.indexOf(',') + 1), 'base64'), '.png') };
            }
            const imageResponse = await fetch(link);
            const buffer = Buffer.from(await imageResponse.arrayBuffer());
            if (!buffer.length) throw new Error('图下载回来是空的');
            return { done: true, url: saveImage(buffer, '.png') };
          }

          return { done: false, error: 'JSON 带参考图返回里没有图片（接口已通）' };
        }

        const text2 = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        return { done: false, error: text2 || ('参考图接口 HTTP ' + response.status) };
      } catch (error) {
        if (error.name === 'AbortError') throw new Error('生图超时');
        return { done: false, error: truncated(error.message) };
      } finally {
        clearTimeout(timer);
      }
    };

    for (const url of urls) {
      const attemptErrors = [];

      for (const picked of pickedSets) {
        for (const field of fieldVariants) {
          const result = await sendReferenceOnce(url, picked, field, false);
          if (result.url) return { url: result.url };
          if (result.error) attemptErrors.push(result.error);
        }
      }

      // 上面都不通：再试一次「中转理解 multipart 里 image 是文件名」的写法
      const jsonRef = await sendReferenceOnce(url, pickedSets[0], 'image', true);
      if (jsonRef.url) return { url: jsonRef.url };
      if (jsonRef.error) attemptErrors.push(jsonRef.error);
      if (allowMulti && refs.length > 1) {
        const single = await sendReferenceOnce(url, refs.slice(0, 1), 'image', true);
        if (single.url) return { url: single.url };
        if (single.error) attemptErrors.push(single.error);
      }

      // 最后试 JSON + base64：new-api 这类中转只认这个
      for (const picked of pickedSets) {
        const jsonBody = await sendReferenceJsonOnce(url, picked);
        if (jsonBody.url) return { url: jsonBody.url };
        if (jsonBody.error) attemptErrors.push(jsonBody.error);
      }

      // 这个地址的尝试都失败，拼起来留着；再换下一个地址
      lastError = attemptErrors.filter(Boolean).join('；');
    }

    throw new Error(lastError || '参考图接口不可用');
  }

  // 1x1 的小图，用来探「能不能吃参考图」
  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );

  // 站点文档里的精准参考走 Chat 格式；测试时也真发一次带小图的请求，
  // 这样「测试」结果能直接看出哪条参考图路是通的
  async function probeNaiChatReference(modelRow) {
    const headers = {
      'Content-Type': 'application/json',
      ...parseHeaders(modelRow.extra_headers)
    };

    if (!headers.Authorization && !headers.authorization) {
      headers.Authorization = 'Bearer ' + modelRow.api_key;
    }

    const model = cleanText(modelRow.model);
    const isV5 = /^nai-diffusion-5-/i.test(model);
    const type = naiReferenceType(model);
    const small = prepareV45Reference(TINY_PNG) || TINY_PNG;
    const inner = {
      prompt: 'a red apple on a white table, simple background',
      negative_prompt: NAI_DEFAULT_NEGATIVE,
      size: [832, 1216],
      steps: 4,
      scale: NAI_DEFAULT_SCALE,
      sampler: NAI_DEFAULT_SAMPLER,
      image_format: 'png',
      character_references: [{
        image: 'data:image/png;base64,' + small.toString('base64'),
        type,
        strength: 1,
        ...(isV5 ? {} : { fidelity: 1 })
      }]
    };

    let reason = '';

    for (const url of buildUrls(modelRow.base_url, 'chat/completions')) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 120000);

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: JSON.stringify(inner) }],
            stream: false
          }),
          signal: controller.signal
        });

        const text = await response.text();

        if (response.ok) {
          let data = null;
          try { data = JSON.parse(text); } catch (e) {}

          const content = cleanText(
            data && data.choices && data.choices[0] &&
            data.choices[0].message && data.choices[0].message.content
          );

          if (/!\[[^\]]*\]\(data:image\//.test(content) || /^data:image\//.test(content)) {
            return { ok: true };
          }

          reason = naiErrorText(content) || '返回里没有图片';
          break;
        }

        reason = naiErrorText(text) || ('HTTP ' + response.status);

        if (response.status === 404 || response.status === 405) continue;

        break;
      } catch (error) {
        reason = error.name === 'AbortError' ? '请求超时' : (error.message || reason);
      } finally {
        clearTimeout(timer);
      }
    }

    return { ok: false, reason: naiPromptHint(reason || '未知原因') };
  }


  // 带一张小图，真发一次 NAI 原生精准参考请求；通不通都别瞎猜
  async function probeNaiReference(modelRow, headers) {
    const payload = {
      input: 'a red apple on a white table, simple background',
      model: modelRow.model,
      action: 'generate',
      parameters: {
        params_version: 4,
        width: 832,
        height: 1216,
        scale: NAI_DEFAULT_SCALE,
        sampler: NAI_DEFAULT_SAMPLER,
        steps: 4,
        n_samples: 1,
        seed: 1234,
        uc: NAI_DEFAULT_NEGATIVE,
        ucPresetId: 'none',
        qualityPresetId: 'none',
        dynamic_thresholding: false,
        controlnet_strength: 1,
        legacy: false,
        add_original_image: true,
        cfg_rescale: 0,
        noise_schedule: 'native',
        image_format: 'png',
        use_coords: false,
        legacy_v3_extend: false,
        legacy_uc: false,
        normalize_reference_strength_multiple: true,
        v4_prompt: {
          caption: { base_caption: 'a red apple on a white table, simple background', char_captions: [] },
          use_coords: false,
          use_order: true
        },
        v4_negative_prompt: {
          caption: { base_caption: NAI_DEFAULT_NEGATIVE, char_captions: [] },
          legacy_uc: false
        },
        characterPrompts: [],
        // 探针图的 1×1 不满足 NAI 的固定画布，先铺到 1472×1472 再发，
        // 不然测出来的「失败」是尺寸问题、不是通道问题
        director_reference_images: [((/^nai-diffusion-4-5-/i.test(String(modelRow.model)) && prepareV45Reference(TINY_PNG)) || TINY_PNG).toString('base64')],
        director_reference_descriptions: [{
          caption: { base_caption: 'character', char_captions: [] },
          legacy_uc: false
        }],
        director_reference_information_extracted: [1],
        director_reference_strength_values: [1],
        director_reference_secondary_strength_values: [0]
      },
      use_new_shared_trial: true
    };

    let reason = '';
    const refImages = payload.parameters.director_reference_images;
    const multipartRefBody = naiPreciseReferenceBody(payload, refImages);

    for (const url of buildUrls(modelRow.base_url, 'ai/generate-image')) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 120000);

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: multipartRefBody
            ? { ...headers, 'Content-Type': multipartRefBody.contentType,
              Accept: 'application/zip, application/octet-stream' }
            : { ...headers, 'Content-Type': 'application/json' },
          body: multipartRefBody ? multipartRefBody.body : JSON.stringify(payload),
          signal: controller.signal
        });

        const buffer = Buffer.from(await response.arrayBuffer());

        if (response.ok) {
          if (extractZipImage(buffer) || sniffImageExt(buffer)) return { ok: true };

          const plain = buffer.toString('utf8');

          // 有的中转把 ZIP 解好，直接回 OpenAI 格式的 b64_json / url
          let data = null;
          try {
            data = JSON.parse(plain);
          } catch (e) {}

          const first = data && (Array.isArray(data.data) ? data.data[0] : null);

          if (first && (first.b64_json || first.url)) return { ok: true };

          if (data && collectImageLinks(data).length) return { ok: true };

          reason = looksLikeHtml(plain, response.headers.get('content-type'))
            ? htmlErrorText(plain)
            : (naiErrorText(plain) || '参考图请求返回里没有图片');
          break;
        }

        reason = naiErrorText(buffer.toString('utf8')) || ('HTTP ' + response.status);

        if (response.status === 404 || response.status === 405) continue;

        break;
      } catch (error) {
        reason = error.name === 'AbortError' ? '请求超时' : (error.message || reason);
      } finally {
        clearTimeout(timer);
      }
    }

    return { ok: false, reason: naiPromptHint(reason || '未知原因') };
  }

  // 探一遍：文生图 / 参考图（edits）两条路各自通不通
  async function probeImage(modelRow) {
    const headers = { ...parseHeaders(modelRow.extra_headers) };

    if (!headers.Authorization && !headers.authorization) {
      headers.Authorization = 'Bearer ' + modelRow.api_key;
    }

    const naiProbe = isNaiModel(modelRow.model);
    const lines = [];
    let generationOk = false;

    // --- 一条：纯文字生图 ---
    const genUrls = buildUrls(modelRow.base_url, 'images/generations');
    let genError = '';

    for (const url of genUrls) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 120000);

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: modelRow.model,
            prompt: naiProbe ? 'a red apple on a white table, simple background' : '一颗放在白桌上的红苹果，简单背景',
            n: 1,
            size: '1024x1024'
          }),
          signal: controller.signal
        });

        const text = await response.text();

        if (!response.ok) {
          genError = looksLikeHtml(text, response.headers.get('content-type'))
            ? htmlErrorText(text) + '（HTTP ' + response.status + '）'
            : text.slice(0, 400);

          if (response.status === 404 || response.status === 405) continue;

          throw new Error(genError);
        }

        let data = null;
        try {
          data = JSON.parse(text);
        } catch (e) {}

        const first = data && data.data && data.data[0];
        const links = data ? collectImageLinks(data) : [];
        const taskId = cleanText(data && (data.task_id || (data.data && data.data.task_id)));
        const apiError = (first || links.length) ? '' : imageApiError(data);

        if (apiError) {
          throw new Error(apiError);
        }

        if (!first && !links.length && !taskId) {
          throw new Error(looksLikeHtml(text, response.headers.get('content-type'))
            ? htmlErrorText(text)
            : '返回里没有图片数据：' + text.slice(0, 200));
        }

        generationOk = true;

        if (!first && taskId) {
          // 异步平台：能拿到任务号就说明这条链路通了
          lines.push('生图：可用（异步任务，提交后返回 task_id）' + '\n　　第一次出图要等一两分钟，之后每次也会慢一点');
        }

        if (first) {
          lines.push('生图：可用（' + (first.url ? '返回图片链接' : '返回 base64') + '）');
        } else if (links.length) {
          lines.push('生图：可用（返回图片链接）');
        }
        break;
      } catch (error) {
        genError = error.name === 'AbortError' ? '请求超时' : (error.message || genError);
      } finally {
        clearTimeout(timer);
      }
    }

    if (!generationOk) {
      throw new Error(naiProbe ? naiPromptHint(genError || '生图接口不可用') : (genError || '生图接口不可用'));
    }

    // NAI 精准参考走原生接口，不测 /images/edits；
    // 但也不能凭空说"可用"——带一张小图真发一次原生请求，失败就如实说
    if (naiPreciseReferenceModel(modelRow.model)) {
      const chatRef = await probeNaiChatReference(modelRow);

      if (chatRef.ok) {
        lines.push('参考图：可用（站点 Chat 精准参考 character_references，生成时会自动带上）');
        return { ok: true, reply: lines.join('\n') };
      }

      const naiRef = await probeNaiReference(modelRow, headers);

      if (naiRef.ok) {
        lines.push('参考图：可用（NAI 原生精准参考，生成时会自动带上）');
      } else {
        lines.push('参考图：没走通（Chat 格式：' + chatRef.reason +
          '；NAI 原生：' + naiRef.reason + '），生成时会退回纯文字');
      }

      return { ok: true, reply: lines.join('\n') };
    }

    // --- 另一条：带参考图（/images/edits） ---
    const editUrls = buildUrls(modelRow.base_url, 'images/edits');
    let editAnswer = '';
    let editError = '';

    // 5xx 是服务端临时抽风，不代表不支持带图：退避后重试一次再说
    const editAttempts = [0, 4000];

    for (const waitMs of editAttempts) {
      if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));

    for (const url of editUrls) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 120000);

      try {
        // 只给单数 image：以前两个字段一起给，有些家（Agnes）会当成重复参数直接 400，
        // 于是误判成「不支持带图」
        const form = new FormData();
        form.append('model', modelRow.model);
        form.append('prompt', naiProbe ? 'change the background of this image to light blue' : '把这张图的背景改成浅蓝色');
        form.append('n', '1');
        form.append('size', '1024x1024');
        const blob = new Blob([TINY_PNG], { type: 'image/png' });
        form.append('image', blob, 'ref.png');

        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: form,
          signal: controller.signal
        });

        const text = await response.text();

        if (response.ok) {
          let data = null;
          try {
            data = JSON.parse(text);
          } catch (e) {}

          const first = data && data.data && data.data[0];
          const links = data ? collectImageLinks(data) : [];

          if (first || links.length) {
            editAnswer = '参考图：可用（/images/edits 能接图改图）';
            break;
          }

          editError = looksLikeHtml(text, response.headers.get('content-type'))
            ? htmlErrorText(text)
            : '接口通了但没返回图：' + text.slice(0, 200);
          continue;
        }

        editError = looksLikeHtml(text, response.headers.get('content-type'))
          ? htmlErrorText(text) + '（HTTP ' + response.status + '）'
          : text.slice(0, 300);

        if (response.status === 404 || response.status === 405) {
          editError = '这家没有 /images/edits 接口';
          continue;
        }

        if (response.status === 400) {
          editError = '带图请求被拒（400）：' + text.slice(0, 160);
          break;
        }

        // 5xx 留着重试，其它错误就到这
        if (response.status < 500) break;
      } catch (error) {
        editError = error.name === 'AbortError' ? '请求超时' : error.message;
      } finally {
        clearTimeout(timer);
      }
    }

      if (editAnswer) break;
    }

    if (editAnswer) {
      lines.push(editAnswer);
    } else if (generationOk && /没有 \/images\/edits|不支持带图改图|400/.test(editError)) {
      // 魔搭这类：没有 edits 接口，但接受 image_url 参数，走异步任务一样能吃到参考图
      lines.push('参考图：没走 /images/edits（' + editError.slice(0, 60) + '）');
      lines.push('　　不过它接受 image_url 参数：参考图是公网链接时，会改走异步任务带图生成，仍然用得上');
    } else {
      lines.push('参考图：用不了（' + (naiProbe ? naiPromptHint(editError || '未知原因') : (editError || '未知原因')) + '）');
    }

    return { ok: true, reply: lines.join('\n') };
  }

  register.probe = probeImage;

  // NAI 只吃英文：中文提示词先交给文本模型翻成英文。
  // 文本模型不可用/翻译失败也不拦着，原样发出去，由站点报错再说。
  async function naiEnglishPrompt(modelRow, prompt) {
    if (!hasChinese(prompt)) return prompt;

    let translateRow = null;

    try {
      // 翻译是生图请求的一部分，用「剧场生图描述」那个文本模型，
      // 没指定就落到默认文本模型；不能挑到生图模型自己。
      const { getTaskModelRow } = require('./llm');

      if (typeof getTaskModelRow === 'function') {
        translateRow = getTaskModelRow('theater_prompt');
      }
    } catch (e) {}

    if (!translateRow) return prompt;

    try {
      const { callModel } = require('./llm');
      const result = await callModel({
        modelRow: translateRow,
        system: '你是翻译。把用户给的画面描述翻译成英文提示词，用于 Stable Diffusion / NAI 生图。只输出英文提示词本身，不要解释，不要引号，不要编号，用逗号分隔标签。',
        user: prompt,
        temperature: 0.2,
        maxTokens: 300,
        timeoutMs: 30000,
        usageSource: 'image_prompt_translate'
      });

      const translated = cleanText(result && result.content)
        .replace(/^["'\u201c\u201d\u2018\u2019]+|["'\u201c\u201d\u2018\u2019]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();

      if (translated && !hasChinese(translated)) return translated;
    } catch (e) {}

    // 翻译没成功：站点对 V4/V4.5 会把 CJK 字符删掉，少于 10 个直接删光，
    // 达到 10 个就 400；所以把中文整段剥掉，不留半截中文去撞 400
    const stripped = cleanText(String(prompt || '').replace(/[\u4e00-\u9fff]+/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();

    if (stripped && /[A-Za-z]/.test(stripped)) return stripped;

    return prompt;
  }

  async function requestImage(modelRow, prompt, size) {
    const headers = {
      'Content-Type': 'application/json',
      ...parseHeaders(modelRow.extra_headers)
    };

    if (!headers.Authorization && !headers.authorization) {
      headers.Authorization = 'Bearer ' + modelRow.api_key;
    }

    const payload = {
      model: modelRow.model,
      prompt,
      n: 1,
      size: size || '1024x1024'
    };

    let lastError = '';

    for (const url of buildUrls(modelRow.base_url, 'images/generations')) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 180000);

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal
        });

        const text = await response.text();

        if (response.ok) {
          let data = null;

          try {
            data = JSON.parse(text);
          } catch (e) {}

          const rows = data && Array.isArray(data.data) ? data.data : [];
          const first = rows.find((row) => row && (row.b64_json || row.url)) || rows[0] || null;
          const links = data ? collectImageLinks(data) : [];

          // 魔搭这类平台即使失败也回 200，错误写在 errors.message 里
          const apiError = (first || links.length) ? '' : imageApiError(data);

          if (apiError) {
            throw new Error(apiError);
          }

          const taskId = cleanText(data && (data.task_id || (data.data && data.data.task_id)));

          if (!first && !links.length && taskId) {
            return await pollAsyncImage(modelRow, headers, taskId);
          }

          // 有的平台把图放在 data.images / output_images / image_url 里，
          // 不是标准的 data[0].url；先按这些字段认出来，别一上来就说「没有图片」
          if (!first && links.length) {
            const link = links[0];

            if (link.startsWith('data:')) {
              return saveImage(
                Buffer.from(link.slice(link.indexOf(',') + 1), 'base64'),
                '.png'
              );
            }

            const imageResponse = await fetch(link);
            const buffer = Buffer.from(await imageResponse.arrayBuffer());

            if (!buffer.length) {
              throw new Error('图下载回来是空的：' + String(link).slice(0, 120));
            }

            return saveImage(buffer, '.png');
          }

          if (!first) {
            const brief = cleanText(text).slice(0, 160);
            throw new Error(looksLikeHtml(text, response.headers.get('content-type'))
              ? htmlErrorText(text) + '。可以到「模型设置」里点测试看接口原话'
              : '生图接口返回里没有图片' +
                (brief ? '：' + brief : '（接口回 200，但 data 是空的）') +
                '。可以到「模型设置」里点测试看接口原话');
          }

          if (first.b64_json) {
            return saveImage(
              Buffer.from(first.b64_json, 'base64'),
              '.png'
            );
          }

          if (first.url) {
            const imageResponse = await fetch(first.url);
            const buffer = Buffer.from(await imageResponse.arrayBuffer());

            if (!buffer.length) {
              throw new Error('图下载回来是空的：' + String(first.url).slice(0, 120));
            }

            return saveImage(buffer, '.png');
          }

          throw new Error('生图接口返回格式不认识');
        }

        lastError = looksLikeHtml(text, response.headers.get('content-type'))
          ? htmlErrorText(text) + '（HTTP ' + response.status + '）'
          : (naiErrorText(text) || text.slice(0, 300));

        // 404 / 405 多半是路径不对，换下一个候选地址
        if (response.status !== 404 && response.status !== 405) {
          throw new Error(lastError);
        }
      } catch (error) {
        if (error.name === 'AbortError') {
          throw new Error('生图超时');
        }

        if (error.message && error.message !== lastError) {
          // 网络错误也值得再试下一个地址，但只在没拿到过响应时
          lastError = error.message;
        }
      } finally {
        clearTimeout(timer);
      }
    }

    throw new Error('生图失败：' + (lastError || '没有可用的接口地址'));
  }

  app.get('/api/image-model', (req, res) => {
    const row = imageModel();

    res.json(row ? {
      id: row.id,
      name: row.name,
      model: row.model,
      nai_artist: row.nai_artist || '',
      style_prompt: row.style_prompt || '',
      nai_negative: row.nai_negative || '',
      nai_steps: row.nai_steps == null ? 28 : row.nai_steps,
      nai_scale: row.nai_scale == null ? 5 : row.nai_scale,
      nai_sampler: row.nai_sampler || 'k_euler',
      nai_seed: row.nai_seed || ''
    } : null);
  });

  app.post('/api/generate-image', async (req, res) => {
    const prompt = cleanText(req.body && req.body.prompt);

    if (!prompt) {
      return res.status(400).json({ error: '先写一句画面描述' });
    }

    const modelRow = imageModel(Number(req.body && req.body.model_id || 0));

    if (!modelRow) {
      return res.status(400).json({
        error: '还没有设置生图模型。去「模型设置」里选一个支持生图的模型。'
      });
    }

    const size = cleanText(req.body && req.body.size);

    // 剧场会把「身份卡参考图 + 角色设定图」拼好显式传过来，有就用它；
    // 没传才按 character_id 走原来的兜底
    const explicitRefs = Array.isArray(req.body && req.body.ref_images)
      ? req.body.ref_images
      : [];

    const refs = explicitRefs.length
      ? referenceImagesFromUrls(explicitRefs)
      : referenceImages(Number(req.body && req.body.character_id || 0));

    // NAI 模型才吃画师串；参数和默认值一样时不改走原接口
    let finalPrompt = prompt;

    if (naiModel(modelRow.model)) {
      finalPrompt = await naiEnglishPrompt(modelRow, prompt);
    }

    const inputPrompt = naiModel(modelRow.model)
      ? naiPrompt(modelRow, finalPrompt)
      : withStylePrompt(modelRow, finalPrompt);
    const useNaiNative = naiModel(modelRow.model) &&
      naiSettingsConfigured(modelRow);

    try {
      // 有参考图就先试着带参考图生成；这条路不通再退回纯文字生成
      let referenceError = '';

      const headers = (() => {
        const base = { ...parseHeaders(modelRow.extra_headers) };

        if (!base.Authorization && !base.authorization) {
          base.Authorization = 'Bearer ' + modelRow.api_key;
        }

        return base;
      })();

      if (refs.length && naiPreciseReferenceModel(modelRow.model)) {
        // 1. 站点文档写明的精准参考：OpenAI Chat 格式 + character_references
        //    （空悲切这类中转里，原生 /ai/generate-image 收不稳，Chat 这条路才是文档推荐）
        try {
          const result = await requestNaiChatReference(
            modelRow,
            headers,
            inputPrompt,
            size,
            refs
          );

          return res.json({ ok: true, url: result.url, with_reference: true });
        } catch (e) {
          referenceError = 'Chat 格式精准参考没走通：' +
            String((e && e.message) || '').slice(0, 160);
        }

        // 2. NAI 原生 /ai/generate-image（严格按 NovelAI 协议）
        try {
          const result = await requestNaiImage(
            modelRow,
            headers,
            inputPrompt,
            size,
            refs
          );

          return res.json({ ok: true, url: result.url, with_reference: true });
        } catch (e) {
          referenceError += '；NAI 原生参考图没走通：' +
            String((e && e.message) || '').slice(0, 140);
        }

        // 3. 通用的 /images/edits 带图
        try {
          const result = await requestImageWithReference(
            modelRow,
            inputPrompt,
            size,
            refs,
            !modelRow.single_image
          );

          return res.json({ ok: true, url: result.url, with_reference: true });
        } catch (e) {
          referenceError += '；通用带图也没走通：' +
            String((e && e.message) || '').slice(0, 120);
        }
      }

      if (refs.length && !naiPreciseReferenceModel(modelRow.model)) {
        try {
          const result = await requestImageWithReference(
            modelRow,
            inputPrompt,
            size,
            refs,
            // 上次多张被拒过的模型就别再试多张了，省一趟白等
            !modelRow.single_image
          );

          return res.json({ ok: true, url: result.url, with_reference: true });
        } catch (e) {
          // 记住为什么没套上参考图，退回纯文字生成时告诉用户
          referenceError = String((e && e.message) || '').slice(0, 200);

          // 多张被 400 拒掉的：记进模型身上，下次直接只发一张
          if (refs.length > 1 && /400|多张|只收一张/.test(referenceError)) {
            try {
              db.prepare('UPDATE model_profiles SET single_image = 1 WHERE id = ?')
                .run(modelRow.id);
            } catch (err) {}
          }
        }

        // 没有 /images/edits 的平台（魔搭）：改走「异步任务 + image_url」
        // 这条路只在参考图本身是公网链接时才有意义
        try {
          const taskResult = await requestImageWithReferenceTask(
            modelRow,
            headers,
            inputPrompt,
            size,
            refs
          );

          // 平台说「成功」，回来的却是参考图拼板：那就是压根没看参考图
          const localPath = /^\/uploads\//.test(taskResult.url)
            ? path.join(uploadDir(), path.basename(taskResult.url))
            : '';

          if (localPath && refs.length && looksLikeReferenceSheet(localPath, refs)) {
            throw new Error('平台把参考图原样当成品返回了，说明这个模型不会读参考图');
          }

          return res.json({ ok: true, url: taskResult.url, with_reference: true });
        } catch (e) {
          const text = String((e && e.message) || '').slice(0, 200);
          referenceError = referenceError ? referenceError + '；' + text : text;
        }
      }

      // 设了 NAI 参数、又没有参考图：走 NAI 原生接口，步数 / 采样器 / 负面词才用得上
      if (!refs.length && useNaiNative) {
        const result = await requestNaiImage(
          modelRow,
          headers,
          inputPrompt,
          size,
          []
        );

        return res.json({ ok: true, url: result.url, with_reference: false });
      }

      const url = await requestImage(modelRow, inputPrompt, size);

      // 只有「有参考图但没套上」才带 reference_error；
      // 本来就没有参考图的，不要凭空多这个字段
      if (referenceError) {
        return res.json({
          ok: true,
          url,
          with_reference: false,
          reference_error: referenceError
        });
      }

      res.json({ ok: true, url, with_reference: false });
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });
}

module.exports = register;
