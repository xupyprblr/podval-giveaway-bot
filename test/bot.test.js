import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createBot, parseDate, formatDate, entitiesToHtml } from '../src/bot.js';
import { randomInt, shuffle } from '../src/random.js';
import { TgError } from '../src/tg.js';

// D1-совместимая обёртка над node:sqlite
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  return {
    raw: db,
    prepare(sql) {
      let args = [];
      const st = () => db.prepare(sql);
      return {
        bind(...a) { args = a; return this; },
        async first() { return st().get(...args) ?? null; },
        async all() { return { results: st().all(...args) }; },
        async run() { const r = st().run(...args); return { meta: { changes: Number(r.changes) } }; },
      };
    },
  };
}

// Фейковый Telegram: подписчики канала, журнал вызовов
function fakeTg(members) {
  const calls = [];
  let mid = 100;
  const tg = {
    calls,
    blocked: new Set(),
    chats: {},
    async call(method, p) {
      calls.push({ method, ...p });
      if (method === 'getMe') return { id: 999, username: 'podval_bot' };
      if (method === 'getChat') {
        const ch = tg.chats[p.chat_id] || Object.values(tg.chats).find((x) => '@' + x.username === p.chat_id);
        if (!ch) throw new TgError(method, { error_code: 400, description: 'Bad Request: chat not found' });
        return ch;
      }
      if (method === 'getChatMember' && p.user_id === 999) {
        const ch = tg.chats[p.chat_id];
        return { status: ch?.botAdmin ? 'administrator' : 'left', can_post_messages: true };
      }
      if (method === 'getChatMember') {
        if (!members.has(p.user_id)) throw new TgError(method, { error_code: 400, description: 'Bad Request: user not found' });
        return { status: 'member' };
      }
      if (method === 'sendMessage' && tg.blocked.has(p.chat_id)) {
        throw new TgError(method, { error_code: 403, description: 'Forbidden: bot was blocked by the user' });
      }
      if (['sendMessage', 'sendPhoto', 'sendVideo', 'sendAnimation'].includes(method)) return { message_id: ++mid };
      return true;
    },
    async sendDocument(chat_id, filename, content) { calls.push({ method: 'sendDocument', chat_id, filename, content }); },
  };
  return tg;
}

const ADMIN = 1;
const config = {
  channelId: '@podval', channelUrl: 'https://t.me/podval', youtubeUrl: 'https://youtube.com/@podval',
  botUsername: 'podval_bot', admins: [ADMIN], tzOffsetMin: 180, winnersCount: 3, confirmHours: 48, prize: 'футболку',
};

function setup(memberIds = []) {
  const db = fakeD1();
  const members = new Set(memberIds);
  const tg = fakeTg(members);
  let t = parseDate('01.12.2026 12:00', 180);
  const bot = createBot({ db, tg, config, now: () => t });
  return { db, tg, bot, members, setNow: (v) => { t = v; } };
}

const msg = (from, text) => ({ message: { message_id: 5, chat: { id: from, type: 'private' }, from: { id: from, first_name: 'U' + from, username: 'u' + from }, text } });
const cb = (from, data) => ({ callback_query: { id: 'cb', data, from: { id: from, first_name: 'U' + from }, message: { message_id: 9, chat: { id: from } } } });
const last = (tg, method, chat) => [...tg.calls].reverse().find((c) => c.method === method && (chat === undefined || c.chat_id === chat));

test('даты: разбор и вывод в МСК', () => {
  const t = parseDate('31.12.2026 20:00', 180);
  assert.equal(new Date(t * 1000).toISOString(), '2026-12-31T17:00:00.000Z');
  assert.equal(formatDate(t, 180), '31.12.2026 20:00');
  assert.equal(parseDate('32.12.2026 20:00', 180), null);
  assert.equal(parseDate('завтра', 180), null);
});

