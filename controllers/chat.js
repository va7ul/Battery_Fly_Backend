// Чат із покупцями Prom в адмінці.
//
// ⚠️ ТОКЕН PROM НІКОЛИ НЕ ЙДЕ НА ФРОНТ. Адмінка розмовляє тільки з цими
// ручками, а в Prom ходить бек. Інакше токен із правом запису лежав би в
// бандлі на Netlify, доступний кожному, хто відкриє DevTools.
//
// ⚠️ Список діалогів читається з НАШОГО дзеркала, а не з Prom. Причина не в
// швидкості: у Prom немає ні ознаки непрочитаного, ні пошуку, ні сортування
// за нашим замовленням. Історію ж навпаки — завжди беремо з Prom, щоб не
// розійтись із тим, що бачить покупець.
const { ChatRoom } = require('../models/chatRoom');
const {
  fetchChatMessages,
  sendChatMessage,
  normalizeMessage,
  снапшот,
  CHAT_PAGE_LIMIT,
} = require('../helpers/promChat');
const { єНепрочитане } = require('../helpers/chatSync');
const { ctrlWrapper } = require('../helpers');
const HttpError = require('../helpers/HttpError');

// Скільки діалогів віддаємо за раз. Пагінація НАША — стеля Prom (20) тут ні
// до чого, бо список збирається з власної колекції.
const ROOMS_PAGE = 20;

// Межа довжини відповіді. Prom своєї не оголошує; беремо з запасом, щоб
// випадкова вставка простирадла не пішла покупцю.
const МАКС_ТЕКСТ = 4000;

function toRoomPayload(doc) {
  return {
    roomIdent: doc.roomIdent,
    status: doc.status,
    buyerName: doc.buyerName || (doc.buyerClientId ? `Покупець ${doc.buyerClientId}` : 'Гість'),
    buyerPhone: doc.buyerPhone || '',
    buyerClientId: doc.buyerClientId || 0,
    orderNumber: doc.orderNumber || '',
    contextItemType: doc.contextItemType || null,
    contextItemId: doc.contextItemId || null,
    lastMessageAt: doc.lastMessageAt,
    lastMessageSnippet: doc.lastMessageSnippet || '',
    lastMessageIsSender: Boolean(doc.lastMessageIsSender),
    unread: єНепрочитане(doc),
  };
}

// ── Список діалогів ──
const getChatRooms = async (req, res) => {
  const { limit = ROOMS_PAGE, offset = 0, status, q } = req.query;
  const скільки = Math.min(Math.max(Number(limit) || ROOMS_PAGE, 1), 100);
  const зсув = Math.max(Number(offset) || 0, 0);

  const filter = {};

  if (status === 'active' || status === 'archived') {
    filter.status = status;
  }

  // Пошук за іменем, телефоном і номером замовлення — по тих самих полях,
  // які видно в рядку списку. Екрануємо: номер замовлення з дужкою або
  // крапкою інакше став би регуляркою й міг не знайти нічого.
  if (q) {
    const безпечне = String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    if (безпечне) {
      const шаблон = new RegExp(безпечне, 'i');

      filter.$or = [
        { buyerName: шаблон },
        { buyerPhone: шаблон },
        { orderNumber: шаблон },
        { lastMessageSnippet: шаблон },
      ];
    }
  }

  const [rooms, total] = await Promise.all([
    ChatRoom.find(filter).sort({ lastMessageAt: -1 }).skip(зсув).limit(скільки),
    ChatRoom.countDocuments(filter),
  ]);

  res.status(200).json({
    result: {
      rooms: rooms.map(toRoomPayload),
      total,
      limit: скільки,
      offset: зсув,
    },
  });
};

// ── Історія одного діалогу ──
//
// ⚠️ Відкриття діалогу знімає непрочитане. Саме тут, а не окремою ручкою:
// «менеджер побачив» і «менеджер відкрив» — це та сама подія, а зайвий
// запит з фронта рано чи пізно загубився б.
const getChatHistory = async (req, res) => {
  const { roomIdent } = req.params;
  const { limit = CHAT_PAGE_LIMIT, offset = 0 } = req.query;

  const room = await ChatRoom.findOne({ roomIdent });

  if (!room) {
    throw HttpError(404, 'Діалог не знайдено');
  }

  const messages = await fetchChatMessages({
    roomIdent,
    limit: Number(limit) || CHAT_PAGE_LIMIT,
    offset: Number(offset) || 0,
    sort: 'desc',
  });

  // ⚠️ Позначаємо прочитаним ЛИШЕ першу сторінку (offset 0): догортування
  // історії вгору — це читання старого, а не підтвердження, що менеджер
  // побачив свіже.
  if (!Number(offset) && room.lastIncomingMessageId > room.lastReadMessageId) {
    room.lastReadMessageId = room.lastIncomingMessageId;
    await room.save();
  }

  res.status(200).json({
    result: {
      room: toRoomPayload(room),
      // Віддаємо в хронологічному порядку: стрічка в адмінці малюється
      // згори вниз, і перевертати її на фронті означало б тримати це
      // правило у двох місцях.
      messages: messages.map(normalizeMessage).reverse(),
      hasMore: messages.length >= (Number(limit) || CHAT_PAGE_LIMIT),
    },
  });
};

// ── Відповідь покупцю ──
const sendChatReply = async (req, res) => {
  const { roomIdent } = req.params;
  const текст = typeof req.body?.text === 'string' ? req.body.text.trim() : '';

  if (!текст) {
    throw HttpError(400, 'Текст повідомлення порожній');
  }

  if (текст.length > МАКС_ТЕКСТ) {
    throw HttpError(400, `Повідомлення довше за ${МАКС_ТЕКСТ} символів`);
  }

  const room = await ChatRoom.findOne({ roomIdent });

  if (!room) {
    throw HttpError(404, 'Діалог не знайдено');
  }

  // ⚠️ Помилку Prom віддаємо менеджеру текстом, а не ховаємо за 500: він має
  // бачити, що саме відхилив Prom, і чи варто пробувати ще раз.
  let messageId;

  try {
    messageId = await sendChatMessage(roomIdent, текст);
  } catch (error) {
    throw HttpError(502, error.message);
  }

  // ⚠️ Дзеркало піднімаємо ОДРАЗУ, не чекаючи крона: інакше три хвилини
  // список показував би старий снапшот, а щойно надіслане виглядало б як
  // таке, що не пішло.
  if (messageId) {
    room.lastMessageId = Math.max(Number(room.lastMessageId) || 0, Number(messageId));
    room.lastMessageAt = new Date();
    room.lastMessageSnippet = снапшот({ body: текст });
    room.lastMessageIsSender = true;
    // Наша відповідь — це і є підтвердження, що вхідне прочитане.
    room.lastReadMessageId = Math.max(
      Number(room.lastReadMessageId) || 0,
      Number(room.lastIncomingMessageId) || 0
    );
    await room.save();
  }

  res.status(200).json({ result: { messageId, room: toRoomPayload(room) } });
};

// ── Лічильник для бейджа меню ──
const getChatUnreadCount = async (req, res) => {
  const count = await ChatRoom.countDocuments({
    $expr: { $gt: ['$lastIncomingMessageId', '$lastReadMessageId'] },
  });

  res.status(200).json({ result: { count } });
};

module.exports = {
  getChatRooms: ctrlWrapper(getChatRooms),
  getChatHistory: ctrlWrapper(getChatHistory),
  sendChatReply: ctrlWrapper(sendChatReply),
  getChatUnreadCount: ctrlWrapper(getChatUnreadCount),
};
