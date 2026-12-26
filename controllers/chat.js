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
const { SentChatFile } = require('../models/sentChatFile');
const { PromProduct } = require('../models/promProduct');
const { Order } = require('../models/order');
const {
  fetchChatMessages,
  fetchAttachment,
  sendChatMessage,
  sendChatFile,
  normalizeMessage,
  снапшот,
  CHAT_PAGE_LIMIT,
  fetchPromProduct,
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

// Чернетки автоповідомлень для покупців, чиї діалоги зараз на екрані.
//
// ⚠️ ОДИН запит по видимих кімнатах, а не по всій базі: список діалогів
// гортають, і перевіряти всю чергу щоразу означало б платити за це на кожному
// прогортуванні.
//
// ⚠️ Зв'язок через promClientId, бо кімната прив'язана до ПОКУПЦЯ, а не до
// замовлення: у Prom діалог один на людину, скільки б замовлень вона не
// зробила. Тому в одного покупця теоретично може чекати кілька чернеток —
// беремо найсвіжішу, бо саме її менеджер і збирається надіслати.
async function чернеткиПокупців(rooms) {
  const клієнти = [...new Set(rooms.map(r => r.buyerClientId).filter(Boolean))];

  if (клієнти.length === 0) {
    return new Map();
  }

  const замовлення = await Order.find({
    promClientId: { $in: клієнти },
    $or: [
      { 'autoMessages.requisites.status': 'pending' },
      { 'autoMessages.confirmation.status': 'pending' },
    ],
  })
    .select({ promClientId: 1, numberOfOrder: 1, createdAt: 1 })
    .sort({ createdAt: 1 });

  // Пізніші перезаписують ранніших — у Map лишається найсвіжіше замовлення.
  return new Map(замовлення.map(з => [з.promClientId, з.numberOfOrder]));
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

  const чекають = await чернеткиПокупців(rooms);

  res.status(200).json({
    result: {
      rooms: rooms.map(doc => ({
        ...toRoomPayload(doc),
        // Номер замовлення, чернетка якого чекає менеджера, або ''. Саме
        // номер, а не true: з рядка списку менеджер має одразу знати, куди
        // йти, а діалог і замовлення — різні сторінки.
        pendingMessageOrder: чекають.get(doc.buyerClientId) || '',
      })),
      total,
      limit: скільки,
      offset: зсув,
    },
  });
};

// Назва, розмір і тип НАШИХ надісланих файлів — із власного дзеркала.
//
// ⚠️ Без цього кроку файл, який відправив менеджер, виглядав би в стрічці
// безіменним прямокутником: Prom у такому записі не віддає ні імені, ні
// розміру, ні mime (перевірено живою пробою — у сховищі файл завжди «file»).
//
// ⚠️ Міс дзеркала — нормальна ситуація (файл надіслали з вебінтерфейсу Prom
// або до появи цієї колекції). Тоді лишаємо тип порожнім: адмінка визначить
// його за content-type, коли завантажить сам файл.
async function підписатиНашіФайли(повідомлення) {
  const наші = повідомлення.filter(m => m.contextItemType === 'file' && m.attachments.length > 0);

  if (наші.length === 0) {
    return повідомлення;
  }

  const записи = await SentChatFile.find({ messageId: { $in: наші.map(m => m.id) } });
  const заId = new Map(записи.map(з => [Number(з.messageId), з]));

  наші.forEach(m => {
    const запис = заId.get(Number(m.id));

    if (!запис) {
      return;
    }

    m.attachments[0] = {
      ...m.attachments[0],
      name: запис.fileName || '',
      size: запис.fileSize || 0,
      type: String(запис.mimeType || '').startsWith('image/') ? 'IMAGE' : 'FILE',
      mimeType: запис.mimeType || '',
    };
  });

  return повідомлення;
}

// Скільки живе картка товару в кеші. Доба: ціна в чаті потрібна, щоб
// менеджер упізнав товар, а не щоб виставити рахунок.
const СВІЖІСТЬ_ТОВАРУ = 24 * 60 * 60 * 1000;

// ⚠️ Скільки історія згодна чекати на картки товарів. Власний таймаут Prom —
// 20 секунд, і стільки менеджер дивився б у порожню розмову через те, що
// чужий каталог забарився. Через три секунди віддаємо історію як є: сам
// запит лишається працювати й наповнює кеш, тож наступне відкриття вже
// покаже картку.
const ЧЕКАТИ_НА_ТОВАРИ = 3000;

// Підставляємо назву й ціну товарів, про які питає покупець.
//
// ⚠️ Жодна помилка тут не має ламати історію: якщо Prom не відповів, розмова
// однаково мусить відкритись — просто з номером товару замість картки, як
// було раніше.
async function підписатиТовари(повідомлення) {
  const потрібні = [
    ...new Set(
      повідомлення
        .filter(m => m.contextItemType === 'product' && m.contextItemId)
        .map(m => Number(m.contextItemId))
    ),
  ];

  if (потрібні.length === 0) {
    return повідомлення;
  }

  const збережені = await PromProduct.find({ productId: { $in: потрібні } });
  const заId = new Map(збережені.map(т => [т.productId, т]));
  const межа = Date.now() - СВІЖІСТЬ_ТОВАРУ;

  const застарілі = потрібні.filter(id => {
    const запис = заId.get(id);

    return !запис || new Date(запис.refreshedAt).getTime() < межа;
  });

  // Запитуємо всі бракуючі разом: у одній розмові їх одиниці, а послідовні
  // походи по 400 мс складалися б у помітну паузу перед показом історії.
  const походи = застарілі.map(async id => {
    try {
      const свіжий = await fetchPromProduct(id);

      if (!свіжий) {
        return;
      }

      await PromProduct.updateOne(
        { productId: id },
        { $set: { ...свіжий, refreshedAt: new Date() } },
        { upsert: true }
      );
      заId.set(id, свіжий);
    } catch (error) {
      console.error(`[ЧАТ] товар ${id} не прочитався: ${error.message}`);
    }
  });

  await Promise.race([
    Promise.all(походи),
    new Promise(resolve => {
      setTimeout(resolve, ЧЕКАТИ_НА_ТОВАРИ).unref?.();
    }),
  ]);

  повідомлення.forEach(m => {
    if (m.contextItemType !== 'product') {
      return;
    }

    const товар = заId.get(Number(m.contextItemId));

    if (!товар || !товар.name) {
      return;
    }

    m.product = {
      id: Number(m.contextItemId),
      name: товар.name,
      price: товар.price,
      currency: товар.currency,
      sku: товар.sku,
      imageUrl: товар.imageUrl,
    };
  });

  return повідомлення;
}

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
      messages: await підписатиТовари(
        await підписатиНашіФайли(messages.map(normalizeMessage).reverse())
      ),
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

// ── Надсилання файлу покупцю ──
//
// ⚠️ Назву файлу Prom не збереже: у сховищі вона завжди «file», і передати її
// нічим (поля name/filename він відхиляє). Тому пишемо власний запис
// SentChatFile — інакше менеджер після перезавантаження бачив би в стрічці
// безіменний прямокутник і не знав би, що саме відправив.
const sendChatFileReply = async (req, res) => {
  const { roomIdent } = req.params;
  const файл = req.file;

  if (!файл || !файл.buffer || файл.buffer.length === 0) {
    throw HttpError(400, 'Файл не надійшов');
  }

  const room = await ChatRoom.findOne({ roomIdent });

  if (!room) {
    throw HttpError(404, 'Діалог не знайдено');
  }

  const імя = безпечнеІмя(файл.originalname);

  let messageId;

  try {
    messageId = await sendChatFile(roomIdent, {
      buffer: файл.buffer,
      fileName: імя,
      mimeType: файл.mimetype,
    });
  } catch (error) {
    // ⚠️ Текст Prom — англійський і технічний («file: Unsupported file.»).
    // Менеджеру він нічого не пояснює, тож у відповідь іде зрозуміла фраза,
    // а оригінал лишається в лозі: без нього ми не з'ясуємо, що саме Prom
    // не влаштувало.
    console.error(`[ЧАТ] Prom не прийняв файл «${імя}» у ${roomIdent}: ${error.message}`);

    throw HttpError(502, 'Prom не прийняв файл. Спробуйте ще раз або надішліть його іншим форматом');
  }

  const зображення = String(файл.mimetype || '').startsWith('image/');

  if (messageId) {
    await SentChatFile.updateOne(
      { messageId },
      {
        $set: {
          messageId,
          roomIdent,
          fileName: імя,
          fileSize: файл.size || файл.buffer.length,
          mimeType: файл.mimetype || '',
        },
      },
      { upsert: true }
    );

    // Дзеркало піднімаємо одразу, не чекаючи крона: інакше три хвилини список
    // показував би старе, а щойно надіслане виглядало б як таке, що не пішло.
    room.lastMessageId = Math.max(Number(room.lastMessageId) || 0, Number(messageId));
    room.lastMessageAt = new Date();
    room.lastMessageSnippet = зображення ? '📷 Фото' : `📎 ${імя}`;
    room.lastMessageIsSender = true;
    room.lastReadMessageId = Math.max(
      Number(room.lastReadMessageId) || 0,
      Number(room.lastIncomingMessageId) || 0
    );
    await room.save();
  }

  res.status(200).json({
    result: {
      messageId,
      room: toRoomPayload(room),
      file: {
        name: імя,
        size: файл.size || файл.buffer.length,
        mimeType: файл.mimetype || '',
        type: зображення ? 'IMAGE' : 'FILE',
      },
    },
  });
};

// Ім'я файлу з форми — чуже й недовірене. Лишаємо саме ім'я без шляху й без
// керівних символів: воно потрапляє і в базу, і в заголовок віддачі.
function безпечнеІмя(сире) {
  const безШляху = String(сире || 'file').split(/[\\/]/).pop();

  // eslint-disable-next-line no-control-regex
  return безШляху.replace(/[\u0000-\u001f\u007f"]/g, '').slice(0, 200) || 'file';
}

// ── Файл вкладення ──
//
// ⚠️ Проксі, а не посилання. komora.prom.ua віддає файл ЛИШЕ з Bearer-токеном
// Prom (без нього 401), а цей токен не має права опинитись у браузері. Тож
// картинку тягне бек, а менеджер авторизується вже перед нами.
//
// ⚠️ Перевірка форми uid — обов'язкова, не косметична. Без неї значення на
// кшталт '../../orders/list' зробило б із ручки проксі в довільні шляхи
// komora під нашим токеном. Пускаємо лише UUID, саме в такому вигляді Prom
// їх і віддає.
//
// ⚠️ Звірити uid зі збереженими повідомленнями ми НЕ можемо: дзеркало тримає
// діалоги, а не їхні повідомлення (історія завжди читається з Prom наживо).
// Захист тут — authAdm плюс те, що токен бачить файли лише нашого магазину.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ⚠️ komora кладе ім'я файлу в заголовок БАЙТАМИ UTF-8, а HTTP-заголовки
// читаються як latin1 — «Крас.pdf» приїжджає як «ÐšÑ€Ð°Ñ.pdf». Так воно й
// збереглося б на диск менеджера. Повертаємо байти назад у UTF-8 і додаємо
// filename* (RFC 5987) — саме його браузери беруть першим.
function виправитиІмя(disposition) {
  if (!disposition) {
    return null;
  }

  const знайдене = /filename="([^"]*)"/i.exec(disposition);

  if (!знайдене) {
    return disposition;
  }

  const імя = Buffer.from(знайдене[1], 'latin1').toString('utf8');
  // Запасний варіант для старих клієнтів: без не-ASCII і без лапок.
  const простий = імя.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');

  return `attachment; filename="${простий}"; filename*=UTF-8''${encodeURIComponent(імя)}`;
}

const getChatAttachment = async (req, res) => {
  const { uid } = req.params;

  if (!UUID.test(String(uid || ''))) {
    throw HttpError(400, 'Невірний ідентифікатор вкладення');
  }

  let відповідь;

  try {
    відповідь = await fetchAttachment(uid, { range: req.headers.range });
  } catch (error) {
    // ⚠️ code, а потім message: при обриві з'єднання axios кидає помилку з
    // ПОРОЖНІМ message, і без коду менеджер отримував би «Не вдалось отримати
    // файл з Prom: » — рядок, який не каже нічого ні йому, ні в лозі.
    throw HttpError(502, `Не вдалось отримати файл з Prom: ${error.code || error.message || 'зв’язку немає'}`);
  }

  if (відповідь.status === 404) {
    throw HttpError(404, 'Файл не знайдено');
  }

  if (відповідь.status >= 400) {
    throw HttpError(502, `Prom відмовив у файлі (${відповідь.status})`);
  }

  // Заголовки komora переносимо як є: content-type визначає, чим браузер це
  // відкриє, content-disposition несе справжнє ім'я файлу, accept-ranges і
  // content-range потрібні, щоб перемотування великого файлу працювало.
  ['content-type', 'content-length', 'accept-ranges', 'content-range'].forEach(назва => {
    const значення = відповідь.headers[назва];

    if (значення) {
      res.setHeader(назва, значення);
    }
  });

  const імя = виправитиІмя(відповідь.headers['content-disposition']);

  if (імя) {
    res.setHeader('content-disposition', імя);
  }

  // Файли незмінні (uid = конкретний файл), тож кеш довгий і приватний:
  // приватний — бо це листування покупця, і спільним проксі його кешувати
  // не можна.
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.status(відповідь.status === 206 ? 206 : 200);

  // ⚠️ Помилку потоку гасимо тут: обрив з боку komora не має валити процес
  // незловленим 'error' на стрімі.
  відповідь.data.on('error', () => res.destroy());

  відповідь.data.pipe(res);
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
  getChatAttachment: ctrlWrapper(getChatAttachment),
  sendChatReply: ctrlWrapper(sendChatReply),
  sendChatFileReply: ctrlWrapper(sendChatFileReply),
  getChatUnreadCount: ctrlWrapper(getChatUnreadCount),
};