test('рандом: диапазон и равномерность', () => {
  const counts = [0, 0, 0];
  for (let i = 0; i < 30000; i++) counts[randomInt(3)]++;
  for (const n of counts) assert.ok(n > 9300 && n < 10700, `перекос: ${counts}`);
  const s = shuffle([1, 2, 3, 4, 5]);
  assert.deepEqual([...s].sort(), [1, 2, 3, 4, 5]);
});

test('публикация конкурса только админом', async () => {
  const { bot, tg, db } = setup();
  await bot.handleUpdate(msg(7, '/new 31.12.2026 20:00'));
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM giveaways').get().n, 0);
  await bot.handleUpdate(msg(ADMIN, '/new 31.12.2026 20:00'));
  const post = last(tg, 'sendMessage', '@podval');
  assert.match(post.text, /31\.12\.2026 20:00/);
  assert.equal(post.reply_markup.inline_keyboard[0][0].url, 'https://t.me/podval_bot?start=g1');
  // второй конкурс поверх незавершённого не создаётся
  await bot.handleUpdate(msg(ADMIN, '/new 31.12.2026 21:00'));
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM giveaways').get().n, 1);
});

test('участие: без подписки на ТГ не пускает, с подпиской выдаёт номер', async () => {
  const { bot, tg, db, members } = setup();
  await bot.handleUpdate(msg(ADMIN, '/new 31.12.2026 20:00'));

  await bot.handleUpdate(msg(10, '/start g1'));
  assert.match(last(tg, 'sendMessage', 10).text, /Шаг 1 из 2/);
  await bot.handleUpdate(cb(10, 'join:1'));
  assert.equal(last(tg, 'answerCallbackQuery').show_alert, true);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM participants').get().n, 0);

  members.add(10);
  await bot.handleUpdate(cb(10, 'chk:1'));
  assert.match(last(tg, 'editMessageText', 10).text, /Шаг 2 из 2/);
  await bot.handleUpdate(cb(10, 'join:1'));
  assert.match(last(tg, 'editMessageText', 10).text, /№1/);
  // повторное нажатие не создаёт дубль
  await bot.handleUpdate(cb(10, 'join:1'));
  members.add(11);
  await bot.handleUpdate(cb(11, 'join:1'));
  assert.deepEqual(db.raw.prepare('SELECT user_id, number FROM participants ORDER BY number').all().map((r) => [r.user_id, r.number]), [[10, 1], [11, 2]]);
});

test('счётчик под постом обновляется cron-ом только при изменении', async () => {
  const { bot, tg, members } = setup([10]);
  await bot.handleUpdate(msg(ADMIN, '/new 31.12.2026 20:00'));
  await bot.handleUpdate(cb(10, 'join:1'));
  await bot.tick();
  assert.equal(last(tg, 'editMessageReplyMarkup').reply_markup.inline_keyboard[0][0].text, '🎁 Участвовать · 1');
  const before = tg.calls.length;
  await bot.tick();
  assert.equal(tg.calls.filter((c, i) => i >= before && c.method === 'editMessageReplyMarkup').length, 0);
  members.add(11);
});

