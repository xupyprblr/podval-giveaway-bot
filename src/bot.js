// Логика бота: панель админа с кнопками, расписание конкурса, участие, проверка подписки, итоги по кнопке админа, перерозыгрыш.
import { isChannelMember } from './tg.js';
import { shuffle } from './random.js';

export function readConfig(env) {
  return {
    channelId: env.CHANNEL_ID,                       // @username канала или -100…
    channelUrl: env.CHANNEL_URL,                     // https://t.me/…
    youtubeUrl: env.YOUTUBE_URL,                     // https://youtube.com/@…
    botUsername: String(env.BOT_USERNAME || '').replace(/^@/, ''),
    admins: String(env.ADMIN_IDS || '').split(/[,\s]+/).filter(Boolean).map(Number),
    tzOffsetMin: Number(env.TZ_OFFSET_MIN ?? 180),   // по умолчанию Москва, UTC+3
    winnersCount: Number(env.WINNERS_COUNT || 3),
    confirmHours: Number(env.CONFIRM_HOURS || 48),
    prize: env.PRIZE || 'футболку',
  };
}

export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** «31.12.2026 20:00» в часовом поясе конкурса → unix-секунды. */
export function parseDate(text, tzOffsetMin) {
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/.exec(String(text).trim());
  if (!m) return null;
  const [, d, mo, y, h = '0', mi = '0'] = m;
  const ms = Date.UTC(+y, +mo - 1, +d, +h, +mi) - tzOffsetMin * 60000;
  const check = new Date(ms + tzOffsetMin * 60000);
  if (check.getUTCDate() !== +d || check.getUTCMonth() !== +mo - 1 || +h > 23) return null;
  return Math.floor(ms / 1000);
}

const DATE_RE = /\d{1,2}\.\d{1,2}\.\d{4}(?:\s+\d{1,2}:\d{2})?/g;

/** «01.12.2026 12:00 31.12.2026 20:00» → [unix, unix]; пусто → []; мусор → null. */
export function parseDates(text, tzOffsetMin) {
  const s = String(text ?? '').trim();
  if (!s) return [];
  if (s.replace(DATE_RE, '').replace(/[\s\-–—]/g, '') !== '') return null;
  const ts = (s.match(DATE_RE) || []).map((d) => parseDate(d, tzOffsetMin));
  return ts.some((t) => t === null) ? null : ts;
}

export function formatDate(unix, tzOffsetMin) {
  const t = new Date(unix * 1000 + tzOffsetMin * 60000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(t.getUTCDate())}.${p(t.getUTCMonth() + 1)}.${t.getUTCFullYear()} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
}

const ENTITY_TAGS = {
  bold: ['<b>', '</b>'], italic: ['<i>', '</i>'], underline: ['<u>', '</u>'], strikethrough: ['<s>', '</s>'],
  spoiler: ['<tg-spoiler>', '</tg-spoiler>'], code: ['<code>', '</code>'], pre: ['<pre>', '</pre>'],
  blockquote: ['<blockquote>', '</blockquote>'], expandable_blockquote: ['<blockquote expandable>', '</blockquote>'],
};

/** Текст сообщения Telegram с форматированием (entities) → HTML для parse_mode HTML. */
export function entitiesToHtml(text, entities = []) {
  const opens = new Map(), closes = new Map();
  const add = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
  entities.forEach((e, i) => {
    let tag = ENTITY_TAGS[e.type];
    if (e.type === 'text_link') tag = [`<a href="${esc(e.url)}">`, '</a>'];
    if (e.type === 'text_mention' && e.user) tag = [`<a href="tg://user?id=${Number(e.user.id)}">`, '</a>'];
    if (!tag) return;
    add(opens, e.offset, { i, tag: tag[0], end: e.offset + e.length });
    add(closes, e.offset + e.length, { i, tag: tag[1] });
  });
  let out = '';
  const stack = [];
  for (let pos = 0; pos <= text.length; pos++) {
    for (const cl of (closes.get(pos) || []).sort((a, b) => stack.lastIndexOf(b.i) - stack.lastIndexOf(a.i))) {
      out += cl.tag;
      stack.splice(stack.lastIndexOf(cl.i), 1);
    }
    for (const op of (opens.get(pos) || []).sort((a, b) => b.end - a.end)) { out += op.tag; stack.push(op.i); }
    if (pos < text.length) out += esc(text[pos]);
  }
  // сущность за концом текста (битые offset) — закрываем, чтобы HTML остался валидным
  const tagOf = new Map();
  for (const list of closes.values()) for (const cl of list) tagOf.set(cl.i, cl.tag);
  while (stack.length) out += tagOf.get(stack.pop());
  return out;
}

export function mention(p) {
  if (p.username) return '@' + esc(p.username);
  return `<a href="tg://user?id=${Number(p.user_id)}">${esc(p.first_name || 'участник')}</a>`;
}

// Новые таблицы и колонки поверх уже созданной базы. Повторный запуск безопасен.
const MIGRATIONS = [
  'ALTER TABLE giveaways ADD COLUMN channel_id TEXT',
  'ALTER TABLE giveaways ADD COLUMN channel_title TEXT',
  'ALTER TABLE giveaways ADD COLUMN channel_url TEXT',
  'ALTER TABLE giveaways ADD COLUMN post_media_type TEXT',
  'ALTER TABLE giveaways ADD COLUMN post_media_id TEXT',
  'ALTER TABLE giveaways ADD COLUMN result_text TEXT',
  'ALTER TABLE giveaways ADD COLUMN result_media_type TEXT',
  'ALTER TABLE giveaways ADD COLUMN result_media_id TEXT',
  `CREATE TABLE IF NOT EXISTS channels (chat_id TEXT PRIMARY KEY, title TEXT, username TEXT, url TEXT,
     is_admin INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS admin_state (user_id INTEGER PRIMARY KEY, awaiting TEXT NOT NULL,
     giveaway_id INTEGER, created_at INTEGER NOT NULL)`,
];
const migrated = new WeakMap();
export function ensureSchema(db) {
  if (!migrated.has(db)) {
    migrated.set(db, (async () => {
      for (const sql of MIGRATIONS) {
        try { await db.prepare(sql).run(); } catch (e) { if (!/duplicate column/i.test(String(e.message || e))) throw e; }
      }
    })().catch((e) => { migrated.delete(db); throw e; }));
  }
  return migrated.get(db);
}

