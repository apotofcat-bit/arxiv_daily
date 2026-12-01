/* ============================================================
   AMADEUS // LOCAL  —  纯本地生成引擎
   所有网络走原生桥（绕开 CORS），数据存 IndexedDB，密钥只在本机。
   ============================================================ */
(() => {
'use strict';

const DB_NAME = 'amadeus-local';
const DB_VER = 1;

/* ---------------- IndexedDB ---------------- */
let _db = null;
function db() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    // 某些环境（如 file:// 源）IndexedDB 不可用且不会报错，加超时兜底
    const timer = setTimeout(() => reject(new Error('IndexedDB 不可用')), 3000);
    let r;
    try {
      r = indexedDB.open(DB_NAME, DB_VER);
    } catch (e) {
      clearTimeout(timer); reject(e); return;
    }
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('days')) d.createObjectStore('days', { keyPath: 'date' });
      if (!d.objectStoreNames.contains('figures')) d.createObjectStore('figures');
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
    };
    r.onsuccess = () => { clearTimeout(timer); _db = r.result; resolve(_db); };
    r.onerror = () => { clearTimeout(timer); reject(r.error); };
  });
}
async function idbGet(store, key) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, 'readonly').objectStore(store).get(key);
    t.onsuccess = () => res(t.result);
    t.onerror = () => rej(t.error);
  });
}
async function idbPut(store, val, key) {
  const d = await db();
  return new Promise((res, rej) => {
    const st = d.transaction(store, 'readwrite').objectStore(store);
    // days 用 keyPath:'date'（内联主键），此时不能传 key，否则抛
    // "The object store uses in-line keys and the key parameter was provided"
    const q = (st.keyPath !== null && st.keyPath !== undefined)
      ? st.put(val)
      : st.put(val, key);
    q.onsuccess = () => res(true);
    q.onerror = () => rej(q.error);
  });
}
async function idbDel(store, key) {
  const d = await db();
  return new Promise((res, rej) => {
    const q = d.transaction(store, 'readwrite').objectStore(store).delete(key);
    q.onsuccess = () => res(true);
    q.onerror = () => rej(q.error);
  });
}
async function idbKeys(store) {
  const d = await db();
  return new Promise((res, rej) => {
    const q = d.transaction(store, 'readonly').objectStore(store).getAllKeys();
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}


/* ---------------- 诊断日志 ---------------- */
// 环形缓冲，只保留最近 200 条；导出成纯文本，方便在手机上复制发人。
const DBG = [];
function dbg(kind, msg, extra) {
  const e = { t: new Date().toISOString().slice(11, 23), kind, msg };
  if (extra) Object.assign(e, extra);
  DBG.push(e);
  if (DBG.length > 200) DBG.shift();
  try { console.log('[dbg]', kind, msg, extra || ''); } catch (e2) {}
}

function diagnostics() {
  const c = CFG || {};
  const L = [];
  L.push('AMADEUS 诊断报告');
  L.push('version  : ' + (window.APP_VER || '?') + '  (' + (window.APP_BUILD || '?') + ')');
  L.push('time     : ' + new Date().toString());
  L.push('tz       : ' + (Intl.DateTimeFormat().resolvedOptions().timeZone || '?'));
  L.push('ua       : ' + (navigator.userAgent || '').slice(0, 120));
  L.push('bridge   : ' + (window.Native ? 'yes' : 'no'));
  L.push('cfg      : cats=' + (c.categories || []).join(',') +
         ' topN=' + (c.topN || '?') + ' model=' + (c.model || '?') +
         ' base=' + (c.baseUrl || '?') + ' keep=' + (c.keepDays || '?') +
         '/' + (c.figPurgeDays || '?'));
  L.push('apikey   : ' + (c.apiKey ? 'set(len=' + c.apiKey.length + ')' : 'MISSING'));
  L.push('--- events (最近 ' + DBG.length + ' 条) ---');
  for (const e of DBG) {
    const { t, kind, msg, ...rest } = e;
    const kv = Object.keys(rest).map(k => k + '=' + rest[k]).join(' ');
    L.push(`[${t}] ${kind} ${msg}${kv ? '  ' + kv : ''}`);
  }
  return L.join('\n');
}

/* ---------------- 设置 ---------------- */
const DEFAULT_CFG = {
  apiKey: '',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  categories: ['astro-ph.GA'],
  interest: '',
  topN: 5,
  keepDays: 60,      // 整天保留多少天
  figPurgeDays: 30,  // 插图单独保留多少天（超期只删图，卡片文字留着）
};
let CFG = { ...DEFAULT_CFG };

async function loadCfg() {
  let v = null;
  try { v = await idbGet('kv', 'cfg'); } catch (e) { console.warn('读取设置失败', e); }
  CFG = { ...DEFAULT_CFG, ...(v || {}) };
  return CFG;
}
async function saveCfg(patch) {
  CFG = { ...CFG, ...patch };
  await idbPut('kv', CFG, 'cfg');
  return CFG;
}
function hasKey() { return !!(CFG.apiKey && CFG.apiKey.trim()); }

/* ---------------- 原生桥 ---------------- */
let seq = 0;
const pending = new Map();

window.__nativeResolve = (id, json) => {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  try { p(JSON.parse(json)); } catch (e) { p({ ok: false, error: 'bad payload' }); }
};

function nativeReq(method, url, { headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const Native = window.Native;
    if (!Native || !Native.req) { reject(new Error('不在 App 内运行，原生桥不可用')); return; }
    const id = 'r' + (++seq);
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('timeout')); }, 120000);
    pending.set(id, (res) => { clearTimeout(timer); resolve(res); });
    Native.req(id, method, url, JSON.stringify(headers || {}), body || '');
  });
}