test('итоги: по окончании только кнопка, победители по нажатию, в канал после второго нажатия', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => 100 + i);
  const { bot, tg, db, members, setNow } = setup(ids);
  await bot.handleUpdate(msg(ADMIN, '/new 31.12.2026 20:00'));
  for (const id of ids) await bot.handleUpdate(cb(id, 'join:1'));
  // 7 человек отписались, остаются 3: они и должны победить
  for (const id of ids.slice(3)) members.delete(id);
  const status = () => db.raw.prepare('SELECT status FROM giveaways').get().status;
  const channelPosts = () => tg.calls.filter((c) => c.method === 'sendMessage' && c.chat_id === '@podval').length;

  await bot.tick(); // ещё рано
  assert.equal(status(), 'active');

  // окончание: приём закрыт, админу кнопка, победителей сам не выбирает
  setNow(parseDate('31.12.2026 20:00', 180));
  await bot.tick();
  assert.equal(status(), 'closed');
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM winners').get().n, 0);
  assert.equal(last(tg, 'sendMessage', ADMIN).reply_markup.inline_keyboard[0][0].callback_data, 'draw:1');
  await bot.tick(); // кнопка не дублируется
  assert.equal(tg.calls.filter((c) => c.method === 'sendMessage' && /закончился/.test(c.text)).length, 1);
  assert.equal(channelPosts(), 1);

  // нажатие 1: черновик админу, в канал и победителям ничего
  await bot.handleUpdate(cb(7, 'draw:1')); // не админ
  assert.equal(status(), 'closed');
  await bot.handleUpdate(cb(ADMIN, 'draw:1'));
  assert.equal(status(), 'preview');
  const ws = db.raw.prepare('SELECT user_id, place FROM winners ORDER BY place').all();
  assert.deepEqual(ws.map((w) => w.user_id).sort(), ids.slice(0, 3));
  assert.deepEqual(ws.map((w) => w.place), [1, 2, 3]);
  const draft = last(tg, 'sendMessage', ADMIN);
  assert.match(draft.text, /Итоги/);
  assert.equal(draft.reply_markup.inline_keyboard[0][0].callback_data, 'pub:1');
  assert.equal(channelPosts(), 1);
  for (const id of ids.slice(0, 3)) assert.equal(last(tg, 'sendMessage', id), undefined);

  // повторное нажатие не перевыбирает победителей
  await bot.handleUpdate(cb(ADMIN, 'draw:1'));
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM winners').get().n, 3);

  // нажатие 2: пост в канал ровно с текстом черновика, победителям в личку
  await bot.handleUpdate(cb(ADMIN, 'pub:1'));
  assert.equal(status(), 'drawn');
  assert.equal(last(tg, 'sendMessage', '@podval').text, draft.text);
  for (const id of ids.slice(0, 3)) assert.match(last(tg, 'sendMessage', id).text, /победил/);
  await bot.handleUpdate(cb(ADMIN, 'pub:1'));
  assert.equal(channelPosts(), 2);
  assert.ok((await bot.draw(1)).error);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM winners').get().n, 3);
});

test('расписание: пост выходит в момент начала, до этого участвовать нельзя', async () => {
  const { bot, tg, db, setNow } = setup([500]);
  await bot.handleUpdate(msg(ADMIN, '/new 02.12.2026 10:00 31.12.2026 20:00'));
  const g = () => db.raw.prepare('SELECT * FROM giveaways').get();
  assert.equal(g().status, 'scheduled');
  assert.equal(formatDate(g().starts_at, 180), '02.12.2026 10:00');
  assert.equal(formatDate(g().ends_at, 180), '31.12.2026 20:00');
  assert.equal(last(tg, 'sendMessage', '@podval'), undefined);

  await bot.handleUpdate(msg(500, '/start'));
  assert.match(last(tg, 'sendMessage', 500).text, /начнётся 02\.12\.2026 10:00/);

  await bot.handleUpdate(msg(ADMIN, '/begin 03.12.2026 10:00'));
  await bot.handleUpdate(msg(ADMIN, '/end 30.12.2026 20:00'));
  assert.equal(formatDate(g().starts_at, 180), '03.12.2026 10:00');
  assert.equal(formatDate(g().ends_at, 180), '30.12.2026 20:00');

  setNow(parseDate('02.12.2026 10:00', 180));
  await bot.tick();
  assert.equal(g().status, 'scheduled');
  setNow(parseDate('03.12.2026 10:00', 180));
  await bot.tick();
  assert.equal(g().status, 'active');
  const post = last(tg, 'sendMessage', '@podval');
  assert.match(post.text, /до 30\.12\.2026 20:00/);
  assert.equal(post.reply_markup.inline_keyboard[0][0].url, 'https://t.me/podval_bot?start=g1');
  await bot.handleUpdate(cb(500, 'join:1'));
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM participants').get().n, 1);
});

