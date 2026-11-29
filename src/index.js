// Cloudflare Worker: вебхук Telegram + cron раз в минуту.
import { createBot, readConfig } from './bot.js';
import { createTg } from './tg.js';

const make = (env) => createBot({ db: env.DB, tg: createTg(env.BOT_TOKEN), config: readConfig(env) });

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    if (req.method === 'POST' && url.pathname === '/tg') {
      if (req.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      const update = await req.json();
      // отвечаем Telegram сразу, работу доделываем в фоне
      ctx.waitUntil(make(env).handleUpdate(update).catch((e) => console.error('update', e)));
      return new Response('ok');
    }

    // Разовая настройка вебхука: открыть https://<worker>/setup?key=<WEBHOOK_SECRET>
    if (url.pathname === '/setup') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('key') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      const tg = createTg(env.BOT_TOKEN);
      await tg.call('setWebhook', {
        url: `${url.origin}/tg`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ['message', 'callback_query', 'my_chat_member'],
        drop_pending_updates: true,
      });
      await tg.call('setMyCommands', { commands: [{ command: 'start', description: 'Участвовать в конкурсе' }] });
      const me = await tg.call('getMe');
      return Response.json({ ok: true, bot: me.username, webhook: `${url.origin}/tg` });
    }

    return new Response('Подвальный акробат: бот конкурсов работает');
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(make(env).tick().catch((e) => console.error('tick', e)));
  },
};