function b64ToText(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

function b64ToBlob(b64, mime) {
  const bin = atob(b64);
  const len = bin.length;
  const buf = new Uint8Array(len);
  for (let i = 0; i < len; i++) buf[i] = bin.charCodeAt(i);
  return new Blob([buf], { type: mime || 'application/octet-stream' });
}

async function getText(url, headers) {
  const t0 = Date.now();
  let r;
  try {
    r = await nativeReq('GET', url, { headers });
  } catch (e) {
    dbg('http', 'fail', { url: url.slice(0, 90), err: e.message, ms: Date.now() - t0 });
    throw e;
  }
  if (!r.ok) {
    dbg('http', 'status', { url: url.slice(0, 90), status: r.status, ms: Date.now() - t0 });
    throw new Error('HTTP ' + (r.status || '?') + ' ' + url);
  }
  dbg('http', 'ok', { url: url.slice(0, 90), status: r.status, bytes: Math.round(atob(r.base64).length), ms: Date.now() - t0 });
  return b64ToText(r.base64);
}

async function getBlob(url) {
  const r = await nativeReq('GET', url);
  if (!r.ok) throw new Error('HTTP ' + (r.status || '?'));
  return b64ToBlob(r.base64);
}

/* ---------------- token 估算 ---------------- */
// cl100k 的粗略近似：中文 ≈ 1 token/字，英文 ≈ 1 token/4 字符
function ntok(s) {
  if (!s) return 0;
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  return Math.round(cjk + (s.length - cjk) / 4);
}


/* ---------------- LaTeX 清洗 ---------------- */
const TEX_MAP = {
  '\\mu':'μ','\\lambda':'λ','\\Lambda':'Λ','\\nu':'ν','\\sigma':'σ','\\alpha':'α',
  '\\beta':'β','\\gamma':'γ','\\delta':'δ','\\epsilon':'ε','\\eta':'η','\\theta':'θ',
  '\\kappa':'κ','\\pi':'π','\\rho':'ρ','\\tau':'τ','\\phi':'φ','\\chi':'χ','\\psi':'ψ',
  '\\omega':'ω','\\odot':'⊙','\\pm':'±','\\simeq':'≈','\\sim':'~','\\approx':'≈',
  '\\lesssim':'≲','\\gtrsim':'≳','\\times':'×','\\log':'log','\\%':'%','\\,':' ',
  '\\;':' ','\\!':'','\\ ':' ','\\AA':'Å','\\sun':'☉','\\prime':"'",'\\circ':'°',
};
function deTex(t) {
  if (!t) return '';
  let s = String(t).replace(/\$/g, '');
  s = s.replace(/\\mathrm\{([^{}]*)\}/g, '$1')
       .replace(/\\text\{([^{}]*)\}/g, '$1')
       .replace(/\\mathit\{([^{}]*)\}/g, '$1')
       .replace(/\\rm\b/g, '')
       .replace(/\\it\b/g, '');
  for (const k in TEX_MAP) s = s.split(k).join(TEX_MAP[k]);
  s = s.replace(/\{([^{}]*)\}/g, '$1');   // 去掉残留花括号
  s = s.replace(/\\[a-zA-Z]+/g, ' ');     // 未识别的命令直接丢
  s = s.replace(/\\/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

/* ---------------- RSS ---------------- */
async function fetchFeed(cat) {
  const t0 = Date.now();
  const tag = { cat };
  // 加时间戳：手机上的代理（v2ray 等）或运营商缓存可能返回旧 feed
  const url = `https://rss.arxiv.org/rss/${cat}?t=${Date.now()}`;
  const xml = await getText(url);
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  const ch = doc.querySelector('channel');
  let pub = '';
  const pd = ch && ch.querySelector('pubDate') ? ch.querySelector('pubDate').textContent : '';
  const m = pd.match(/(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})/);
  if (m) {
    const mo = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ').indexOf(m[2]) + 1;
    pub = `${m[3]}-${String(mo).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  }
  const rawLen = xml.length;
  const items = [...doc.querySelectorAll('item')].map(it => {
    const link = (it.querySelector('link')?.textContent || '').trim();
    const id = link.split('/').pop();
    const raw = it.querySelector('description')?.textContent || '';
    const abs = raw.replace(/^[\s\S]*?Abstract:\s*/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return {
      id,
      title: deTex((it.querySelector('title')?.textContent || '').replace(/\s+/g, ' ').trim()),
      abstract: abs,
      cat,
    };
  }).filter(x => x.id && x.title);
  dbg('feed', 'ok', { cat, bytes: rawLen, ms: Date.now() - t0, pubDate: pub || '-', items: items.length });
  return { items, pub };
}

/* ---------------- LLM ---------------- */
async function chat(messages, { json = true, maxTokens = 2000, temp = 0.3 } = {}) {
  if (!hasKey()) throw new Error('还没填 API key');
  const body = {
    model: CFG.model,
    messages,
    temperature: temp,
    max_tokens: maxTokens,
  };
  if (json) body.response_format = { type: 'json_object' };

  const t0 = Date.now();
  const r = await nativeReq('POST', CFG.baseUrl.replace(/\/$/, '') + '/chat/completions', {
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + CFG.apiKey,
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    let msg = 'HTTP ' + r.status;
    try { msg += ' ' + atob(r.base64).slice(0, 200); } catch (e) {}
    throw new Error(msg);
  }
  const data = JSON.parse(b64ToText(r.base64));
  const text = data.choices?.[0]?.message?.content || '';
  const u = data.usage || {};
  dbg('llm', 'ok', { model: CFG.model, in: u.prompt_tokens || 0, out: u.completion_tokens || 0, ms: Date.now() - t0 });
  return {
    text,
    usage: {
      input: u.prompt_tokens || 0,
      output: u.completion_tokens || 0,
    },
  };
}

function parseJsonLoose(t) {
  let s = String(t).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(s); } catch (e) {}
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch (e) {} }
  const c = s.indexOf('['), d = s.lastIndexOf(']');
  if (c >= 0 && d > c) { try { return JSON.parse(s.slice(c, d + 1)); } catch (e) {} }
  throw new Error('模型返回的不是 JSON');
}


/* 要求模型输出 JSON，解析失败时强制重试一次 */
async function chatJson(messages, opts = {}) {
  const first = await chat(messages, opts);
  try {
    return { value: parseJsonLoose(first.text), usage: first.usage };
  } catch (e) {
    const retry = await chat(
      [...messages,
        { role: 'assistant', content: first.text },
        { role: 'user', content: '这不是合法 JSON。请只输出一个合法 JSON 对象，不要任何解释、不要 markdown 代码块。' }],
      { ...opts, temp: 0.1 }
    );
    const value = parseJsonLoose(retry.text);
    return {
      value,
      usage: {
        input: first.usage.input + retry.usage.input,
        output: first.usage.output + retry.usage.output,
      },
    };
  }
}


/* ---------------- 公式占位符 ---------------- */
// 把 $...$ / $$...$$ 换成 ⟦1⟧ ⟦2⟧，翻译完再原样换回来。
// 靠提示词让模型「保留 LaTeX」是不可靠的，这样是机械保证。
function maskFormulas(text) {
  const formulas = [];
  const masked = String(text || '').replace(/\$\$[\s\S]+?\$\$|\$[^$\n]+?\$/g, (m) => {
    formulas.push(m);
    return `[[F${formulas.length}]]`;
  });
  return { masked, formulas };
}
function restoreFormulas(text, formulas) {
  return String(text || '').replace(/\[\[\s*F?(\d+)\s*\]\]/gi, (_, k) => {
    const f = formulas[Number(k) - 1];
    return f === undefined ? '' : f;
  });
}

/* ---------------- 排序 ---------------- */
async function rank(pool, n) {
  const brief = pool.map((p, i) => `[${i}] ${p.title}\n${(p.abstract || '').slice(0, 320)}`).join('\n\n');
  const interest = (CFG.interest || '').trim() || '（用户未填写，按论文的通用科学价值挑选）';

  const sys = `你是一个科研文献筛选助手。用户的研究方向是：
${interest}

从候选论文里挑出与该方向最相关的 N 篇。判断标准：主题契合度 > 方法新颖度 > 影响力。
不要挑只是"听起来相关"的，要挑用户真的会读的。`;

  const user = `候选论文共 ${pool.length} 篇：

${brief}

请返回 JSON：{"picks":[{"i":索引数字,"why":"一句话理由，中文，不超过 20 字"}]}
按相关度从高到低，最多 ${n} 篇。`;

  const { value, usage } = await chatJson(
    [{ role: 'system', content: sys }, { role: 'user', content: user }],
    { maxTokens: 900, temp: 0.2 }
  );
  const picks = (value.picks || []).filter(x => Number.isInteger(x.i) && pool[x.i]);
  if (!picks.length) throw new Error('模型没有选出任何论文');
  return { picks: picks.slice(0, n), usage };
}

/* ---------------- 正文 ---------------- */
function stripHtml(html) {
  const cut = html.search(/<h2[^>]*>\s*References\s*<\/h2>/i);
  let t = cut > 0 ? html.slice(0, cut) : html;
  t = t.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
       .replace(/<math[\s\S]*?<\/math>/gi, ' [MATH] ')
       .replace(/<[^>]+>/g, ' ')
       .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
       .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
       .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  return t;
}

async function fetchBody(id) {
  for (const suf of ['v1', 'v2', '']) {
    try {
      const html = await getText(`https://arxiv.org/html/${id}${suf}`);
      if (!/<html|ltx_/i.test(html)) continue;
      const figs = [...html.matchAll(/<img[^>]+src="([^"]+)"/g)]
        .map(m => m[1])
        .filter(s => /\.(png|jpe?g)$/i.test(s) && !s.includes('static.arxiv.org'));
      const text = stripHtml(html);
      // 控制输入长度：约 14000 token
      let body = text;
      if (ntok(body) > 14000) {
        body = body.slice(0, Math.floor(body.length * 14000 / ntok(body)));
      }
      return { body, figs: [...new Set(figs)] };
    } catch (e) { /* 试下一个后缀 */ }
  }
  return null;
}

/* ---------------- 图片 ---------------- */
async function shrinkToWebp(blob, maxEdge = 1200, quality = 0.82) {
  try {
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    cv.getContext('2d').drawImage(bmp, 0, 0, w, h);
    const out = await new Promise(res => cv.toBlob(res, 'image/webp', quality));
    return out && out.size < blob.size ? out : blob;
  } catch (e) {
    return blob;
  }
}

async function grabFigures(id, srcs, limit = 3) {
  const out = [];
  for (const src of srcs.slice(0, limit)) {
    try {
      const url = src.startsWith('http') ? src : `https://arxiv.org/html/${src}`;
      const raw = await getBlob(url);
      if (raw.size < 3000) continue;
      const webp = await shrinkToWebp(raw);
      const name = (url.split('/').pop() || 'fig').replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.(png|jpe?g)$/i, '') + '.webp';
      const key = `${id}/${name}`;
      await idbPut('figures', webp, key);
      out.push({ file: key, caption: '' });
    } catch (e) { /* 单张失败不影响 */ }
  }
  return out;
}