test('настройки: число победителей меняется до выбора победителей', async () => {
  const ids = [600, 601, 602, 603, 604, 605];
  const { bot, tg, db, setNow } = setup(ids);
  await bot.handleUpdate(msg(ADMIN, '/new 02.12.2026 10:00 31.12.2026 20:00'));
  await bot.handleUpdate(msg(ADMIN, '/winners 0'));
  await bot.handleUpdate(msg(ADMIN, '/winners 5'));
  assert.equal(db.raw.prepare('SELECT winners_count n FROM giveaways').get().n, 5);
  setNow(parseDate('02.12.2026 10:00', 180));
  await bot.tick();
  assert.match(last(tg, 'sendMessage', '@podval').text, /5 × футболку/);
  for (const id of ids) await bot.handleUpdate(cb(id, 'join:1'));
  await bot.handleUpdate(msg(ADMIN, '/draw'));
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM winners').get().n, 5);
  await bot.handleUpdate(msg(ADMIN, '/winners 2')); // после выбора уже нельзя
  assert.equal(db.raw.prepare('SELECT winners_count n FROM giveaways').get().n, 5);
});

test('настройки: неверные даты отклоняются', async () => {
  const { bot, db } = setup();
  await bot.handleUpdate(msg(ADMIN, '/new 31.12.2026 20:00 02.12.2026 10:00')); // конец раньше начала
  await bot.handleUpdate(msg(ADMIN, '/new 30.11.2026 20:00')); // окончание в прошлом
  await bot.handleUpdate(msg(ADMIN, '/new завтра'));
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM giveaways').get().n, 0);
});

test('скрин от победителя уходит админу, перерозыгрыш выбирает нового', async () => {
  const ids = [200, 201, 202, 203, 204];
  const { bot, tg, db } = setup(ids);
  await bot.handleUpdate(msg(ADMIN, '/new'));
  for (const id of ids) await bot.handleUpdate(cb(id, 'join:1'));
  await bot.handleUpdate(msg(ADMIN, '/draw'));
  const w1 = db.raw.prepare('SELECT user_id FROM winners WHERE place = 1').get().user_id;
  // до публикации итогов победитель о себе не знает, его сообщения админам не пересылаются
  await bot.handleUpdate({ message: { message_id: 76, chat: { id: w1, type: 'private' }, from: { id: w1 }, text: 'привет' } });
  assert.equal(last(tg, 'copyMessage'), undefined);
  await bot.handleUpdate(cb(ADMIN, 'pub:1'));

  await bot.handleUpdate({ message: { message_id: 77, chat: { id: w1, type: 'private' }, from: { id: w1 }, photo: [{}] } });
  assert.equal(last(tg, 'copyMessage', ADMIN).message_id, 77);
  const kb = last(tg, 'sendMessage', ADMIN).reply_markup.inline_keyboard[0];
  assert.equal(kb[1].callback_data, `rr:1:${w1}`);

  await bot.handleUpdate(cb(ADMIN, `rr:1:${w1}`));
  const rows = db.raw.prepare('SELECT user_id, status FROM winners WHERE place = 1').all();
  assert.equal(rows.length, 2);
  assert.equal(rows.find((r) => r.user_id === w1).status, 'rejected');
  const fresh = rows.find((r) => r.user_id !== w1);
  assert.equal(fresh.status, 'pending');
  assert.equal(db.raw.prepare('SELECT COUNT(DISTINCT user_id) n FROM winners').get().n, 4);

  await bot.handleUpdate(cb(ADMIN, `ok:1:${fresh.user_id}`));
  assert.equal(db.raw.prepare('SELECT status FROM winners WHERE user_id = ?').get(fresh.user_id).status, 'confirmed');
});

test('если победитель заблокировал бота, админ получает предупреждение', async () => {
  const { bot, tg } = setup([300]);
  await bot.handleUpdate(msg(ADMIN, '/new'));
  await bot.handleUpdate(cb(300, 'join:1'));
  tg.blocked.add(300);
  await bot.handleUpdate(msg(ADMIN, '/draw'));
  await bot.handleUpdate(msg(ADMIN, '/publish'));
  assert.ok(tg.calls.some((c) => c.method === 'sendMessage' && c.chat_id === ADMIN && /Не смог написать/.test(c.text)));
});

