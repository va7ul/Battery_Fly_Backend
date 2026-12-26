const axios = require('axios');
const { Blob } = require('node:buffer');
const { promClient, promGet } = require('./prom');

// ⚠️ FormData беремо з globalThis, а не імпортом: у Node 18 (саме він на
// Render) це глобал із undici, окремого модуля для нього немає. Запис через
// globalThis ще й проходить eslint, який про глобали Node 18 не знає.
const ФормаДаних = globalThis.FormData;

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

// Сховище файлів чату. Окремий домен, не my.prom.ua — перевірено на живих
// вкладеннях: attachment_url завжди виду https://komora.prom.ua/file/<uid>.
const KOMORA_BASE = process.env.PROM_FILE_BASE_URL || 'https://komora.prom.ua/file';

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


// ── Відкрити діалог за замовленням ─────────────────────────────────────────
//
// ⚠️ ЄДИНИЙ спосіб написати покупцеві, який ще не писав нам. Кімнату відкриває
// покупець, і поки він цього не зробив, room_ident не існує — а створити його
// окремою ручкою не можна: у розділі Chat немає нічого схожого на
// create_room (перевірено десять варіантів шляху, усі 404). Натомість
// send_order_context приймає НОМЕР ЗАМОВЛЕННЯ, сам відкриває діалог і
// повертає його ident. Без цього автоповідомлення не дійшли б до половини
// покупців: кімната є лише в 174 із 350 замовлень.
//
// ⚠️ multipart/form-data, а не JSON — на відміну від send_message. Так
// описано в специфікації Prom, і так воно й поводиться.
//
// ⚠️ Текст тут обмежений 1000 символами (у send_message — 2000). Довгі
// реквізити ФОП у це вікно можуть не влізти, тому хелпер автоповідомлень
// шле таким діалогам короткий вступ, а повний текст — уже в кімнату.
//
// Повертає { roomIdent, messageId, contextMessageId }.
async function sendChatOrderContext(promOrderId, body) {
  const форма = new ФормаДаних();

  форма.append('order_id', String(promOrderId));
  форма.append('body', body);

  const { data } = await promClient.post('/chat/send_order_context', форма, {
    headers: {
      Authorization: `Bearer ${getToken()}`,
      Accept: 'application/json',
    },
    timeout: 30000,
  });

  // ⚠️ Поля лежать у КОРЕНІ відповіді, а не в data — так показує приклад
  // успіху в специфікації Prom, і це розходиться з рештою чат-ручок.
  // Тому читаємо з обох місць: якщо Prom вирівняє відповідь із рештою API,
  // ця ручка не перестане працювати мовчки.
  перевірити(data);

  const тіло = (data && data.data) || {};

  return {
    roomIdent: тіло.room_ident || data.room_ident || '',
    messageId: тіло.message_id || data.message_id || null,
    contextMessageId: тіло.context_message_id || data.context_message_id || null,
  };
}

// Межі тексту, які ставить Prom. Перевищення — відмова на боці Prom, тож
// ріжемо самі й заздалегідь.
const МЕЖА_ПОВІДОМЛЕННЯ = 2000;
const МЕЖА_КОНТЕКСТУ = 1000;

// ── Картка товару, про який питає покупець ──
//
// ⚠️ У повідомленні Prom дає ЛИШЕ номер товару й мініатюру 100×100 —
// ні назви, ні ціни. Тому про назву питаємо окремо, `/products/{id}`
// (≈400 мс на запит, перевірено на живому API).
async function fetchPromProduct(productId) {
  const data = await promGet(`/products/${productId}`);
  const товар = data?.product;

  if (!товар) {
    return null;
  }

  return {
    productId: Number(товар.id),
    name: товар.name || '',
    price: Number(товар.price) || 0,
    currency: товар.currency || 'UAH',
    sku: товар.sku || '',
    // ⚠️ Беремо картинку з товару (200×200), а не з повідомлення (100×100):
    // у бульбашці вона стоїть поруч із назвою, і сотка там мила.
    imageUrl: товар.main_image || '',
    presence: товар.presence || '',
  };
}

// ── Вкладення ──
//
// ⚠️ Форма звірена з живим API на 59 повідомленнях за три місяці:
// attachments — це МАСИВ (буває 2+ файли в одному повідомленні), елемент має
// attachment_uid / _name / _size / _type (IMAGE|FILE) / _mime_type / _url.
// Прев'ю й розмірів у пікселях Prom не дає взагалі — лише сам файл.
//
// ⚠️ attachment_url (komora.prom.ua/file/<uid>) НЕ публічний: без Bearer —
// 401. Тому назовні його не віддаємо — хай у адмінки навіть спокуси не
// виникне завантажити картинку напряму: токен лишається тільки тут.
function нормалізуватиВкладення(список) {
  if (!Array.isArray(список) || список.length === 0) {
    return [];
  }

  return список
    .filter(a => a && a.attachment_uid)
    .map(a => ({
      uid: a.attachment_uid,
      name: a.attachment_name || '',
      size: Number(a.attachment_size) || 0,
      // IMAGE малюємо картинкою, решту — чипом файлу. На випадок нового
      // значення поводимось як із файлом: чип зіпсованого типу хоча б
      // завантажиться, а зламана картинка — ні.
      type: a.attachment_type === 'IMAGE' ? 'IMAGE' : 'FILE',
      mimeType: a.attachment_mime_type || 'application/octet-stream',
    }));
}