/* 摘要译文：用占位符来回替换，保证公式一个字符都不变 */
async function translateAbstract(item) {
  const raw = item.abstract || '';
  if (!raw) return { text: '', usage: { input: 0, output: 0 } };

  const { masked, formulas } = maskFormulas(raw);
  const sys = '你是学术翻译。把用户给的英文摘要翻成中文，要求：\n' +
    '1. 术语保留英文，例如 星族 (stellar population)。\n' +
    '2. 文中的 [[F1]] [[F2]] 这类占位符代表公式，必须**逐字原样保留**（方括号也要留着），' +
    '放在对应位置；不要翻译、不要改写、不要删除、不要改编号。\n' +
    '3. 只输出中文译文本身，不要任何解释或前后缀。';
  let out = await chat(
    [{ role: 'system', content: sys }, { role: 'user', content: masked }],
    { json: false, maxTokens: 1200, temp: 0.2 }
  );
  let text = restoreFormulas(out.text.trim(), formulas);
  let usage = { ...out.usage };

  const kept = formulas.length ? formulas.filter(f => text.includes(f)).length : formulas.length;
  if (formulas.length && kept < Math.ceil(formulas.length * 0.8)) {
    // 占位符被吃掉了，重试一次，明确要求逐字保留
    const retry = await chat(
      [{ role: 'system', content: sys },
       { role: 'user', content: masked },
       { role: 'assistant', content: out.text },
       { role: 'user', content: '你漏掉了公式占位符。请重新翻译，[[F1]] [[F2]] 这样的标记必须一个不少地原样保留在原位。' }],
      { json: false, maxTokens: 1200, temp: 0.1 }
    );
    text = restoreFormulas(retry.text.trim(), formulas);
    usage.input += retry.usage.input;
    usage.output += retry.usage.output;
  }
  return { text, usage };
}