test('экспорт CSV', async () => {
  const { bot, tg } = setup([400]);
  await bot.handleUpdate(msg(ADMIN, '/new'));
  await bot.handleUpdate(cb(400, 'join:1'));
  await bot.handleUpdate(msg(ADMIN, '/export'));
  assert.match(last(tg, 'sendDocument').content, /"1","400"/);
});

test('форматирование Telegram → HTML', () => {
  assert.equal(entitiesToHtml('a<b> жирный курсив', [{ type: 'bold', offset: 5, length: 13 }, { type: 'italic', offset: 12, length: 6 }]),
    'a&lt;b&gt; <b>жирный <i>курсив</i></b>');
  assert.equal(entitiesToHtml('сайт', [{ type: 'text_link', offset: 0, length: 4, url: 'https://x.ru/?a=1&b=2' }]),
    '<a href="https://x.ru/?a=1&amp;b=2">сайт</a>');
  assert.equal(entitiesToHtml('без', []), 'без');
});

test('панель: настройка конкурса кнопками и ответами', async () => {
  const { bot, tg, db, setNow } = setup([700]);
  const g = () => db.raw.prepare('SELECT * FROM giveaways').get();
  const lastAdmin = () => [...tg.calls].reverse().find((c) => (c.method === 'sendMessage' || c.method === 'editMessageText') && c.chat_id === ADMIN);
  const buttons = () => lastAdmin().reply_markup.inline_keyboard.flat().map((b) => b.callback_data);

  await bot.handleUpdate(msg(ADMIN, '/start'));
  assert.match(lastAdmin().text, /конкурса нет/);
  assert.ok(buttons().includes('a:new'));
  await bot.handleUpdate(cb(7, 'a:new')); // не админ
  assert.equal(g(), undefined);

  await bot.handleUpdate(cb(ADMIN, 'a:new'));
  assert.equal(g().status, 'draft');
  assert.ok(buttons().includes('a:launch'));
  // пока черновик, участникам конкурса не видно
  await bot.handleUpdate(msg(700, '/start'));
  assert.match(last(tg, 'sendMessage', 700).text, /нет активного/);

  await bot.handleUpdate(cb(ADMIN, 'a:start'));
  assert.match(lastAdmin().text, /Когда начать/);
  await bot.handleUpdate(msg(ADMIN, 'завтра'));
  assert.match(lastAdmin().text, /Не понял/);
  await bot.handleUpdate(msg(ADMIN, '02.12 10:00'));
  assert.match(lastAdmin().text, /Сохранил/);
  assert.equal(formatDate(g().starts_at, 180), '02.12.2026 10:00');

  await bot.handleUpdate(cb(ADMIN, 'a:end'));
  await bot.handleUpdate(msg(ADMIN, '31.12 20:00'));
  assert.equal(formatDate(g().ends_at, 180), '31.12.2026 20:00');

  await bot.handleUpdate(cb(ADMIN, 'a:winners'));
  await bot.handleUpdate(cb(ADMIN, 'a:set:winners:5'));
  assert.equal(g().winners_count, 5);

  await bot.handleUpdate(cb(ADMIN, 'a:text'));
  await bot.handleUpdate({ message: { message_id: 6, chat: { id: ADMIN, type: 'private' }, from: { id: ADMIN }, text: 'Розыгрыш футболок!', entities: [{ type: 'bold', offset: 0, length: 8 }] } });
  assert.equal(g().post_text, '<b>Розыгрыш</b> футболок!');

  // обычный текст после сохранения уже не считается ответом
  await bot.handleUpdate(msg(ADMIN, '03.12 10:00'));
  assert.equal(formatDate(g().starts_at, 180), '02.12.2026 10:00');

  await bot.handleUpdate(cb(ADMIN, 'a:preview'));
  assert.ok(tg.calls.some((c) => c.method === 'sendMessage' && c.chat_id === ADMIN && c.text === '<b>Розыгрыш</b> футболок!'));
  assert.equal(last(tg, 'sendMessage', '@podval'), undefined);

  await bot.handleUpdate(cb(ADMIN, 'a:launch'));
  assert.equal(g().status, 'scheduled');
  assert.equal(last(tg, 'sendMessage', '@podval'), undefined);

  setNow(parseDate('02.12.2026 10:00', 180));
  await bot.tick();
  assert.equal(g().status, 'active');
  assert.equal(last(tg, 'sendMessage', '@podval').text, '<b>Розыгрыш</b> футболок!');
  await bot.tick();
  assert.equal(tg.calls.filter((c) => c.method === 'sendMessage' && c.chat_id === '@podval').length, 1);

  await bot.handleUpdate(cb(700, 'join:1'));
  await bot.handleUpdate(cb(ADMIN, 'a:panel'));
  assert.match(lastAdmin().text, /Участников: <b>1<\/b>/);
  assert.ok(buttons().includes('a:drawask'));
  assert.ok(!buttons().includes('a:start'));
});

