-- Схема D1 для бота конкурсов
CREATE TABLE IF NOT EXISTS giveaways (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  status           TEXT    NOT NULL DEFAULT 'active', -- draft | scheduled | starting | active | closed | drawing | preview | drawn
  winners_count    INTEGER NOT NULL DEFAULT 3,
  starts_at        INTEGER,                           -- unix-время начала: публикация поста и старт приёма
  ends_at          INTEGER,                           -- unix-время окончания приёма заявок, NULL = до /close
  channel_id       TEXT,                              -- канал конкурса (chat id), NULL = CHANNEL_ID из настроек
  channel_title    TEXT,
  channel_url      TEXT,
  post_text        TEXT,                              -- свой текст поста (HTML), NULL = стандартный
  post_media_type  TEXT,                              -- photo | video | animation, NULL = пост без медиа
  post_media_id    TEXT,                              -- file_id медиа в Telegram
  result_text      TEXT,                              -- свой заголовок поста с итогами (HTML), NULL = стандартный
  result_media_type TEXT,                             -- медиа поста с итогами
  result_media_id  TEXT,
  post_message_id  INTEGER,                           -- id поста в канале
  counter_shown    INTEGER NOT NULL DEFAULT -1,       -- сколько участников сейчас написано на кнопке
  created_at       INTEGER NOT NULL,
  drawn_at         INTEGER
);

CREATE TABLE IF NOT EXISTS participants (
  giveaway_id  INTEGER NOT NULL,
  user_id      INTEGER NOT NULL,
  number       INTEGER NOT NULL,
  username     TEXT,
  first_name   TEXT,
  joined_at    INTEGER NOT NULL,
  left_channel INTEGER NOT NULL DEFAULT 0,            -- 1 = отписался к моменту итогов
  PRIMARY KEY (giveaway_id, user_id),
  UNIQUE (giveaway_id, number)
);

CREATE TABLE IF NOT EXISTS winners (
  giveaway_id  INTEGER NOT NULL,
  user_id      INTEGER NOT NULL,
  place        INTEGER NOT NULL,
  status       TEXT    NOT NULL DEFAULT 'pending',    -- pending | confirmed | rejected
  drawn_at     INTEGER NOT NULL,
  PRIMARY KEY (giveaway_id, user_id)
);

-- каналы, где бот админ (запоминаются сами, когда бота добавляют админом)
CREATE TABLE IF NOT EXISTS channels (
  chat_id     TEXT    PRIMARY KEY,                    -- -100…
  title       TEXT,
  username    TEXT,
  url         TEXT,                                   -- t.me/username или ссылка-приглашение
  is_admin    INTEGER NOT NULL DEFAULT 1,
  updated_at  INTEGER NOT NULL
);

-- что бот ждёт от админа в ответ на вопрос панели (создаётся и ботом сам, если таблицы нет)
CREATE TABLE IF NOT EXISTS admin_state (
  user_id      INTEGER PRIMARY KEY,
  awaiting     TEXT    NOT NULL,                      -- start | end | winners | text
  giveaway_id  INTEGER,
  created_at   INTEGER NOT NULL
);
