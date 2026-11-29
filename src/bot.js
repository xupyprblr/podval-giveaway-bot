// Логика бота: участие, проверка подписки, подведение итогов, перерозыгрыш.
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
  const when = (g) => (g.draw_at ? `${formatDate(g.draw_at, c.tzOffsetMin)} ${tzLabel()}` : 'скоро');

  // ---------- база ----------
  const q = {
    giveaway: (id) => db.prepare('SELECT * FROM giveaways WHERE id = ?').bind(id).first(),
    current: () => db.prepare("SELECT * FROM giveaways WHERE status IN ('active','closed') ORDER BY id DESC LIMIT 1").first(),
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
       WHERE w.user_id = ? AND w.status IN ('pending','confirmed') ORDER BY w.giveaway_id DESC LIMIT 1`).bind(uid).first(),
  };

  // ---------- кнопка под постом ----------
  function postMarkup(g, n) {
    if (g.status === 'drawn') return { inline_keyboard: [[{ text: '🏁 Итоги подведены', url: c.channelUrl }]] };
    if (g.status === 'closed') return { inline_keyboard: [[{ text: `🔒 Приём закрыт · ${n}`, url: c.channelUrl }]] };
    return { inline_keyboard: [[{ text: `🎁 Участвовать · ${n}`, url: `https://t.me/${c.botUsername}?start=g${g.id}` }]] };
  }

  async function refreshPost(g) {
    if (!g.post_message_id) return;
    const n = await q.count(g.id);
    // что сейчас нарисовано на кнопке: число участников, «закрыт · N» или «итоги»
    const key = g.status === 'active' ? n : g.status === 'closed' ? -100000 - n : -999999;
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
        text: `🎄 <b>Новогодний конкурс Подвального акробата</b>\n\nРазыгрываем ${c.winnersCount} × ${esc(c.prize)}. Итоги: <b>${when(g)}</b>.\n\n<b>Шаг 1 из 2.</b> Подпишись на Telegram-канал и нажми «Проверить».`,
        reply_markup: { inline_keyboard: [[{ text: '📢 Открыть канал', url: c.channelUrl }], [{ text: '✅ Проверить', callback_data: `chk:${g.id}` }]] },
      };
    }
    return {
      text: `✅ Подписка на Telegram-канал есть.\n\n<b>Шаг 2 из 2.</b> Подпишись на YouTube-канал и нажми «Я подписан».\n\nПобедителя попросим показать подписку на YouTube, так что подпишись по-честному 🙂`,
      reply_markup: { inline_keyboard: [[{ text: '▶️ Открыть YouTube', url: c.youtubeUrl }], [{ text: '✅ Я подписан на YouTube', callback_data: `join:${g.id}` }]] },
    };
  }

  function doneText(g, p) {
    return `🎉 <b>Ты в игре!</b> Твой номер участника: <b>№${p.number}</b>.\n\nИтоги: <b>${when(g)}</b> в канале. Не отписывайся от Telegram и YouTube: перед розыгрышем бот проверит подписку, а победитель покажет подписку на YouTube.`;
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

  async function draw(gid) {
    const g = gid ? await q.giveaway(gid) : await q.current();
    if (!g) return { error: 'Нет активного конкурса.' };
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
    await db.prepare("UPDATE giveaways SET status = 'drawn', drawn_at = ? WHERE id = ?").bind(t, g.id).run();

    const total = await q.count(g.id);
    const left = (await db.prepare('SELECT COUNT(*) AS n FROM participants WHERE giveaway_id = ? AND left_channel = 1').bind(g.id).first()).n;
    const list = picked.length
      ? picked.map((p, i) => `${i + 1}. ${mention(p)} (№${p.number})`).join('\n')
      : 'Участников не нашлось 😢';
    const text = `🎄 <b>Итоги новогоднего конкурса!</b>\n\nУчастников: <b>${total}</b>\n\n<b>Победители:</b>\n${list}\n\n` +
      `Победители, бот уже написал вам в личку. Подтвердите подписку на YouTube в течение ${c.confirmHours} ч, иначе приз уйдёт другому участнику.`;
    const post = await send(c.channelId, text, g.post_message_id ? { reply_parameters: { message_id: g.post_message_id, allow_sending_without_reply: true } } : {});
    await refreshPost({ ...g, status: 'drawn' }).catch(() => {});
    for (let i = 0; i < picked.length; i++) await congratulate(g, picked[i], i + 1);
    await notifyAdmins(`✅ Итоги подведены (${total} участников, отписались к итогам: ${left}).\n\n${list}`);
    return { picked, post };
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
  const HELP = `<b>Команды админа</b>
/new ДД.ММ.ГГГГ ЧЧ:ММ — опубликовать конкурс в канал (дата итогов, ${tzLabel()}). Со второй строки можно дать свой текст поста.
/date ДД.ММ.ГГГГ ЧЧ:ММ — сменить дату итогов
/stats — участники и победители
/close — закрыть приём заявок
/open — снова открыть приём
/draw — подвести итоги сейчас
/reroll N — перерозыгрыш места N
/export — список участников в CSV
/myid — твой Telegram id`;

  function defaultPost(g) {
    return `🎄 <b>Новогодний конкурс!</b>\n\nРазыгрываем <b>${g.winners_count} × ${esc(c.prize)}</b> Подвального акробата.\n\n<b>Условия:</b>\n1. Подписка на этот канал\n2. Подписка на <a href="${esc(c.youtubeUrl)}">YouTube-канал</a>\n3. Нажать «Участвовать» под постом\n\nИтоги <b>${when(g)}</b>, победителей выберет бот случайным образом. Удачи! 🍀`;
  }

  async function adminCommand(msg, cmd, arg, rest) {
    const chat = msg.chat.id;
    switch (cmd) {
      case '/help': case '/start': return send(chat, HELP);
      case '/new': {
        if (await q.current()) return send(chat, 'Уже есть незавершённый конкурс. Сначала /draw.');
        let drawAt = null;
        if (arg) {
          drawAt = parseDate(arg, c.tzOffsetMin);
          if (!drawAt) return send(chat, 'Не понял дату. Пример: /new 31.12.2026 20:00');
          if (drawAt <= now()) return send(chat, 'Эта дата уже прошла.');
        }
        const r = await db.prepare('INSERT INTO giveaways (status, winners_count, draw_at, created_at) VALUES (?, ?, ?, ?) RETURNING *')
          .bind('active', c.winnersCount, drawAt, now()).first();
        const text = rest ? rest : defaultPost(r);
        let post;
        try {
          post = await send(c.channelId, text, { reply_markup: postMarkup(r, 0) });
        } catch (e) {
          await db.prepare('DELETE FROM giveaways WHERE id = ?').bind(r.id).run();
          return send(chat, `Не получилось опубликовать в канал: ${esc(e.message)}\nПроверь, что бот админ канала с правом публикации.`);
        }
        await db.prepare('UPDATE giveaways SET post_message_id = ?, counter_shown = 0 WHERE id = ?').bind(post.message_id, r.id).run();
        return send(chat, `✅ Конкурс #${r.id} опубликован. Итоги: ${when(r)}${drawAt ? ' (автоматически)' : ', подведёшь командой /draw'}.`);
      }
      case '/date': {
        const g = await q.current();
        if (!g) return send(chat, 'Нет активного конкурса.');
        const t = parseDate(arg, c.tzOffsetMin);
        if (!t || t <= now()) return send(chat, 'Нужна будущая дата. Пример: /date 31.12.2026 20:00');
        await db.prepare('UPDATE giveaways SET draw_at = ? WHERE id = ?').bind(t, g.id).run();
        return send(chat, `Итоги перенесены на ${formatDate(t, c.tzOffsetMin)} ${tzLabel()}.`);
      }
      case '/stats': {
        const g = await q.latest();
        if (!g) return send(chat, 'Конкурсов ещё не было.');
        const n = await q.count(g.id);
        const ws = await q.winners(g.id);
        const st = { pending: '⏳ ждём подтверждение', confirmed: '✅ подтвердил', rejected: '❌ заменён' };
        const wl = ws.length ? '\n\n<b>Победители:</b>\n' + ws.map((w) => `${w.place}. ${mention(w)} (№${w.number}) ${st[w.status]}`).join('\n') : '';
        return send(chat, `Конкурс #${g.id}: <b>${g.status}</b>\nУчастников: <b>${n}</b>\nИтоги: ${when(g)}${wl}`);
      }
      case '/close': case '/open': {
        const g = await q.current();
        if (!g) return send(chat, 'Нет активного конкурса.');
        const status = cmd === '/close' ? 'closed' : 'active';
        await db.prepare('UPDATE giveaways SET status = ? WHERE id = ?').bind(status, g.id).run();
        await refreshPost({ ...g, status }).catch(() => {});
        return send(chat, cmd === '/close' ? 'Приём заявок закрыт.' : 'Приём заявок снова открыт.');
      }
      case '/draw': {
        const r = await draw();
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

  /** Раз в минуту из cron: автоитоги и счётчик под постом. */
  async function tick() {
    const g = await q.current();
    if (!g) return;
    if (g.draw_at && g.draw_at <= now()) return draw(g.id);
    await refreshPost(g);
  }

  return { handleUpdate, tick, draw, reroll };
}