test('панель: запуск сразу и удаление черновика', async () => {
  const { bot, tg, db } = setup();
  await bot.handleUpdate(cb(ADMIN, 'a:new'));
  await bot.handleUpdate(cb(ADMIN, 'a:delask'));
  await bot.handleUpdate(cb(ADMIN, 'a:del'));
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM giveaways').get().n, 0);

  await bot.handleUpdate(cb(ADMIN, 'a:new'));
  await bot.handleUpdate(cb(ADMIN, 'a:launch'));
  await bot.handleUpdate(cb(ADMIN, 'a:launch')); // двойное нажатие не даёт второй пост
  assert.equal(db.raw.prepare('SELECT status FROM giveaways').get().status, 'active');
  assert.equal(tg.calls.filter((c) => c.method === 'sendMessage' && c.chat_id === '@podval').length, 1);
  assert.match(last(tg, 'sendMessage', '@podval').text, /до объявления итогов/);
});

test('каналы: бот запоминает каналы и конкурс публикуется в выбранный', async () => {
  const { bot, tg, db } = setup([800]);
  tg.chats['-100500'] = { id: -100500, type: 'channel', title: 'Подвальный акробат', username: 'podval_main', botAdmin: true };
  tg.chats['-100600'] = { id: -100600, type: 'channel', title: 'Закрытый', invite_link: 'https://t.me/+abc', botAdmin: true };
  tg.chats['-100700'] = { id: -100700, type: 'channel', title: 'Чужой', username: 'alien', botAdmin: false };

  // бота сделали админом канала: канал запомнился, админу пришло уведомление
  await bot.handleUpdate({ my_chat_member: { chat: { id: -100500, type: 'channel', title: 'Подвальный акробат' }, new_chat_member: { status: 'administrator' } } });
  assert.match(last(tg, 'sendMessage', ADMIN).text, /стал админом канала «Подвальный акробат»/);
  // закрытый канал добавляется пересылкой поста
  await bot.handleUpdate({ message: { message_id: 8, chat: { id: ADMIN, type: 'private' }, from: { id: ADMIN }, text: 'пост', forward_origin: { type: 'channel', chat: { id: -100600, type: 'channel', title: 'Закрытый' } } } });
  assert.match(last(tg, 'sendMessage', ADMIN).text, /«Закрытый» добавлен/);
  // канал, где бот не админ, не добавляется
  await bot.handleUpdate(cb(ADMIN, 'a:new'));
  await bot.handleUpdate(cb(ADMIN, 'a:channel'));
  await bot.handleUpdate(msg(ADMIN, '@alien'));
  assert.match(last(tg, 'sendMessage', ADMIN).text, /не админ канала/);
  const urls = db.raw.prepare('SELECT chat_id, url FROM channels ORDER BY chat_id').all().map((r) => [r.chat_id, r.url]);
  assert.deepEqual(urls, [['-100500', 'https://t.me/podval_main'], ['-100600', 'https://t.me/+abc']]);

  const kbd = last(tg, 'editMessageText', ADMIN).reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(kbd.includes('a:pick:-100500') && kbd.includes('a:pick:-100600') && kbd.includes('a:set:channel:-'));

  await bot.handleUpdate(cb(ADMIN, 'a:pick:-100600'));
  const g = () => db.raw.prepare('SELECT * FROM giveaways').get();
  assert.equal(g().channel_id, '-100600');
  assert.match(last(tg, 'editMessageText', ADMIN).text, /Канал: <b>Закрытый<\/b>/);

  await bot.handleUpdate(cb(ADMIN, 'a:launch'));
  assert.equal(g().status, 'active');
  assert.equal(last(tg, 'sendMessage', '@podval'), undefined);
  assert.ok(last(tg, 'sendMessage', '-100600'));
  // участнику ссылка на выбранный канал, подписка проверяется в нём
  await bot.handleUpdate(msg(801, '/start g1'));
  assert.equal(last(tg, 'sendMessage', 801).reply_markup.inline_keyboard[0][0].url, 'https://t.me/+abc');
  assert.equal(last(tg, 'getChatMember').chat_id, '-100600');

  // бота убрали из админов: канал пропадает из списка
  await bot.handleUpdate({ my_chat_member: { chat: { id: -100500, type: 'channel', title: 'Подвальный акробат' }, new_chat_member: { status: 'left' } } });
  assert.equal(db.raw.prepare("SELECT is_admin FROM channels WHERE chat_id = '-100500'").get().is_admin, 0);
});