export function createBot({ db, tg, config, now = () => Math.floor(Date.now() / 1000) }) {
  const c = config;
  const isAdmin = (id) => c.admins.includes(Number(id));
  const send = (chatId, text, extra = {}) =>
    tg.call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
  const notifyAdmins = async (text, extra) => {
    for (const a of c.admins) await send(a, text, extra).catch(() => {});
  };
  const tzLabel = () => (c.tzOffsetMin === 180 ? 'МСК' : `UTC${c.tzOffsetMin >= 0 ? '+' : ''}${c.tzOffsetMin / 60}`);
  // канал конкурса: свой у каждого конкурса, иначе канал по умолчанию из настроек
  const chId = (g) => g?.channel_id || c.channelId;
  const chUrl = (g) => g?.channel_url || c.channelUrl;
  const chTitle = (g) => g?.channel_title || c.channelId;
  const fmt = (t) => `${formatDate(t, c.tzOffsetMin)} ${tzLabel()}`;
  const until = (g) => (g.ends_at ? `до ${fmt(g.ends_at)}` : 'до объявления итогов');

  // ---------- база ----------
  const q = {
    giveaway: (id) => db.prepare('SELECT * FROM giveaways WHERE id = ?').bind(id).first(),
    current: () => db.prepare("SELECT * FROM giveaways WHERE status != 'drawn' ORDER BY id DESC LIMIT 1").first(),
    latest: () => db.prepare('SELECT * FROM giveaways ORDER BY id DESC LIMIT 1').first(),
    participant: (gid, uid) => db.prepare('SELECT * FROM participants WHERE giveaway_id = ? AND user_id = ?').bind(gid, uid).first(),
    count: async (gid) => (await db.prepare('SELECT COUNT(*) AS n FROM participants WHERE giveaway_id = ?').bind(gid).first()).n,
    winners: async (gid) => (await db.prepare(
      `SELECT w.*, p.username, p.first_name, p.number FROM winners w
       JOIN participants p ON p.giveaway_id = w.giveaway_id AND p.user_id = w.user_id
       WHERE w.giveaway_id = ? ORDER BY w.place, w.drawn_at`).bind(gid).all()).results,
    winner: (gid, uid) => db.prepare(
      `SELECT w.*, p.username, p.first_name, p.number FROM winners w
       JOIN participants p ON p.giveaway_id = w.giveaway_id AND p.user_id = w.user_id
       WHERE w.giveaway_id = ? AND w.user_id = ?`).bind(gid, uid).first(),
    activeWin: (uid) => db.prepare(
      `SELECT w.* FROM winners w JOIN giveaways g ON g.id = w.giveaway_id
       WHERE w.user_id = ? AND g.status = 'drawn' AND w.status IN ('pending','confirmed') ORDER BY w.giveaway_id DESC LIMIT 1`).bind(uid).first(),
  };

  // ---------- кнопка под постом ----------
  function postMarkup(g, n) {
    if (g.status === 'drawn') return { inline_keyboard: [[{ text: '🏁 Итоги подведены', url: chUrl(g) }]] };
    if (g.status !== 'active') return { inline_keyboard: [[{ text: `🔒 Приём закрыт · ${n}`, url: chUrl(g) }]] };
    return { inline_keyboard: [[{ text: `🎁 Участвовать · ${n}`, url: `https://t.me/${c.botUsername}?start=g${g.id}` }]] };
  }

  async function refreshPost(g) {
    if (!g.post_message_id) return;
    const n = await q.count(g.id);
    // что сейчас нарисовано на кнопке: число участников, «закрыт · N» или «итоги»
    const key = g.status === 'active' ? n : g.status === 'drawn' ? -999999 : -100000 - n;
    if (key === g.counter_shown) return;
    try {
      await tg.call('editMessageReplyMarkup', { chat_id: chId(g), message_id: g.post_message_id, reply_markup: postMarkup(g, n) });
    } catch (e) {
      if (!/not modified/i.test(e.description || '')) throw e;
    }
    await db.prepare('UPDATE giveaways SET counter_shown = ? WHERE id = ?').bind(key, g.id).run();
  }

  // ---------- участник ----------
  function stepScreen(g, step) {
    if (step === 'tg') {
      return {
        text: `🎄 <b>Новогодний конкурс Подвального акробата</b>\n\nРазыгрываем ${g.winners_count} × ${esc(c.prize)}. Приём заявок: <b>${until(g)}</b>.\n\n<b>Шаг 1 из 2.</b> Подпишись на Telegram-канал и нажми «Проверить».`,
        reply_markup: { inline_keyboard: [[{ text: '📢 Открыть канал', url: chUrl(g) }], [{ text: '✅ Проверить', callback_data: `chk:${g.id}` }]] },
      };
    }
    return {
      text: `✅ Подписка на Telegram-канал есть.\n\n<b>Шаг 2 из 2.</b> Подпишись на YouTube-канал и нажми «Я подписан».\n\nПобедителя попросим показать подписку на YouTube, так что подпишись по-честному 🙂`,
      reply_markup: { inline_keyboard: [[{ text: '▶️ Открыть YouTube', url: c.youtubeUrl }], [{ text: '✅ Я подписан на YouTube', callback_data: `join:${g.id}` }]] },
    };
  }

  function doneText(g, p) {
    return `🎉 <b>Ты в игре!</b> Твой номер участника: <b>№${p.number}</b>.\n\nПриём заявок ${until(g)}, итоги объявим в канале. Не отписывайся от Telegram и YouTube: перед розыгрышем бот проверит подписку, а победитель покажет подписку на YouTube.`;
  }

  async function openGiveaway(chatId, user, gid, editMessageId) {
    const g = gid ? await q.giveaway(gid) : await q.current();
    const reply = (text, extra = {}) =>
      editMessageId
        ? tg.call('editMessageText', { chat_id: chatId, message_id: editMessageId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra })
            .catch((e) => { if (!/not modified/i.test(e.description || '')) throw e; })
        : send(chatId, text, extra);

    if (!g || ['draft', 'starting'].includes(g.status)) return reply('Сейчас нет активного конкурса. Следи за каналом 🙂');
    const p = await q.participant(g.id, user.id);
    if (p) return reply(doneText(g, p));
    if (g.status === 'scheduled') return reply(`Конкурс начнётся ${fmt(g.starts_at)}. Следи за каналом 🙂`);
    if (g.status !== 'active') return reply('Приём заявок в этом конкурсе уже закрыт.');

    const member = await isChannelMember(tg, chId(g), user.id);
    const s = stepScreen(g, member ? 'yt' : 'tg');
    return reply(s.text, { reply_markup: s.reply_markup });
  }

  async function join(chatId, user, gid, messageId) {
    const g = await q.giveaway(gid);
    if (!g || g.status !== 'active') {
      return { alert: 'Приём заявок закрыт.' };
    }
    let p = await q.participant(g.id, user.id);
    if (!p) {
      if (!(await isChannelMember(tg, chId(g), user.id))) {
        const s = stepScreen(g, 'tg');
        await tg.call('editMessageText', { chat_id: chatId, message_id: messageId, text: s.text, parse_mode: 'HTML', reply_markup: s.reply_markup }).catch(() => {});
        return { alert: 'Не вижу подписки на Telegram-канал. Подпишись и попробуй ещё раз.' };
      }
      for (let i = 0; i < 5 && !p; i++) {
        await db.prepare(
          `INSERT OR IGNORE INTO participants (giveaway_id, user_id, number, username, first_name, joined_at)
           SELECT ?, ?, COALESCE(MAX(number), 0) + 1, ?, ?, ? FROM participants WHERE giveaway_id = ?`
        ).bind(g.id, user.id, user.username || null, user.first_name || null, now(), g.id).run();
        p = await q.participant(g.id, user.id);
      }
      if (!p) return { alert: 'Что-то пошло не так, нажми ещё раз.' };
    }
    await tg.call('editMessageText', { chat_id: chatId, message_id: messageId, text: doneText(g, p), parse_mode: 'HTML' }).catch(() => {});
    return { alert: null };
  }

  // ---------- розыгрыш ----------
  /** Выбирает до `need` новых победителей среди тех, кто ещё не побеждал и подписан на канал. */
  async function pick(g, need) {
    const pool = (await db.prepare(
      `SELECT * FROM participants WHERE giveaway_id = ? AND left_channel = 0
       AND user_id NOT IN (SELECT user_id FROM winners WHERE giveaway_id = ?)`).bind(g.id, g.id).all()).results;
    const picked = [];
    for (const p of shuffle(pool)) {
      if (picked.length >= need) break;
      if (await isChannelMember(tg, chId(g), p.user_id)) picked.push(p);
      else await db.prepare('UPDATE participants SET left_channel = 1 WHERE giveaway_id = ? AND user_id = ?').bind(g.id, p.user_id).run();
    }
    return picked;
  }

  async function congratulate(g, p, place) {
    const text = `🎉 <b>Поздравляем, ты победил в новогоднем конкурсе Подвального акробата!</b> (место ${place}, твой номер №${p.number})\n\n` +
      `Чтобы забрать ${esc(c.prize)}, в течение <b>${c.confirmHours} ч</b> пришли сюда скриншот или запись экрана, где видна твоя подписка на YouTube-канал. Без подтверждения приз разыграем заново.`;
    try {
      await send(p.user_id, text);
    } catch {
      await notifyAdmins(`⚠️ Не смог написать победителю ${mention(p)} (№${p.number}, место ${place}): похоже, он заблокировал бота. Свяжитесь вручную или /reroll ${place}.`);
    }
  }

  /** Текст поста с итогами по текущим (не заменённым) победителям. */
  async function resultText(g) {
    const total = await q.count(g.id);
    const ws = (await q.winners(g.id)).filter((w) => w.status !== 'rejected');
    const list = ws.length
      ? ws.map((w) => `${w.place}. ${mention(w)} (№${w.number})`).join('\n')
      : 'Участников не нашлось 😢';
    const head = g.result_text || '🎄 <b>Итоги новогоднего конкурса!</b>';
    const text = `${head}\n\nУчастников: <b>${total}</b>\n\n<b>Победители:</b>\n${list}\n\n` +
      `Победители, бот уже написал вам в личку. Подтвердите подписку на YouTube в течение ${c.confirmHours} ч, иначе приз уйдёт другому участнику.`;
    return { text, ws, total, list };
  }

  const drawButton = (gid) => ({ inline_keyboard: [[{ text: '🎲 Выбрать победителей', callback_data: `draw:${gid}` }]] });
  const draftButtons = (g) => ({ inline_keyboard: [
    [{ text: '📢 Опубликовать в канал', callback_data: `pub:${g.id}` }],
    [{ text: '✏️ Свой текст и фото', callback_data: 'a:rtext' }],
    ...(g.result_text || g.result_media_id ? [[{ text: '↩️ Стандартный текст без фото', callback_data: 'a:set:rtext:-' }]] : []),
  ] });

  /** Пост с итогами (текст или медиа с подписью) в чат chatId. */
  async function sendResult(g, chatId, extra = {}) {
    const { text } = await resultText(g);
    const method = MEDIA[g.result_media_type];
    if (!method || !g.result_media_id) return send(chatId, text, extra);
    return tg.call(method, { chat_id: chatId, [g.result_media_type]: g.result_media_id, caption: text, parse_mode: 'HTML', ...extra });
  }

  /** Показывает админам черновик поста с итогами и кнопку публикации. */
  async function sendDraft(g) {
    const { text, total } = await resultText(g);
    const left = (await db.prepare('SELECT COUNT(*) AS n FROM participants WHERE giveaway_id = ? AND left_channel = 1').bind(g.id).first()).n;
    await notifyAdmins(`📝 <b>Победители выбраны.</b> Участников: ${total}, отписались к итогам: ${left}.\nНиже черновик поста. В канал он уйдёт только после кнопки «Опубликовать», победителям бот напишет тогда же. ` +
      'Заголовок можно заменить своим текстом и добавить фото: кнопка «✏️ Свой текст и фото».');
    const fresh = await q.giveaway(g.id);
    for (const a of c.admins) await sendResult(fresh, a, { reply_markup: draftButtons(fresh) }).catch(() => {});
  }

  /** Первое нажатие: выбрать победителей и показать черновик. В канал ничего не уходит. */
  async function draw(gid) {
    const g = gid ? await q.giveaway(gid) : await q.current();
    if (!g) return { error: 'Нет активного конкурса.' };
    if (g.status === 'scheduled') return { error: 'Конкурс ещё не начался.' };
    if (g.status === 'preview') {
      await sendDraft(g);
      return { error: 'Победители уже выбраны, прислал черновик ещё раз.' };
    }
    const lock = await db.prepare("UPDATE giveaways SET status = 'drawing' WHERE id = ? AND status IN ('active','closed')").bind(g.id).run();
    if (!lock.meta?.changes) return { error: 'Итоги этого конкурса уже подводятся или подведены.' };

    let picked;
    try {
      picked = await pick(g, g.winners_count);
    } catch (e) {
      await db.prepare("UPDATE giveaways SET status = 'closed' WHERE id = ?").bind(g.id).run();
      throw e;
    }
    const t = now();
    for (let i = 0; i < picked.length; i++) {
      await db.prepare('INSERT INTO winners (giveaway_id, user_id, place, status, drawn_at) VALUES (?, ?, ?, ?, ?)')
        .bind(g.id, picked[i].user_id, i + 1, 'pending', t).run();
    }
    await db.prepare("UPDATE giveaways SET status = 'preview', drawn_at = ? WHERE id = ?").bind(t, g.id).run();
    await refreshPost({ ...g, status: 'preview' }).catch(() => {});
    await sendDraft(g);
    return { picked };
  }

  /** Второе нажатие: опубликовать итоги в канал и написать победителям. */
  async function publish(gid) {
    const g = gid ? await q.giveaway(gid) : await q.current();
    if (!g) return { error: 'Нет конкурса.' };
    const lock = await db.prepare("UPDATE giveaways SET status = 'drawn' WHERE id = ? AND status = 'preview'").bind(g.id).run();
    if (!lock.meta?.changes) return { error: g.status === 'drawn' ? 'Итоги уже опубликованы.' : 'Сначала выбери победителей.' };

    const { ws } = await resultText(g);
    let post;
    try {
      post = await sendResult(g, chId(g), g.post_message_id ? { reply_parameters: { message_id: g.post_message_id, allow_sending_without_reply: true } } : {});
    } catch (e) {
      await db.prepare("UPDATE giveaways SET status = 'preview' WHERE id = ?").bind(g.id).run();
      return { error: `Не получилось опубликовать: ${e.message}` };
    }
    await refreshPost({ ...g, status: 'drawn' }).catch(() => {});
    for (const w of ws) await congratulate(g, w, w.place);
    await notifyAdmins('✅ Итоги опубликованы в канале, победителям написал.');
    return { post };
  }

  async function reroll(gid, place) {
    const g = await q.giveaway(gid);
    if (!g || g.status !== 'drawn') return { error: 'Сначала подведи итоги (/draw).' };
    const ws = await q.winners(g.id);
    const old = ws.find((w) => w.place === place && w.status !== 'rejected');
    if (!old) return { error: `Нет действующего победителя на месте ${place}.` };
    await db.prepare("UPDATE winners SET status = 'rejected' WHERE giveaway_id = ? AND user_id = ?").bind(g.id, old.user_id).run();
    send(old.user_id, 'К сожалению, подписку подтвердить не удалось, приз разыгран заново. Спасибо за участие!').catch(() => {});

    const [p] = await pick(g, 1);
    if (!p) {
      await notifyAdmins(`Место ${place}: замены не нашлось, участники закончились.`);
      return { error: 'Больше некого выбрать.' };
    }
    await db.prepare('INSERT INTO winners (giveaway_id, user_id, place, status, drawn_at) VALUES (?, ?, ?, ?, ?)')
      .bind(g.id, p.user_id, place, 'pending', now()).run();
    await send(chId(g), `🔁 <b>Перерозыгрыш, место ${place}.</b> Новый победитель: ${mention(p)} (№${p.number}). Бот написал тебе в личку!`);
    await congratulate(g, p, place);
    await notifyAdmins(`🔁 Место ${place}: ${mention(old)} → ${mention(p)} (№${p.number}).`);
    return { picked: p };
  }

  // ---------- админка ----------
  const HELP = `<b>Команды админа</b> (время ${tzLabel()})
/menu — панель конкурса с кнопками (то же, что /start)
/new [НАЧАЛО] [ОКОНЧАНИЕ] — создать конкурс. Даты в виде ДД.ММ.ГГГГ ЧЧ:ММ. Без дат: старт сейчас, приём до /close. Одна дата: старт сейчас, это окончание. Со второй строки можно дать свой текст поста.
/begin ДАТА — перенести начало (пока конкурс не начался). /begin без даты — начать сейчас
/end ДАТА — сменить окончание приёма заявок
/winners N — число победителей (до выбора победителей). По умолчанию ${c.winnersCount}
/stats — настройки, участники и победители
/close — закрыть приём заявок
/open — снова открыть приём
/draw — выбрать победителей и прислать черновик поста (в канал не публикует)
/publish — опубликовать черновик с итогами в канал
/reroll N — перерозыгрыш места N
/export — список участников в CSV
/myid — твой Telegram id`;

  function defaultPost(g) {
    return `🎄 <b>Новогодний конкурс!</b>\n\nРазыгрываем <b>${g.winners_count} × ${esc(c.prize)}</b> Подвального акробата.\n\n<b>Условия:</b>\n1. Подписка на этот канал\n2. Подписка на <a href="${esc(c.youtubeUrl)}">YouTube-канал</a>\n3. Нажать «Участвовать» под постом\n\nПриём заявок <b>${until(g)}</b>, потом бот выберет победителей случайным образом. Удачи! 🍀`;
  }

  const MEDIA = { photo: 'sendPhoto', video: 'sendVideo', animation: 'sendAnimation' };
  const CAPTION_MAX = 1024; // ограничение Telegram на подпись к медиа

  /** Пост конкурса (текст или медиа с подписью) с кнопкой «Участвовать» в чат chatId. */
  function sendPost(g, chatId) {
    const text = g.post_text || defaultPost(g);
    const reply_markup = postMarkup({ ...g, status: 'active' }, 0);
    const method = MEDIA[g.post_media_type];
    if (!method || !g.post_media_id) return send(chatId, text, { reply_markup });
    return tg.call(method, { chat_id: chatId, [g.post_media_type]: g.post_media_id, caption: text, parse_mode: 'HTML', reply_markup });
  }

  /** Медиа из сообщения: самое большое фото, видео или гиф. */
  function mediaOf(msg) {
    if (msg.photo?.length) return { type: 'photo', id: msg.photo[msg.photo.length - 1].file_id };
    if (msg.animation) return { type: 'animation', id: msg.animation.file_id };
    if (msg.video) return { type: 'video', id: msg.video.file_id };
    return null;
  }

  /** Публикует пост конкурса в канал и открывает приём. */
  async function startGiveaway(g) {
    const post = await sendPost(g, chId(g));
    await db.prepare("UPDATE giveaways SET status = 'active', post_message_id = ?, counter_shown = 0 WHERE id = ?").bind(post.message_id, g.id).run();
    return post;
  }

  const schedule = (g) => `начало ${g.starts_at ? fmt(g.starts_at) : '—'}, приём заявок ${until(g)}, победителей: ${g.winners_count}`;

  async function adminCommand(msg, cmd, arg, rest) {
    const chat = msg.chat.id;
    switch (cmd) {
      case '/help': return send(chat, HELP);
      case '/start': case '/menu': case '/panel': {
        await clearState(msg.from.id);
        const p = await panel(await q.current());
        return send(chat, p.text, { reply_markup: p.reply_markup });
      }
      case '/new': {
        if (await q.current()) return send(chat, 'Уже есть незавершённый конкурс. Сначала подведи итоги (/draw, затем /publish).');
        const dates = parseDates(arg, c.tzOffsetMin);
        if (!dates || dates.length > 2) return send(chat, 'Не понял даты. Примеры:\n/new 01.12.2026 12:00 31.12.2026 20:00\n/new 31.12.2026 20:00 (старт сейчас)');
        const [startsAt, endsAt] = dates.length === 2 ? dates : [now(), dates[0] ?? null];
        if (endsAt && endsAt <= Math.max(now(), startsAt)) return send(chat, 'Окончание должно быть в будущем и позже начала.');
        const later = startsAt > now();
        const r = await db.prepare('INSERT INTO giveaways (status, winners_count, starts_at, ends_at, post_text, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *')
          .bind(later ? 'scheduled' : 'active', c.winnersCount, startsAt, endsAt, rest || null, now()).first();
        if (later) return send(chat, `🗓 Конкурс #${r.id} запланирован: ${schedule(r)}. Пост выйдет в канал автоматически в момент начала.`);
        try {
          await startGiveaway(r);
        } catch (e) {
          await db.prepare('DELETE FROM giveaways WHERE id = ?').bind(r.id).run();
          return send(chat, `Не получилось опубликовать в канал: ${esc(e.message)}\nПроверь, что бот админ канала с правом публикации.`);
        }
        return send(chat, `✅ Конкурс #${r.id} опубликован: ${schedule(r)}. После окончания пришлю кнопку выбора победителей.`);
      }
      case '/begin': {
        const g = await q.current();
        if (!g || g.status !== 'scheduled') return send(chat, 'Нет запланированного конкурса: начало можно менять только до старта.');
        if (!arg) {
          const r = await launchNow(g);
          return send(chat, r.error ? esc(r.error) : `✅ Конкурс #${g.id} начался, пост в канале.`);
        }
        const t = parseDate(arg, c.tzOffsetMin);
        if (!t || t <= now()) return send(chat, 'Нужна будущая дата. Пример: /begin 01.12.2026 12:00');
        if (g.ends_at && t >= g.ends_at) return send(chat, 'Начало должно быть раньше окончания.');
        await db.prepare('UPDATE giveaways SET starts_at = ? WHERE id = ?').bind(t, g.id).run();
        return send(chat, `Начало перенесено: ${schedule({ ...g, starts_at: t })}.`);
      }
      case '/winners': {
        const g = await q.current();
        if (!g || !['scheduled', 'active', 'closed'].includes(g.status)) return send(chat, 'Число победителей можно менять только до выбора победителей.');
        const n = Number(arg);
        if (!Number.isInteger(n) || n < 1 || n > 100) return send(chat, 'Пример: /winners 5 (от 1 до 100)');
        await db.prepare('UPDATE giveaways SET winners_count = ? WHERE id = ?').bind(n, g.id).run();
        const note = g.post_message_id ? '\nПост в канале уже опубликован, число призов в его тексте само не поменяется: поправь пост вручную.' : '';
        return send(chat, `Победителей в конкурсе #${g.id}: ${n}.${note}`);
      }
      case '/end': case '/date': {
        const g = await q.current();
        if (!g || !['scheduled', 'active', 'closed'].includes(g.status)) return send(chat, 'Нет конкурса с открытым приёмом заявок.');
        const t = parseDate(arg, c.tzOffsetMin);
        if (!t || t <= Math.max(now(), g.starts_at || 0)) return send(chat, 'Нужна будущая дата позже начала. Пример: /end 31.12.2026 20:00');
        const status = g.status === 'closed' ? 'active' : g.status;
        await db.prepare('UPDATE giveaways SET ends_at = ?, status = ? WHERE id = ?').bind(t, status, g.id).run();
        if (status !== g.status) await refreshPost({ ...g, status }).catch(() => {});
        return send(chat, `Окончание приёма: ${fmt(t)}${status !== g.status ? ', приём снова открыт' : ''}.`);
      }
      case '/stats': {
        const g = await q.latest();
        if (!g) return send(chat, 'Конкурсов ещё не было.');
        const n = await q.count(g.id);
        const ws = await q.winners(g.id);
        const st = { pending: '⏳ ждём подтверждение', confirmed: '✅ подтвердил', rejected: '❌ заменён' };
        const wl = ws.length ? '\n\n<b>Победители:</b>\n' + ws.map((w) => `${w.place}. ${mention(w)} (№${w.number}) ${st[w.status]}`).join('\n') : '';
        return send(chat, `Конкурс #${g.id}: <b>${g.status}</b>\n${schedule(g)}\nУчастников: <b>${n}</b>${wl}`);
      }
      case '/close': case '/open': {
        const g = await q.current();
        if (!g || !['active', 'closed'].includes(g.status)) return send(chat, 'Нет конкурса с приёмом заявок.');
        const status = cmd === '/close' ? 'closed' : 'active';
        // открыли после окончания — снимаем окончание, иначе cron сразу закроет снова
        const endsAt = status === 'active' && g.ends_at && g.ends_at <= now() ? null : g.ends_at;
        await db.prepare('UPDATE giveaways SET status = ?, ends_at = ? WHERE id = ?').bind(status, endsAt, g.id).run();
        await refreshPost({ ...g, status }).catch(() => {});
        return send(chat, cmd === '/close' ? 'Приём заявок закрыт.' : 'Приём заявок снова открыт.');
      }
      case '/draw': {
        const r = await draw();
        return r.error ? send(chat, r.error) : null;
      }
      case '/publish': {
        const r = await publish();
        return r.error ? send(chat, r.error) : null;
      }
      case '/reroll': {
        const g = await q.latest();
        const place = Number(arg);
        if (!g || !Number.isInteger(place) || place < 1) return send(chat, 'Пример: /reroll 2');
        const r = await reroll(g.id, place);
        return r.error ? send(chat, r.error) : null;
      }
      case '/export': {
        const g = await q.latest();
        if (!g) return send(chat, 'Конкурсов ещё не было.');
        const rows = (await db.prepare('SELECT * FROM participants WHERE giveaway_id = ? ORDER BY number').bind(g.id).all()).results;
        const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
        const csv = 'number,user_id,username,first_name,joined_at,left_channel\n' +
          rows.map((r) => [r.number, r.user_id, r.username, r.first_name, new Date(r.joined_at * 1000).toISOString(), r.left_channel].map(cell).join(',')).join('\n');
        return tg.sendDocument(chat, `giveaway-${g.id}.csv`, '﻿' + csv, `Участников: ${rows.length}`);
      }
      default: return send(chat, HELP);
    }
  }

  // ---------- каналы ----------
  let me = null;
  const botId = async () => (me ??= await tg.call('getMe')).id;

  /** Проверяет, что бот админ канала с правом публикации, и запоминает канал. Возвращает строку channels или { error }. */
  async function registerChannel(chatRef) {
    let chat;
    try {
      chat = await tg.call('getChat', { chat_id: chatRef });
    } catch {
      return { error: 'Не нашёл такой канал. Если канал закрытый, перешли сюда любой пост из него.' };
    }
    if (chat.type !== 'channel') return { error: 'Это не канал.' };
    let m;
    try { m = await tg.call('getChatMember', { chat_id: chat.id, user_id: await botId() }); } catch { m = null; }
    if (!m || m.status !== 'administrator' || m.can_post_messages === false) {
      return { error: `Бот не админ канала «${chat.title}» или не может публиковать. Добавь его админом с правом публикации и редактирования сообщений.` };
    }
    let url = chat.username ? `https://t.me/${chat.username}` : chat.invite_link;
    if (!url) url = await tg.call('exportChatInviteLink', { chat_id: chat.id }).catch(() => null);
    if (!url) return { error: 'У закрытого канала нет ссылки-приглашения, а бот не может её создать. Дай боту право приглашать участников.' };
    await ensureSchema(db);
    await db.prepare(`INSERT INTO channels (chat_id, title, username, url, is_admin, updated_at) VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(chat_id) DO UPDATE SET title = excluded.title, username = excluded.username, url = excluded.url, is_admin = 1, updated_at = excluded.updated_at`)
      .bind(String(chat.id), chat.title || null, chat.username || null, url, now()).run();
    return db.prepare('SELECT * FROM channels WHERE chat_id = ?').bind(String(chat.id)).first();
  }

  async function listChannels() {
    await ensureSchema(db);
    return (await db.prepare('SELECT * FROM channels WHERE is_admin = 1 ORDER BY updated_at DESC').all()).results;
  }

  /** Бота добавили в канал или убрали из админов. */
  async function onMyChatMember(u) {
    if (u.chat?.type !== 'channel') return;
    const st = u.new_chat_member?.status;
    if (st === 'administrator') {
      const ch = await registerChannel(u.chat.id);
      if (ch.error) return notifyAdmins(`⚠️ Бота добавили в канал «${esc(u.chat.title)}», но: ${esc(ch.error)}`);
      return notifyAdmins(`📢 Бот стал админом канала «${esc(ch.title)}». Его можно выбрать в карточке конкурса: /menu → «📢 Канал».`);
    }
    await ensureSchema(db);
    await db.prepare('UPDATE channels SET is_admin = 0, updated_at = ? WHERE chat_id = ?').bind(now(), String(u.chat.id)).run();
    return notifyAdmins(`⚠️ Бот больше не админ канала «${esc(u.chat.title)}», публиковать туда не сможет.`);
  }

  /** Канал из пересланного поста (новый и старый формат Telegram). */
  const forwardedChannel = (msg) =>
    (msg.forward_origin?.type === 'channel' ? msg.forward_origin.chat : null) || (msg.forward_from_chat?.type === 'channel' ? msg.forward_from_chat : null);

  /** Запуск прямо сейчас из черновика или расписания. Статус starting защищает от двойного поста. */
  async function launchNow(g, keepStart = false) {
    const t = keepStart ? g.starts_at : now();
    const lock = await db.prepare("UPDATE giveaways SET status = 'starting', starts_at = ? WHERE id = ? AND status IN ('draft','scheduled')").bind(t, g.id).run();
    if (!lock.meta?.changes) return { error: 'Конкурс уже запущен.' };
    try {
      await startGiveaway({ ...g, starts_at: t });
      return {};
    } catch (e) {
      await db.prepare('UPDATE giveaways SET status = ?, starts_at = ? WHERE id = ?').bind(g.status, g.starts_at, g.id).run();
      return { error: `Не получилось опубликовать в канал: ${e.message}. Проверь, что бот админ канала с правом публикации.` };
    }
  }

  // ---------- панель админа: кнопки и вопросы ----------
  const btn = (text, data) => ({ text, callback_data: data });
  const kb = (rows) => ({ inline_keyboard: rows });
  const edit = (chat, mid, text, markup) =>
    tg.call('editMessageText', { chat_id: chat, message_id: mid, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup })
      .catch((e) => { if (!/not modified/i.test(e.description || '')) throw e; });

  // что бот ждёт от админа текстом (переживает перезапуск Worker'а); схема догоняется сама
  const ensureState = () => ensureSchema(db);
  async function getState(uid) {
    await ensureState();
    return db.prepare('SELECT * FROM admin_state WHERE user_id = ?').bind(uid).first();
  }
  async function setState(uid, awaiting, gid) {
    await ensureState();
    await db.prepare('INSERT OR REPLACE INTO admin_state (user_id, awaiting, giveaway_id, created_at) VALUES (?, ?, ?, ?)').bind(uid, awaiting, gid, now()).run();
  }
  async function clearState(uid) {
    await ensureState();
    await db.prepare('DELETE FROM admin_state WHERE user_id = ?').bind(uid).run();
  }

  /** «31.12.2026 20:00», «31.12 20:00», «31.12», «20:00», «сейчас» → unix. Без года: ближайшая будущая дата. */
  function parseUserDate(text) {
    const s = String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (s === 'сейчас') return now();
    const full = parseDate(s, c.tzOffsetMin);
    if (full) return full;
    const local = new Date((now() + c.tzOffsetMin * 60) * 1000);
    const y = local.getUTCFullYear();
    let m = /^(\d{1,2}):(\d{2})$/.exec(s);
    if (m) {
      const day = `${local.getUTCDate()}.${local.getUTCMonth() + 1}.${y} ${m[1]}:${m[2]}`;
      const t = parseDate(day, c.tzOffsetMin);
      return t && t <= now() ? t + 86400 : t;
    }
    m = /^(\d{1,2})\.(\d{1,2})(?: (\d{1,2}):(\d{2}))?$/.exec(s);
    if (!m) return null;
    const make = (year) => parseDate(`${m[1]}.${m[2]}.${year}${m[3] ? ` ${m[3]}:${m[4]}` : ''}`, c.tzOffsetMin);
    const t = make(y);
    return t && t <= now() ? make(y + 1) : t;
  }

  const STATUS = {
    draft: '📝 черновик, в канале ещё нет', scheduled: '🗓 запланирован', starting: '⏳ публикуется', active: '🟢 идёт приём заявок',
    closed: '🔒 приём закрыт', drawing: '⏳ выбираю победителей', preview: '👀 победители выбраны, итоги не опубликованы', drawn: '🏁 итоги опубликованы',
  };
  const PRE = ['draft', 'scheduled'];
  const OPEN = ['draft', 'scheduled', 'active', 'closed'];

  async function panel(g) {
    if (!g) {
      return {
        text: '<b>Панель конкурса</b>\n\nСейчас конкурса нет. Создай черновик, настрой его кнопками и запусти.',
        reply_markup: kb([[btn('➕ Новый конкурс', 'a:new')], [btn('❓ Команды', 'a:help')]]),
      };
    }
    const n = await q.count(g.id);
    const lines = [
      `<b>Конкурс #${g.id}</b> · ${STATUS[g.status] || g.status}`, '',
      `🕐 Начало: <b>${g.starts_at ? fmt(g.starts_at) : 'сразу после запуска'}</b>`,
      `🏁 Окончание: <b>${g.ends_at ? fmt(g.ends_at) : 'нет, закрою вручную'}</b>`,
      `📢 Канал: <b>${esc(chTitle(g))}</b>`,
      `🏆 Победителей: <b>${g.winners_count}</b>`,
      `📝 Пост: <b>${g.post_text ? 'свой текст' : 'стандартный текст'}${g.post_media_id ? ` + ${{ photo: 'фото', video: 'видео', animation: 'гиф' }[g.post_media_type] || 'медиа'}` : ''}</b>`,
    ];
    if (!PRE.includes(g.status)) lines.push(`👥 Участников: <b>${n}</b>`);
    const rows = [];
    if (PRE.includes(g.status)) rows.push([btn('🕐 Начало', 'a:start'), btn('🏁 Окончание', 'a:end')]);
    else if (OPEN.includes(g.status)) rows.push([btn('🏁 Окончание', 'a:end')]);
    if (PRE.includes(g.status)) rows.push([btn('📢 Канал', 'a:channel'), btn('🏆 Победителей', 'a:winners')], [btn('📝 Текст поста', 'a:text')]);
    else if (OPEN.includes(g.status)) rows.push([btn('🏆 Победителей', 'a:winners')]);
    if (PRE.includes(g.status)) rows.push([btn('👁 Как будет выглядеть пост', 'a:preview')]);
    if (g.status === 'draft') rows.push([btn('🚀 Запустить', 'a:launch')], [btn('🗑 Удалить черновик', 'a:delask')]);
    if (g.status === 'scheduled') rows.push([btn('▶️ Начать сейчас', 'a:now')], [btn('🗑 Отменить конкурс', 'a:delask')]);
    if (g.status === 'active') rows.push([btn('🔒 Закрыть приём', 'a:close')], [btn('🎲 Выбрать победителей', 'a:drawask')]);
    if (g.status === 'closed') rows.push([btn('🔓 Открыть приём', 'a:open')], [btn('🎲 Выбрать победителей', `draw:${g.id}`)]);
    if (g.status === 'preview') rows.push([btn('📝 Показать черновик итогов', `draw:${g.id}`)], [btn('✏️ Свой текст и фото итогов', 'a:rtext')], [btn('📢 Опубликовать итоги', `pub:${g.id}`)]);
    if (g.status === 'drawn') rows.push([btn('➕ Новый конкурс', 'a:new')]);
    if (n) rows.push([btn('📊 Участники (CSV)', 'a:export')]);
    rows.push([btn('🔄 Обновить', 'a:panel'), btn('❓ Команды', 'a:help')]);
    return { text: lines.join('\n'), reply_markup: kb(rows) };
  }

  /** Меняет настройку. raw = null значит «сбросить» (начать сразу, без окончания, стандартный текст). Возвращает текст ошибки или null. */
  async function applySetting(g, key, raw) {
    if (key === 'start') {
      if (!PRE.includes(g.status)) return 'Конкурс уже начался, начало не поменять.';
      if (raw === null && g.status === 'scheduled') return 'Чтобы начать сейчас, нажми «Начать сейчас».';
      const t = raw === null ? null : parseUserDate(raw);
      if (raw !== null && (!t || t <= now())) return 'Не понял дату или она в прошлом. Пример: 01.12 12:00';
      if (t && g.ends_at && t >= g.ends_at) return 'Начало должно быть раньше окончания.';
      await db.prepare('UPDATE giveaways SET starts_at = ? WHERE id = ?').bind(t, g.id).run();
      return null;
    }
    if (key === 'end') {
      if (!OPEN.includes(g.status)) return 'Приём заявок уже завершён.';
      const t = raw === null ? null : parseUserDate(raw);
      if (raw !== null && (!t || t <= Math.max(now(), g.starts_at || 0))) return 'Не понял дату, или она в прошлом, или раньше начала. Пример: 31.12 20:00';
      const status = g.status === 'closed' && t ? 'active' : g.status;
      await db.prepare('UPDATE giveaways SET ends_at = ?, status = ? WHERE id = ?').bind(t, status, g.id).run();
      if (status !== g.status) await refreshPost({ ...g, status }).catch(() => {});
      return null;
    }
    if (key === 'winners') {
      if (!OPEN.includes(g.status)) return 'Победители уже выбраны.';
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 100) return 'Нужно целое число от 1 до 100.';
      await db.prepare('UPDATE giveaways SET winners_count = ? WHERE id = ?').bind(n, g.id).run();
      return null;
    }
    if (key === 'channel') {
      if (!PRE.includes(g.status)) return 'Пост уже опубликован, канал не поменять.';
      if (raw === null) {
        await db.prepare('UPDATE giveaways SET channel_id = NULL, channel_title = NULL, channel_url = NULL WHERE id = ?').bind(g.id).run();
        return null;
      }
      const ch = typeof raw === 'object' ? raw : await registerChannel(/^-?\d+$/.test(raw) ? raw : '@' + String(raw).replace(/^(https?:\/\/)?t\.me\//, '').replace(/^@/, ''));
      if (ch.error) return ch.error;
      await db.prepare('UPDATE giveaways SET channel_id = ?, channel_title = ?, channel_url = ? WHERE id = ?').bind(ch.chat_id, ch.title, ch.url, g.id).run();
      return null;
    }
    if (key === 'rtext') {
      if (g.status !== 'preview') return 'Итоги уже опубликованы или ещё не выбраны.';
      const v = raw && typeof raw === 'object' ? raw : { html: raw || null, media: null };
      if (v.media) {
        const { text } = await resultText({ ...g, result_text: v.html || null });
        const len = plainLength(text);
        if (len > CAPTION_MAX) return `К фото Telegram разрешает подпись до ${CAPTION_MAX} символов, а пост с итогами получится ${len}. Сократи свой текст на ${len - CAPTION_MAX}.`;
      }
      await db.prepare('UPDATE giveaways SET result_text = ?, result_media_type = ?, result_media_id = ? WHERE id = ?')
        .bind(v.html || null, v.media?.type || null, v.media?.id || null, g.id).run();
      return null;
    }
    if (key === 'text') {
      if (!PRE.includes(g.status)) return 'Пост уже опубликован, текст не поменять.';
      const v = raw && typeof raw === 'object' ? raw : { html: raw || null, media: null };
      if (v.media && v.plainLength > CAPTION_MAX) {
        return `К фото или видео Telegram разрешает подпись до ${CAPTION_MAX} символов, а у тебя ${v.plainLength}. Сократи текст.`;
      }
      await db.prepare('UPDATE giveaways SET post_text = ?, post_media_type = ?, post_media_id = ? WHERE id = ?')
        .bind(v.html || null, v.media?.type || null, v.media?.id || null, g.id).run();
      return null;
    }
    return 'Неизвестная настройка.';
  }

  /** Длина текста, как её считает Telegram (без HTML-тегов). */
  const plainLength = (html) => String(html).replace(/<[^>]*>/g, '').replace(/&(lt|gt|amp|quot);/g, '_').length;

  const QUESTIONS = {
    rtext: () => ['✏️ <b>Пришли свой текст для поста с итогами.</b>\n\nОн встанет вместо заголовка «Итоги новогоднего конкурса!», а число участников и список победителей бот добавит ниже сам. ' +
      'Можно прислать фото, видео или гиф с подписью. С медиа весь пост не длиннее 1024 символов (ограничение Telegram).', []],
    start: () => [`🕐 <b>Когда начать конкурс?</b>\n\nПришли дату и время (${tzLabel()}), например <code>01.12 12:00</code> или <code>01.12.2026 12:00</code>. В этот момент пост сам выйдет в канал.`,
      [[btn('⚡ Сразу при запуске', 'a:set:start:-')]]],
    end: () => [`🏁 <b>Когда закончить приём заявок?</b>\n\nПришли дату и время (${tzLabel()}), например <code>31.12 20:00</code>. В этот момент приём закроется и я пришлю кнопку выбора победителей.`,
      [[btn('Без даты, закрою вручную', 'a:set:end:-')]]],
    winners: () => ['🏆 <b>Сколько победителей?</b>\n\nНажми кнопку или пришли число от 1 до 100.',
      [[1, 2, 3, 5, 10].map((n) => btn(String(n), `a:set:winners:${n}`))]],
    text: () => ['📝 <b>Пришли пост конкурса.</b>\n\nТекстом или фото/видео/гиф с подписью (подпись до 1024 символов, это ограничение Telegram). Можно с форматированием: жирный, курсив, ссылки. Кнопку «Участвовать» бот добавит сам. Условия участия лучше перечислить в тексте.',
      [[btn('Стандартный текст без фото', 'a:set:text:-')]]],
  };

  /** Нажатие кнопки панели. Возвращает текст всплывашки или null. */
  async function adminAction(cb, action, key, value) {
    const chat = cb.message?.chat?.id;
    const mid = cb.message?.message_id;
    const uid = cb.from.id;
    const showPanel = async () => {
      const p = await panel(await q.current());
      await edit(chat, mid, p.text, p.reply_markup);
    };
    if (action === 'panel') { await clearState(uid); await showPanel(); return null; }
    if (action === 'help') { await edit(chat, mid, HELP, kb([[btn('⬅️ Назад', 'a:panel')]])); return null; }

    let g = await q.current();
    if (action === 'new') {
      if (g) { await showPanel(); return 'Уже есть незавершённый конкурс.'; }
      await db.prepare("INSERT INTO giveaways (status, winners_count, created_at) VALUES ('draft', ?, ?)").bind(c.winnersCount, now()).run();
      await showPanel();
      return 'Черновик создан. Настрой и нажми «Запустить».';
    }
    if (!g) { await showPanel(); return 'Конкурса нет.'; }

    if (action === 'channel') {
      if (!PRE.includes(g.status)) return 'Пост уже опубликован.';
      const list = await listChannels();
      const rows = list.map((ch) => [btn(`${ch.chat_id === g.channel_id ? '✅ ' : ''}${ch.title || ch.username || ch.chat_id}`.slice(0, 60), `a:pick:${ch.chat_id}`)]);
      rows.push([btn(`${g.channel_id ? '' : '✅ '}По умолчанию: ${c.channelId}`.slice(0, 60), 'a:set:channel:-')]);
      await setState(uid, 'channel', g.id);
      await edit(chat, mid, `📢 <b>В какой канал публиковать конкурс?</b>\n\nВыбери из списка. Сейчас: <b>${esc(chTitle(g))}</b>.\n\n` +
        'Нет нужного канала? Добавь бота туда админом с правом публикации, и канал появится здесь сам. ' +
        'Если бот уже админ, а канала нет в списке, перешли сюда любой пост из канала или пришли его @имя.',
        kb([...rows, [btn('✖️ Отмена', 'a:panel')]]));
      return null;
    }
    if (action === 'pick') {
      const ch = await db.prepare('SELECT * FROM channels WHERE chat_id = ? AND is_admin = 1').bind(key).first();
      if (!ch) return 'Канал не найден, обнови список.';
      const err = await applySetting(g, 'channel', ch);
      if (err) return err;
      await clearState(uid);
      await showPanel();
      return `Канал: ${ch.title}`;
    }
    if (QUESTIONS[action]) {
      if (action === 'start' && !PRE.includes(g.status)) return 'Конкурс уже начался.';
      if (action === 'rtext' && g.status !== 'preview') return 'Итоги уже опубликованы или ещё не выбраны.';
      const [text, rows] = QUESTIONS[action]();
      const extra = action === 'start' && g.status !== 'draft' ? [] : rows;
      await setState(uid, action, g.id);
      await edit(chat, mid, text, kb([...extra, [btn('✖️ Отмена', 'a:panel')]]));
      return null;
    }
    if (action === 'set') {
      const err = await applySetting(g, key, value === '-' ? null : value);
      if (err) return err;
      await clearState(uid);
      if (key === 'rtext') { await sendDraft(g); return 'Вернул стандартный текст'; }
      await showPanel();
      return 'Сохранено';
    }
    if (action === 'preview') {
      await sendPost(g, chat);
      await send(chat, '☝️ Так пост будет выглядеть в канале.');
      const p = await panel(g);
      await send(chat, p.text, { reply_markup: p.reply_markup });
      return null;
    }
    if (action === 'launch' || action === 'now') {
      if (!PRE.includes(g.status)) { await showPanel(); return 'Конкурс уже запущен.'; }
      if (g.ends_at && g.ends_at <= now()) return 'Окончание уже прошло, поменяй его.';
      if (action === 'launch' && g.starts_at && g.starts_at > now()) {
        await db.prepare("UPDATE giveaways SET status = 'scheduled' WHERE id = ? AND status = 'draft'").bind(g.id).run();
        await showPanel();
        return `Запланировано: пост выйдет ${fmt(g.starts_at)}`;
      }
      const r = await launchNow(g);
      await showPanel();
      return r.error || 'Пост опубликован в канале, приём заявок открыт';
    }
    if (action === 'delask') {
      await edit(chat, mid, `Удалить конкурс #${g.id}? Пост в канал ещё не выходил, участников нет.`,
        kb([[btn('🗑 Да, удалить', 'a:del'), btn('✖️ Нет', 'a:panel')]]));
      return null;
    }
    if (action === 'del') {
      await db.prepare("DELETE FROM giveaways WHERE id = ? AND status IN ('draft','scheduled')").bind(g.id).run();
      await showPanel();
      return 'Удалено';
    }
    if (action === 'drawask') {
      await edit(chat, mid, `Приём заявок ещё идёт (участников: ${await q.count(g.id)}). Выбрать победителей сейчас? Приём закроется, а в канал ничего не уйдёт, пока не нажмёшь «Опубликовать».`,
        kb([[btn('🎲 Да, выбрать', `draw:${g.id}`), btn('✖️ Нет', 'a:panel')]]));
      return null;
    }
    if (action === 'close' || action === 'open' || action === 'export') {
      await adminCommand({ chat: { id: chat }, from: cb.from }, '/' + action, '', '');
      if (action !== 'export') await showPanel();
      return null;
    }
    return null;
  }

  /** Текстовый ответ админа на вопрос панели. */
  async function adminAnswer(msg, st) {
    const chat = msg.chat.id;
    const g = await q.current();
    if (!g || g.id !== st.giveaway_id) {
      await clearState(msg.from.id);
      const p = await panel(g);
      return send(chat, p.text, { reply_markup: p.reply_markup });
    }
    const fwd = forwardedChannel(msg);
    if (st.awaiting === 'channel' && fwd) {
      const ch = await registerChannel(fwd.id);
      const err = ch.error || await applySetting(g, 'channel', ch);
      if (err) return send(chat, `${esc(err)}\nПопробуй ещё раз.`, { reply_markup: kb([[btn('✖️ Отмена', 'a:panel')]]) });
      await clearState(msg.from.id);
      const p = await panel(await q.giveaway(g.id));
      return send(chat, `✅ Сохранил.\n\n${p.text}`, { reply_markup: p.reply_markup });
    }
    const plain = msg.text || msg.caption || '';
    const media = mediaOf(msg);
    const isPost = st.awaiting === 'text' || st.awaiting === 'rtext';
    const raw = isPost
      ? { html: entitiesToHtml(plain, msg.entities || msg.caption_entities || []).trim(), media, plainLength: plain.length }
      : String(msg.text || '').trim();
    if (isPost ? !raw.html && !media : !raw) return send(chat, 'Пришли ответ текстом.', { reply_markup: kb([[btn('✖️ Отмена', 'a:panel')]]) });
    const err = await applySetting(g, st.awaiting, raw);
    if (err) return send(chat, `${esc(err)}\nПопробуй ещё раз.`, { reply_markup: kb([[btn('✖️ Отмена', 'a:panel')]]) });
    await clearState(msg.from.id);
    if (st.awaiting === 'rtext') return sendDraft(g);
    const p = await panel(await q.giveaway(g.id));
    return send(chat, `✅ Сохранил.\n\n${p.text}`, { reply_markup: p.reply_markup });
  }

  // ---------- сообщения от победителей ----------
  async function winnerMessage(msg) {
    const w = await q.activeWin(msg.from.id);
    if (!w) return false;
    const p = await q.winner(w.giveaway_id, w.user_id);
    for (const a of c.admins) {
      await tg.call('copyMessage', { chat_id: a, from_chat_id: msg.chat.id, message_id: msg.message_id }).catch(() => {});
      const markup = w.status === 'pending'
        ? { inline_keyboard: [[{ text: '✅ Подтвердить', callback_data: `ok:${w.giveaway_id}:${w.user_id}` }, { text: '🔁 Перерозыгрыш', callback_data: `rr:${w.giveaway_id}:${w.user_id}` }]] }
        : undefined;
      await send(a, `☝️ От победителя ${mention(p)} (место ${w.place}, №${p.number})`, markup ? { reply_markup: markup } : {}).catch(() => {});
    }
    await send(msg.chat.id, w.status === 'pending'
      ? 'Получили! Проверим и скоро ответим 🙌'
      : 'Передал организаторам 👍');
    return true;
  }

  // ---------- вход ----------
  async function onMessage(msg) {
    if (msg.chat.type !== 'private') return;
    const text = msg.text || '';
    const [first, ...lines] = text.split('\n');
    const [cmdRaw, ...args] = first.trim().split(/\s+/);
    const cmd = cmdRaw.startsWith('/') ? cmdRaw.split('@')[0].toLowerCase() : '';
    const arg = args.join(' ');
    const rest = lines.join('\n').trim();

    if (cmd === '/myid') return send(msg.chat.id, `Твой id: <code>${msg.from.id}</code>`);
    if (cmd === '/start' && /^g\d+$/.test(arg)) return openGiveaway(msg.chat.id, msg.from, Number(arg.slice(1)));
    if (isAdmin(msg.from.id) && cmd) {
      if (!['/start', '/menu', '/panel'].includes(cmd)) await clearState(msg.from.id);
      return adminCommand(msg, cmd, arg, rest);
    }
    if (isAdmin(msg.from.id)) {
      const st = await getState(msg.from.id);
      if (st) return adminAnswer(msg, st);
      const fwd = forwardedChannel(msg);
      if (fwd) {
        const ch = await registerChannel(fwd.id);
        return send(msg.chat.id, ch.error ? esc(ch.error) : `📢 Канал «${esc(ch.title)}» добавлен, его можно выбрать в карточке конкурса.`);
      }
    }
    if (cmd === '/start') return openGiveaway(msg.chat.id, msg.from, null);
    if (await winnerMessage(msg)) return;
    return openGiveaway(msg.chat.id, msg.from, null);
  }

  async function onCallback(cb) {
    const [kind, a, b] = String(cb.data || '').split(':');
    const answer = (text, show_alert = false) => tg.call('answerCallbackQuery', { callback_query_id: cb.id, text, show_alert }).catch(() => {});
    const chat = cb.message?.chat?.id;
    const mid = cb.message?.message_id;

    if (kind === 'chk') {
      await openGiveaway(chat, cb.from, Number(a), mid);
      const member = await isChannelMember(tg, chId(await q.giveaway(Number(a))), cb.from.id);
      return answer(member ? '' : 'Пока не вижу подписки на канал 🤔', !member);
    }
    if (kind === 'join') {
      const r = await join(chat, cb.from, Number(a), mid);
      return answer(r.alert || 'Готово!', !!r.alert);
    }
    if (kind === 'a' && isAdmin(cb.from.id)) {
      const alert = await adminAction(cb, a, b, String(cb.data).split(':').slice(3).join(':'));
      return answer(alert || '', false);
    }
    if (kind === 'draw' && isAdmin(cb.from.id)) {
      const r = await draw(Number(a));
      return answer(r.error || 'Черновик итогов готов', !!r.error);
    }
    if (kind === 'pub' && isAdmin(cb.from.id)) {
      const r = await publish(Number(a));
      if (!r.error || /уже опубликованы/.test(r.error)) {
        await tg.call('editMessageReplyMarkup', { chat_id: chat, message_id: mid, reply_markup: { inline_keyboard: [[{ text: '✅ Опубликовано', url: chUrl(await q.giveaway(Number(a))) }]] } }).catch(() => {});
      }
      return answer(r.error || 'Опубликовано в канал', !!r.error);
    }
    if ((kind === 'ok' || kind === 'rr') && isAdmin(cb.from.id)) {
      const gid = Number(a), uid = Number(b);
      const w = await q.winner(gid, uid);
      if (!w || w.status !== 'pending') return answer('Уже обработано.');
      if (kind === 'ok') {
        await db.prepare("UPDATE winners SET status = 'confirmed' WHERE giveaway_id = ? AND user_id = ?").bind(gid, uid).run();
        await send(uid, '✅ Подписка подтверждена, футболка твоя! Напиши сюда размер и куда отправить (город, ФИО, контакт для доставки), организаторы свяжутся с тобой.').catch(() => {});
        await notifyAdmins(`✅ Место ${w.place}: ${mention(w)} подтверждён.`);
        return answer('Подтверждено');
      }
      const r = await reroll(gid, w.place);
      return answer(r.error || 'Перерозыгрыш сделан', !!r.error);
    }
    return answer('');
  }

  async function handleUpdate(u) {
    await ensureSchema(db);
    if (u.my_chat_member) return onMyChatMember(u.my_chat_member);
    if (u.message) return onMessage(u.message);
    if (u.callback_query) return onCallback(u.callback_query);
  }

  /** Раз в минуту из cron: старт по расписанию, закрытие приёма, счётчик под постом. Итоги сам не подводит. */
  async function tick() {
    await ensureSchema(db);
    const g = await q.current();
    if (!g) return;
    if (g.status === 'scheduled') {
      if (g.starts_at > now()) return;
      const r = await launchNow(g, true);
      const late = now() - g.starts_at;
      if (r.error && r.error !== 'Конкурс уже запущен.' && (late < 60 || late % 3600 < 60)) {
        await notifyAdmins(`⚠️ Конкурс #${g.id}: ${esc(r.error)} Попробую снова.`);
      }
      return;
    }
    if (g.status === 'active' && g.ends_at && g.ends_at <= now()) {
      const r = await db.prepare("UPDATE giveaways SET status = 'closed' WHERE id = ? AND status = 'active'").bind(g.id).run();
      if (!r.meta?.changes) return;
      await refreshPost({ ...g, status: 'closed' }).catch(() => {});
      const n = await q.count(g.id);
      return notifyAdmins(`⏰ Приём заявок в конкурсе #${g.id} закончился, участников: <b>${n}</b>.\nКогда будешь готов, нажми кнопку: бот выберет победителей и пришлёт черновик поста.`, { reply_markup: drawButton(g.id) });
    }
    if (g.status === 'active' || g.status === 'closed') await refreshPost(g);
  }

  return { handleUpdate, tick, draw, publish, reroll };
}
