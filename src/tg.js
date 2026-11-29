// Минимальный клиент Telegram Bot API.

export class TgError extends Error {
  constructor(method, res) {
    super(`${method}: ${res.error_code} ${res.description}`);
    this.code = res.error_code;
    this.description = res.description;
  }
}

export function createTg(token, fetchImpl = fetch) {
  const base = `https://api.telegram.org/bot${token}/`;
  return {
    async call(method, params = {}) {
      const r = await fetchImpl(base + method, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });
      const res = await r.json();
      if (!res.ok) throw new TgError(method, res);
      return res.result;
    },
    async sendDocument(chatId, filename, content, caption) {
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('document', new Blob([content], { type: 'text/csv' }), filename);
      if (caption) form.append('caption', caption);
      const r = await fetchImpl(base + 'sendDocument', { method: 'POST', body: form });
      const res = await r.json();
      if (!res.ok) throw new TgError('sendDocument', res);
      return res.result;
    },
  };
}

/** Подписан ли пользователь на канал. Бот должен быть админом канала. */
export async function isChannelMember(tg, channelId, userId) {
  try {
    const m = await tg.call('getChatMember', { chat_id: channelId, user_id: userId });
    if (['creator', 'administrator', 'member'].includes(m.status)) return true;
    if (m.status === 'restricted') return !!m.is_member;
    return false; // left | kicked
  } catch (e) {
    // «user not found» и т.п. значит не подписан; остальные ошибки пробрасываем
    if (e instanceof TgError && e.code === 400 && /user not found|member not found|PARTICIPANT_ID_INVALID/i.test(e.description)) return false;
    throw e;
  }
}