test('панель: пост конкурса с фото', async () => {
  const { bot, tg, db } = setup([900]);
  const g = () => db.raw.prepare('SELECT * FROM giveaways').get();
  const photoMsg = (caption, extra = {}) => ({ message: { message_id: 9, chat: { id: ADMIN, type: 'private' }, from: { id: ADMIN },
    photo: [{ file_id: 'small' }, { file_id: 'big' }], caption, ...extra } });

  await bot.handleUpdate(cb(ADMIN, 'a:new'));
  await bot.handleUpdate(cb(ADMIN, 'a:text'));
  // подпись длиннее лимита Telegram не принимается
  await bot.handleUpdate(photoMsg('x'.repeat(1025)));
  assert.match(last(tg, 'sendMessage', ADMIN).text, /до 1024 символов/);
  assert.equal(g().post_media_id, null);

  await bot.handleUpdate(photoMsg('Разыгрываем футболки!', { caption_entities: [{ type: 'bold', offset: 0, length: 11 }] }));
  assert.equal(g().post_media_type, 'photo');
  assert.equal(g().post_media_id, 'big');
  assert.equal(g().post_text, '<b>Разыгрываем</b> футболки!');
  assert.match(last(tg, 'sendMessage', ADMIN).text, /свой текст \+ фото/);

  await bot.handleUpdate(cb(ADMIN, 'a:preview'));
  const pre = last(tg, 'sendPhoto', ADMIN);
  assert.equal(pre.photo, 'big');
  assert.equal(pre.caption, '<b>Разыгрываем</b> футболки!');

  await bot.handleUpdate(cb(ADMIN, 'a:launch'));
  const post = last(tg, 'sendPhoto', '@podval');
  assert.equal(post.photo, 'big');
  assert.equal(post.reply_markup.inline_keyboard[0][0].url, 'https://t.me/podval_bot?start=g1');
  assert.ok(g().post_message_id);
  assert.equal(last(tg, 'sendMessage', '@podval'), undefined);

  // счётчик под постом с фото обновляется так же
  await bot.handleUpdate(cb(900, 'join:1'));
  await bot.tick();
  assert.equal(last(tg, 'editMessageReplyMarkup').message_id, g().post_message_id);
});