/* ---------------- 卡片 ---------------- */
const CARD_SYSTEM = `你是一个严谨的科研助理，为一个忙碌的研究者写每日论文卡片。
读者方向见下方 user 消息开头。

严格遵守：
1. 只使用论文原文出现的数字。绝不推算、绝不补全、绝不编造。
2. 事实与判断分开：abstract_zh / background / summary 是事实；comment / verdict 是你的判断。
3. 论文没讲清楚的地方，写「不确定」，不要猜。
4. 中文写作，术语保留英文，例如 星族 (stellar population)。
4b. abstract_zh 字段留空字符串，摘要译文由另一个步骤单独生成。
5. 语气克制、学术、有一点温度。不用感叹号，不用「必读」「炸裂」这类词。
6. comment 必须指出这篇的弱点，不能全是好话。

只输出一个 JSON 对象，不要解释、不要 markdown 代码块：
{
  "title_zh": "中文标题，不超过 30 字",
  "verdict": "一句话结论，不超过 40 字，不复述摘要",
  "abstract_zh": "", 
  "background": "研究背景：这篇在填哪个坑？150-260 字",
  "summary": ["做了什么，≤60字", "方法，≤60字", "结论，≤70字"],
  "comment": "判断：卖点是否成立、实验够不够、和哪篇是一挂、值不值得读。130-220 字",
  "read_suggestion": "建议读哪几节",
  "mood": "impressed | neutral | skeptical"
}`;

