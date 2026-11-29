// Логика бота: расписание конкурса, участие, проверка подписки, итоги по кнопке админа, перерозыгрыш.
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

export function mention(p) {
  if (p.username) return '@' + esc(p.username);
  return `<a href="tg://user?id=${Number(p.user_id)}">${esc(p.first_name || 'участник')}</a>`;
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
    if (g.status === 'drawn') return { inline_keyboard: [[{ text: '🏁 Итоги подведены', url: c.channelUrl }]] };
    if (g.status !== 'active') return { inline_keyboard: [[{ text: `🔒 Приём закрыт · ${n}`, url: c.channelUrl }]] };
    return { inline_keyboard: [[{ text: `🎁 Участвовать · ${n}`, url: `https://t.me/${c.botUsername}?start=g${g.id}` }]] };
  }

  async function refreshPost(g) {
    if (!g.post_message_id) return;
    const n = await q.count(g.id);
    // что сейчас нарисовано на кнопке: число участников, «закрыт · N» или «итоги»
    const key = g.status === 'active' ? n : g.status === 'drawn' ? -999999 : -100000 - n;
    if (key === g.counter_shown) return;
    try {
      await tg.call('editMessageReplyMarkup', { chat_id: c.channelId, message_id: g.post_message_id, reply_markup: postMarkup(g, n) });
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
        reply_markup: { inline_keyboard: [[{ text: '📢 Открыть канал', url: c.channelUrl }], [{ text: '✅ Проверить', callback_data: `chk:${g.id}` }]] },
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

    if (!g) return reply('Сейчас нет активного конкурса. Следи за каналом 🙂');
    const p = await q.participant(g.id, user.id);
    if (p) return reply(doneText(g, p));
    if (g.status === 'scheduled') return reply(`Конкурс начнётся ${fmt(g.starts_at)}. Следи за каналом 🙂`);
    if (g.status !== 'active') return reply('Приём заявок в этом конкурсе уже закрыт.');

    const member = await isChannelMember(tg, c.channelId, user.id);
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
      if (!(await isChannelMember(tg, c.channelId, user.id))) {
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
      if (await isChannelMember(tg, c.channelId, p.user_id)) picked.push(p);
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
    const text = `🎄 <b>Итоги новогоднего конкурса!</b>\n\nУчастников: <b>${total}</b>\n\n<b>Победители:</b>\n${list}\n\n` +
      `Победители, бот уже написал вам в личку. Подтвердите подписку на YouTube в течение ${c.confirmHours} ч, иначе приз уйдёт другому участнику.`;
    return { text, ws, total, list };
  }

  const drawButton = (gid) => ({ inline_keyboard: [[{ text: '🎲 Выбрать победителей', callback_data: `draw:${gid}` }]] });
  const publishButton = (gid) => ({ inline_keyboard: [[{ text: '📢 Опубликовать в канал', callback_data: `pub:${gid}` }]] });

  /** Показывает админам черновик поста с итогами и кнопку публикации. */
  async function sendDraft(g) {
    const { text, total } = await resultText(g);
    const left = (await db.prepare('SELECT COUNT(*) AS n FROM participants WHERE giveaway_id = ? AND left_channel = 1').bind(g.id).first()).n;
    await notifyAdmins(`📝 <b>Победители выбраны.</b> Участников: ${total}, отписались к итогам: ${left}.\nНиже черновик поста. В канал он уйдёт только после кнопки «Опубликовать», победителям бот напишет тогда же.`);
    await notifyAdmins(text, { reply_markup: publishButton(g.id) });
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

    const { text, ws } = await resultText(g);
    let post;
    try {
      post = await send(c.channelId, text, g.post_message_id ? { reply_parameters: { message_id: g.post_message_id, allow_sending_without_reply: true } } : {});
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
    await send(c.channelId, `🔁 <b>Перерозыгрыш, место ${place}.</b> Новый победитель: ${mention(p)} (№${p.number}). Бот написал тебе в личку!`);
    await congratulate(g, p, place);
    await notifyAdmins(`🔁 Место ${place}: ${mention(old)} → ${mention(p)} (№${p.number}).`);
    return { picked: p };
  }

  // ---------- админка ----------
  const HELP = `<b>Команды админа</b> (время ${tzLabel()})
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

  /** Публикует пост конкурса в канал и открывает приём. */
  async function startGiveaway(g) {
    const post = await send(c.channelId, g.post_text || defaultPost(g), { reply_markup: postMarkup({ ...g, status: 'active' }, 0) });
    await db.prepare("UPDATE giveaways SET status = 'active', post_message_id = ?, counter_shown = 0 WHERE id = ?").bind(post.message_id, g.id).run();
    return post;
  }

  const schedule = (g) => `начало ${g.starts_at ? fmt(g.starts_at) : '—'}, приём заявок ${until(g)}, победителей: ${g.winners_count}`;

  async function adminCommand(msg, cmd, arg, rest) {
    const chat = msg.chat.id;
    switch (cmd) {
      case '/help': case '/start': return send(chat, HELP);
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
          try { await startGiveaway(g); } catch (e) { return send(chat, `Не получилось опубликовать в канал: ${esc(e.message)}`); }
          return send(chat, `✅ Конкурс #${g.id} начался, пост в канале.`);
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
    if (isAdmin(msg.from.id) && cmd) return adminCommand(msg, cmd, arg, rest);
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
      const member = await isChannelMember(tg, c.channelId, cb.from.id);
      return answer(member ? '' : 'Пока не вижу подписки на канал 🤔', !member);
    }
    if (kind === 'join') {
      const r = await join(chat, cb.from, Number(a), mid);
      return answer(r.alert || 'Готово!', !!r.alert);
    }
    if (kind === 'draw' && isAdmin(cb.from.id)) {
      const r = await draw(Number(a));
      return answer(r.error || 'Черновик итогов готов', !!r.error);
    }
    if (kind === 'pub' && isAdmin(cb.from.id)) {
      const r = await publish(Number(a));
      if (!r.error || /уже опубликованы/.test(r.error)) {
        await tg.call('editMessageReplyMarkup', { chat_id: chat, message_id: mid, reply_markup: { inline_keyboard: [[{ text: '✅ Опубликовано', url: c.channelUrl }]] } }).catch(() => {});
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
    if (u.message) return onMessage(u.message);
    if (u.callback_query) return onCallback(u.callback_query);
  }

  /** Раз в минуту из cron: старт по расписанию, закрытие приёма, счётчик под постом. Итоги сам не подводит. */
  async function tick() {
    const g = await q.current();
    if (!g) return;
    if (g.status === 'scheduled') {
      if (g.starts_at > now()) return;
      try {
        await startGiveaway(g);
      } catch (e) {
        const late = now() - g.starts_at;
        if (late < 60 || late % 3600 < 60) await notifyAdmins(`⚠️ Не получилось опубликовать конкурс #${g.id}: ${esc(e.message)}. Проверь права бота в канале, попробую снова.`);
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
