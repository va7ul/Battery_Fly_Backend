const { promClient } = require('./prom');

// Чат Prom: читання діалогів, історії й надсилання відповіді.
//
// ⚠️ ІНШИЙ КОНТРАКТ ПОМИЛОК, ніж у решти Prom API, і це головне, заради чого
// цей файл окремий. Ручки замовлень повертають {error: '…'} при HTTP 200
// (див. promGet), а чат — {status: 'error', message: {поле: [текст]}}.
// Перевірено живим викликом: тіло без `body` дало 200 і
// {"status":"error","message":{"body":["Missing data for required field."]}}.
// Чужа перевірка `data.error` тут не спрацювала б ніколи, і помилка форми
// виглядала б як успішне надсилання.
//
// ⚠️ Поле тексту — `body`, не `message` і не `text`. Підтверджено тим самим
// живим тестом: обидва здогади Prom відхилив, не надіславши нічого.
//
// ⚠️ Стеля limit — 20. limit=100 віддає ті самі 20 без жодної помилки, тож
// «попросимо більше» тут не працює: пагінація обов'язкова скрізь.
const CHAT_PAGE_LIMIT = 20;

// Типовий порядок у Prom — найстаріші першими. Для списку діалогів і для
// стрічки це завжди не те, що треба, тож sort передаємо явно всюди.
const SORT_DESC = 'desc';

function getToken() {
  const token = process.env.PROM_API_TOKEN;

  if (!token) {
    throw new Error('PROM_API_TOKEN не заданий — чат Prom недоступний');
  }

  return token;
}

// Текст помилки зі словника полів у людський рядок.
function поясненняПомилки(message) {
  if (!message) {
    return 'Prom відхилив запит без пояснення';
  }

  if (typeof message === 'string') {
    return message;
  }

  return Object.entries(message)
    .map(([поле, тексти]) => `${поле}: ${[].concat(тексти).join(', ')}`)
    .join('; ');
}

function перевірити(data) {
  if (data && data.status === 'error') {
    throw new Error(`Prom chat: ${поясненняПомилки(data.message)}`);
  }

  return (data && data.data) || {};
}

async function chatGet(path, params = {}) {
  const { data } = await promClient.get(path, {
    params,
    headers: {
      Authorization: `Bearer ${getToken()}`,
      Accept: 'application/json',
    },
  });

  return перевірити(data);
}

async function chatPost(path, body) {
  const { data } = await promClient.post(path, body, {
    headers: {
      Authorization: `Bearer ${getToken()}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
  });

  return перевірити(data);
}

// Prom приймає дату як 'YYYY-MM-DD HH:MM:SS' і розуміє її як UTC.
// 'YYYY-MM-DDTHH:MM:SSZ' відхиляється з «Incorrect datetime format».
function toChatDateTime(date) {
  return new Date(date).toISOString().slice(0, 19).replace('T', ' ');
}

// Сторінка діалогів.
async function fetchChatRooms({ limit = CHAT_PAGE_LIMIT, offset = 0, status, sort = SORT_DESC } = {}) {
  const params = { limit: Math.min(limit, CHAT_PAGE_LIMIT), offset, sort };

  if (status) {
    params.status = status;
  }

  const data = await chatGet('/chat/rooms', params);

  return data.rooms || [];
}

// Повідомлення. Без roomIdent — ГЛОБАЛЬНА стрічка останніх повідомлень усіх
// діалогів; саме нею ходить крон, бо інакше довелось би опитувати 187 кімнат.
async function fetchChatMessages({
  roomIdent,
  limit = CHAT_PAGE_LIMIT,
  offset = 0,
  sort = SORT_DESC,
  dateFrom,
} = {}) {
  const params = { limit: Math.min(limit, CHAT_PAGE_LIMIT), offset, sort };

  if (roomIdent) {
    params.room_ident = roomIdent;
  }

  if (dateFrom) {
    params.date_from = toChatDateTime(dateFrom);
  }

  const data = await chatGet('/chat/messages_history', params);

  return data.messages || [];
}

// Відповідь покупцю.
//
// ⚠️ Повертаємо message_id, і це не дрібниця: саме він одразу лягає в
// дзеркало як новий водяний знак. Без нього надіслане повідомлення до
// наступного проходу крона виглядало б як чуже непрочитане.
async function sendChatMessage(roomIdent, body) {
  const data = await chatPost('/chat/send_message', { room_ident: roomIdent, body });

  return data.message_id || null;
}

// Короткий рядок для списку діалогів.
function снапшот(повідомлення) {
  const текст = (повідомлення && повідомлення.body) || '';

  if (!текст) {
    // type:'context' приходить із порожнім body — це службова плашка
    // «замовлення/товар», а не мовчання покупця.
    return повідомлення && повідомлення.context_item_type === 'order'
      ? 'Замовлення'
      : повідомлення && повідомлення.context_item_type
      ? 'Товар'
      : '';
  }

  const рядок = текст.replace(/\s+/g, ' ').trim();

  return рядок.length > 160 ? `${рядок.slice(0, 159)}…` : рядок;
}

// Повідомлення в термінах адмінки.
//
// ⚠️ date_sent приходить В UTC без позначки зони ('2026-12-23T22:39:17.620735').
// new Date() такий рядок читає як ЛОКАЛЬНИЙ час, тож додаємо 'Z' явно —
// інакше на Render (UTC) збіглося б випадково, а в браузері менеджера
// повідомлення поїхали б на годину-дві.
function toIsoUtc(значення) {
  if (!значення) {
    return null;
  }

  const рядок = String(значення);

  return /[zZ]|[+-]\d{2}:?\d{2}$/.test(рядок) ? new Date(рядок) : new Date(`${рядок}Z`);
}

function normalizeMessage(m) {
  return {
    id: m.id,
    roomIdent: m.room_ident,
    body: m.body || '',
    // Службове повідомлення контексту — показуємо плашкою, а не бульбашкою.
    type: m.type,
    isSender: Boolean(m.is_sender),
    sentAt: toIsoUtc(m.date_sent),
    editedAt: toIsoUtc(m.date_edited),
    contextItemType: m.context_item_type || null,
    contextItemId: m.context_item_id || null,
    contextItemImageUrl: m.context_item_image_url || null,
    attachments: m.attachments || null,
    authorName: m.user_name || '',
    authorPhone: m.user_phone || '',
    buyerClientId: m.buyer_client_id || 0,
  };
}

module.exports = {
  CHAT_PAGE_LIMIT,
  fetchChatRooms,
  fetchChatMessages,
  sendChatMessage,
  normalizeMessage,
  toChatDateTime,
  toIsoUtc,
  снапшот,
};