// Надсилання файлу покупцю.
//
// ⚠️ У тілі РІВНО два поля: room_ident і file. Перевірено живою пробою —
// будь-яке зайве поле Prom валить ще до надсилання:
//   {"status":"error","message":{"name":["Unknown field."]}}
// Так само він відхиляє filename, тож назву файлу передати нічим: у сховищі
// вона завжди «file». Наше ім'я зберігаємо у себе (models/sentChatFile.js).
//
// ⚠️ Успіх — це status:'ok' у тілі, а не HTTP 200: контракт помилок чату той
// самий, що й у send_message.
async function sendChatFile(roomIdent, { buffer, fileName, mimeType }) {
  const форма = new ФормаДаних();

  форма.append('room_ident', roomIdent);
  форма.append(
    'file',
    new Blob([buffer], { type: mimeType || 'application/octet-stream' }),
    fileName || 'file'
  );

  const { data } = await promClient.post('/chat/send_file', форма, {
    headers: {
      Authorization: `Bearer ${getToken()}`,
      Accept: 'application/json',
    },
    // Файл на 5 МБ ішов дві секунди; беремо запас на поганий зв'язок Render.
    timeout: 120000,
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  });

  return перевірити(data).message_id || null;
}

// Файл вкладення — потоком, без проміжного буфера.
//
// ⚠️ Окремий axios, а не promClient: файли лежать не на my.prom.ua, а на
// komora.prom.ua, і baseURL клієнта тут тільки заважав би.
//
// ⚠️ validateStatus пропускає все до 500: 206 на Range — це успіх, 404 і 401
// від komora мають дійти до контролера як є, а не впасти винятком, який
// перетвориться на наш 500 і сховає справжню причину.
//
// ⚠️ uid підставляємо лише після перевірки на форму UUID (див. контролер):
// без неї рядок на кшталт '../../orders' перетворив би нашу ручку на проксі
// у довільні шляхи komora з нашим же токеном.
async function fetchAttachment(uid, { range } = {}) {
  const headers = { Authorization: `Bearer ${getToken()}` };

  if (range) {
    headers.Range = range;
  }

  return axios.get(`${KOMORA_BASE}/${encodeURIComponent(uid)}`, {
    headers,
    responseType: 'stream',
    timeout: 30000,
    validateStatus: код => код < 500,
  });
}

// Короткий рядок для списку діалогів.
function снапшот(повідомлення) {
  const текст = (повідомлення && повідомлення.body) || '';
  const вкладення = нормалізуватиВкладення(повідомлення && повідомлення.attachments);

  // ⚠️ У повідомлення з файлом body === null. Доти такий рядок у списку був
  // просто порожній — діалог виглядав як мовчанка, хоча покупець щойно
  // надіслав фото оплати.
  if (вкладення.length > 0) {
    const мітка =
      вкладення.length > 1
        ? `📎 Файли (${вкладення.length})`
        : вкладення[0].type === 'IMAGE'
        ? '📷 Фото'
        : `📎 ${вкладення[0].name || 'Файл'}`;

    return текст ? `${мітка} · ${текст.replace(/\s+/g, ' ').trim()}`.slice(0, 160) : мітка;
  }

  if (!текст) {
    const контекст = повідомлення && повідомлення.context_item_type;

    // ⚠️ 'file' — це НАШ файл, надісланий через API, а не плашка товару.
    // Prom кладе такі в той самий type:'context', і доти список діалогів
    // писав на власне надіслане фото «Товар».
    if (контекст === 'file') {
      return '📎 Файл';
    }

    // type:'context' приходить із порожнім body — це службова плашка
    // «замовлення/товар», а не мовчання покупця.
    return контекст === 'order' ? 'Замовлення' : контекст ? 'Товар' : '';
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

// uid файла з посилання komora.prom.ua/file/<uid>.
function uidЗПосилання(url) {
  const знайдене = /\/file\/([0-9a-f-]{36})/i.exec(String(url || ''));

  return знайдене ? знайдене[1] : '';
}

function normalizeMessage(m) {
  // ⚠️ Наш надісланий файл Prom віддає зовсім іншою формою, ніж файл
  // покупця: type:'context', context_item_type:'file', посилання в
  // context_item_image_url, а attachments порожнє. Зводимо до одного вигляду
  // ще тут — щоб адмінка знала про цю дивину Prom рівно нічого.
  //
  // ⚠️ Імені, розміру й типу в такому записі немає взагалі: Prom їх не
  // зберігає. Вони підставляться з дзеркала SentChatFile уже в контролері,
  // який має доступ до бази.
  const нашФайл = m.context_item_type === 'file' ? uidЗПосилання(m.context_item_image_url) : '';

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
    // Для наших файлів посилання назовні не віддаємо зовсім: воно веде в
    // komora, куди браузер без токена все одно не потрапить.
    contextItemImageUrl: нашФайл ? null : m.context_item_image_url || null,
    // ⚠️ Без attachment_url: він усе одно нічого не дав би браузеру (401 без
    // токена), а в адмінці лежав би як запрошення спробувати. Файл іде через
    // нашу ручку /chat/attachment/:uid.
    attachments: нашФайл
      ? [{ uid: нашФайл, name: '', size: 0, type: 'FILE', mimeType: '' }]
      : нормалізуватиВкладення(m.attachments),
    authorName: m.user_name || '',
    authorPhone: m.user_phone || '',
    buyerClientId: m.buyer_client_id || 0,
  };
}

module.exports = {
  CHAT_PAGE_LIMIT,
  fetchChatRooms,
  fetchPromProduct,
  fetchChatMessages,
  fetchAttachment,
  sendChatMessage,
  sendChatFile,
  sendChatOrderContext,
  МЕЖА_ПОВІДОМЛЕННЯ,
  МЕЖА_КОНТЕКСТУ,
  нормалізуватиВкладення,
  normalizeMessage,
  toChatDateTime,
  toIsoUtc,
  снапшот,
};