async function makeCard(item, body) {
  const user = `用户研究方向：${CFG.interest || '未填写'}

论文标题：${item.title}
arXiv: ${item.id}

全文（已去除参考文献）：

${body}`;
  const { value, usage } = await chatJson(
    [{ role: 'system', content: CARD_SYSTEM }, { role: 'user', content: user }],
    { maxTokens: 3500, temp: 0.3 }
  );
  return { card: value, usage };
}

/* ---------------- 主流程 ---------------- */
async function runDaily(onProgress) {
  if (!hasKey()) throw new Error('先去设置里填 DeepSeek API key');
  const report = (k, msg, pct) => { try { onProgress && onProgress({ stage: k, msg, pct }); } catch (e) {} };

  const cats = (CFG.categories && CFG.categories.length) ? CFG.categories : ['astro-ph.GA'];
  report('feed', '抓取 arXiv 公告…', 4);

  let items = [], pubDates = [];
  const feedErrs = [];
  for (const c of cats) {
    try {
      const { items: got, pub } = await fetchFeed(c);
      items = items.concat(got);
      if (pub) pubDates.push(pub);
      if (!got.length) feedErrs.push(`${c}: 返回 0 条`);
    } catch (e) {
      feedErrs.push(`${c}: ${e.message}`);
    }
  }
  const seen = new Set();
  items = items.filter(x => (seen.has(x.id) ? false : (seen.add(x.id), true)));
  dbg('run', 'fetched', { cats: cats.join('+'), total: items.length, pubDates: pubDates.join('|') });
  if (!items.length) {
    const onlyEmpty = feedErrs.length > 0 && feedErrs.every(x => x.includes('返回 0 条'));
    throw new Error(onlyEmpty
      ? 'arXiv 今天没有新公告（周末或美国假日）'
      : '抓取失败 — ' + (feedErrs.slice(0, 2).join(' ／ ') || '未知错误'));
  }

  const date = pubDates.sort().pop() || new Date().toISOString().slice(0, 10);
  const exists = await idbGet('days', date);
  if (exists) {
    const n = (items || []).length;
    dbg('run', 'skip-exists', { date, items: n });
    return {
      skipped: true, date,
      reason: `arXiv 还没有新一批公告（最近一批 ${date}，共 ${n} 篇，已生成过）`,
    };
  }

  report('rank', `共 ${items.length} 篇，正在筛选…`, 12);
  const pool = items.slice(0, 60);
  const { picks, usage: uRank } = await rank(pool, CFG.topN || 5);

  const usage = { input: uRank.input, output: uRank.output };
  const papers = [];
  const fails = [];
  for (let k = 0; k < picks.length; k++) {
    const it = pool[picks[k].i];
    if (!it) continue;
    const pct = 20 + Math.round((k / picks.length) * 70);
    report('body', `[${k + 1}/${picks.length}] 读取正文 ${it.id}`, pct);
    let got = null;
    try { got = await fetchBody(it.id); }
    catch (e) { fails.push(`${it.id} 正文: ${e.message}`); continue; }
    if (!got) { dbg('body', 'no-html', { id: it.id }); fails.push(`${it.id} 正文: 没有 HTML 版`); continue; }
    dbg('body', 'ok', { id: it.id, chars: got.body.length, figs: got.figs.length });

    report('fig', `[${k + 1}/${picks.length}] 下载插图`, pct + 4);
    const figures = await grabFigures(it.id, got.figs);

    report('card', `[${k + 1}/${picks.length}] 写卡片 ${it.id}`, pct + 8);
    let res;
    try {
      res = await makeCard(it, got.body);
    } catch (e) {
      dbg('card', 'fail', { id: it.id, err: e.message.slice(0, 100) });
      fails.push(`${it.id} 卡片: ${e.message}`);
      continue;
    }
    usage.input += res.usage.input;
    usage.output += res.usage.output;
    const c = res.card;
    let absZh = '';
    try {
      const tr = await translateAbstract(it);
      absZh = tr.text;
      usage.input += tr.usage.input;
      usage.output += tr.usage.output;
    } catch (e) {
      absZh = c.abstract_zh || '';
    }
    papers.push({
      id: it.id,
      title_en: it.title,
      title_zh: c.title_zh || it.title,
      abstract_en: it.abstract,
      verdict: c.verdict || '',
      abstract_zh: absZh || c.abstract_zh || '',
      background: c.background || '',
      summary: c.summary || [],
      comment: c.comment || '',
      read_suggestion: c.read_suggestion || '',
      mood: c.mood || 'neutral',
      figures,
      why: picks[k].why || '',
    });
  }

  if (!papers.length) {
    const detail = fails.slice(0, 3).join(' ／ ') || '未知原因';
    throw new Error('全部处理失败 — ' + detail);
  }

  usage.total = usage.input + usage.output;
  const day = {
    date,
    label: date.slice(5).replace('-', '.'),
    scanned: items.length,
    matched: papers.length,
    local: true,
    greeting: `今天 ${cats.join(' / ')} 共 ${items.length} 篇，按你的方向选了 ${papers.length} 篇。`,
    papers,
    usage,
    model: CFG.model,
  };
  await idbPut('days', day);
  const warn = fails.length ? `（${fails.length} 篇失败）` : '';
  report('done', `完成：${papers.length} 篇 · ${usage.total} tokens${warn}`, 100);
  await prune();
  return day;
}