test('панель: фото без подписи берёт стандартный текст, сброс убирает фото', async () => {
  const { bot, tg, db } = setup();
  const g = () => db.raw.prepare('SELECT * FROM giveaways').get();
  await bot.handleUpdate(cb(ADMIN, 'a:new'));
  await bot.handleUpdate(cb(ADMIN, 'a:text'));
  await bot.handleUpdate({ message: { message_id: 9, chat: { id: ADMIN, type: 'private' }, from: { id: ADMIN }, photo: [{ file_id: 'p1' }] } });
  assert.equal(g().post_media_id, 'p1');
  assert.equal(g().post_text, null);
  await bot.handleUpdate(cb(ADMIN, 'a:preview'));
  assert.match(last(tg, 'sendPhoto', ADMIN).caption, /Новогодний конкурс/);

  await bot.handleUpdate(cb(ADMIN, 'a:text'));
  await bot.handleUpdate(cb(ADMIN, 'a:set:text:-'));
  assert.equal(g().post_media_id, null);
});

test('итоги: свой текст и фото в черновике, публикация с фото', async () => {
  const { bot, tg, db } = setup([950, 951]);
  const g = () => db.raw.prepare('SELECT * FROM giveaways').get();
  await bot.handleUpdate(msg(ADMIN, '/new'));
  for (const id of [950, 951]) await bot.handleUpdate(cb(id, 'join:1'));
  await bot.handleUpdate(msg(ADMIN, '/draw'));
  const draft = last(tg, 'sendMessage', ADMIN);
  assert.match(draft.text, /Итоги новогоднего конкурса/);
  assert.ok(draft.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'a:rtext'));

  await bot.handleUpdate(cb(ADMIN, 'a:rtext'));
  // слишком длинный текст к фото вместе со списком не влезает в подпись
  await bot.handleUpdate({ message: { message_id: 9, chat: { id: ADMIN, type: 'private' }, from: { id: ADMIN }, photo: [{ file_id: 'r1' }], caption: 'y'.repeat(1000) } });
  assert.match(last(tg, 'sendMessage', ADMIN).text, /Сократи свой текст/);
  assert.equal(g().result_media_id, null);

  await bot.handleUpdate({ message: { message_id: 9, chat: { id: ADMIN, type: 'private' }, from: { id: ADMIN }, photo: [{ file_id: 'r1' }],
    caption: 'Футболки едут к победителям!', caption_entities: [{ type: 'bold', offset: 0, length: 8 }] } });
  assert.equal(g().result_text, '<b>Футболки</b> едут к победителям!');
  const d2 = last(tg, 'sendPhoto', ADMIN);
  assert.equal(d2.photo, 'r1');
  assert.match(d2.caption, /^<b>Футболки<\/b> едут к победителям!\n\nУчастников: <b>2<\/b>/);
  assert.ok(!/Итоги новогоднего/.test(d2.caption));
  assert.equal(last(tg, 'sendPhoto', '@podval'), undefined);

  await bot.handleUpdate(cb(ADMIN, 'pub:1'));
  const post = last(tg, 'sendPhoto', '@podval');
  assert.equal(post.caption, d2.caption);
  assert.equal(post.reply_parameters.message_id, g().post_message_id);
  assert.equal(g().status, 'drawn');
});

test('итоги: сброс своего текста возвращает стандартный', async () => {
  const { bot, tg, db } = setup([960]);
  await bot.handleUpdate(msg(ADMIN, '/new'));
  await bot.handleUpdate(cb(960, 'join:1'));
  await bot.handleUpdate(msg(ADMIN, '/draw'));
  await bot.handleUpdate(cb(ADMIN, 'a:rtext'));
  await bot.handleUpdate(msg(ADMIN, 'Свой заголовок'));
  assert.match(last(tg, 'sendMessage', ADMIN).text, /^Свой заголовок\n\nУчастников/);
  await bot.handleUpdate(cb(ADMIN, 'a:set:rtext:-'));
  assert.equal(db.raw.prepare('SELECT result_text FROM giveaways').get().result_text, null);
  assert.match(last(tg, 'sendMessage', ADMIN).text, /Итоги новогоднего конкурса/);
});