/* ---------------- 维护 ---------------- */
async function prune() {
  const keep = CFG.keepDays || 60;
  const figKeep = Math.min(CFG.figPurgeDays || 30, keep);
  const keys = (await idbKeys('days')).sort().reverse();   // 新 -> 旧

  // ① 超出「整天保留」的直接删掉（含图）
  const drop = keys.slice(keep);
  for (const d of drop) {
    const day = await idbGet('days', d);
    for (const p of (day && day.papers) || []) {
      for (const f of p.figures || []) await idbDel('figures', f.file).catch(() => {});
    }
    await idbDel('days', d).catch(() => {});
  }

  // ② 在「整天保留」之内、但超出「插图保留」的：只删图，卡片留着
  const strip = keys.slice(figKeep, keep);
  let purged = 0;
  for (const d of strip) {
    const day = await idbGet('days', d);
    if (!day || day.figsPurged) continue;
    for (const p of day.papers || []) {
      for (const f of p.figures || []) {
        await idbDel('figures', f.file).catch(() => {});
        purged++;
      }
      p.figures = [];       // 界面上会显示 NO FIGURE
    }
    day.figsPurged = true;
    await idbPut('days', day);
  }
  if (drop.length || purged) {
    console.info(`[prune] 删除 ${drop.length} 天，清理 ${purged} 张过期插图`);
  }
  return { days: drop.length, figures: purged };
}

async function listDays() { return (await idbKeys('days')).sort().reverse(); }
async function getDay(date) { return await idbGet('days', date); }

async function figureURL(key) {
  const b = await idbGet('figures', key);
  return b ? URL.createObjectURL(b) : '';
}

async function usageStats() {
  const days = await listDays();
  const hist = [];
  for (const d of days.slice(0, 30)) {
    const day = await idbGet('days', d);
    if (day && day.usage) hist.push({ date: d, ...day.usage });
  }
  return hist;
}

async function clearAll() {
  const days = await listDays();
  for (const d of days) {
    const day = await idbGet('days', d);
    for (const p of (day && day.papers) || []) {
      for (const f of p.figures || []) await idbDel('figures', f.file).catch(() => {});
    }
    await idbDel('days', d).catch(() => {});
  }
}

window.LocalEngine = {
  diagnostics, dbg,
  loadCfg, saveCfg, hasKey, getCfg: () => CFG,
  req: nativeReq,
  runDaily, listDays, getDay, figureURL, usageStats, clearAll,
  estimateTokens: ntok,
};
})();
