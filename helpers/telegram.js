// Сповіщення в Telegram про нові замовлення та заявки.
//
// ГОЛОВНЕ ПРАВИЛО: це best-effort канал. Жодна помилка звідси не має зривати
// створення замовлення — гроші й дані клієнта важливіші за повідомлення в чат.
// Тому sendTelegramMessage НІКОЛИ не кидає: усе загорнуте в try/catch, а збій
// лише логується. Саме через це виклики в контролерах можна робити без await —
// проміс не може відхилитись, тож unhandled rejection не станеться.

const axios = require('axios');

// Власний клієнт, а не глобальний axios: у controllers/orders.js глобальному
// axios прописаний baseURL Нової Пошти, і будь-яка правка там миттєво зламала б
// або доставку, або це сповіщення.
const telegramClient = axios.create({
  baseURL: 'https://api.telegram.org',
  timeout: 10000,
});

// Ліміт повідомлення в Telegram — 4096 символів. Обрізаємо з запасом: краще
// втратити хвіст довгого кошика, ніж не отримати сповіщення взагалі.
const MAX_MESSAGE_LENGTH = 3900;
const MAX_ITEMS_IN_MESSAGE = 10;

const ADMIN_ORDER_PATH = '/admin/orders';

// parse_mode: 'HTML' означає, що будь-який '<' або '&' у даних клієнта зробить
// повідомлення невалідним і Telegram відхилить його цілком. Тож усе, що прийшло
// ззовні (ім'я, коментар, назва товару, адреса), проходить через екранування.
function escapeHtml(value) {
  if (value === null || value === undefined) {
    return '';
  }

  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Способи оплати, які лежать у базі машинними кодами. Решта значень
// ('Накладений платіж', 'Рахунок для юридичних осіб або ФОП' і легасі на кшталт
// «Картою по реквізитах фізичних осіб») уже українською — їх віддаємо як є.
// Білий список замість цього мовчки перетворив би легасі-значення на прочерк.
const PAYMENT_LABELS = {
  card_online: 'Карткою онлайн',
  monopay_parts: 'Оплата частинами',
  card: 'Карткою',
};

function getPaymentLabel(payment) {
  if (!payment) {
    return 'Не вказано';
  }

  return PAYMENT_LABELS[payment] || payment;
}

// Статус оплати існує лише для онлайн-оплати карткою. У накладеного платежу чи
// рахунку його немає взагалі, і дописувати туди «очікує оплати» означало б
// вигадувати стан, якого не існує.
function getPaymentStatusSuffix(order) {
  if (order.payment !== 'card_online') {
    return '';
  }

  return order.acquiringStatus === 'success'
    ? ' — ✅ оплачено'
    : ' — очікує оплати';
}

function formatMoney(value) {
  const amount = Number(value);

  return Number.isFinite(amount) ? Math.round(amount).toLocaleString('uk-UA') : '—';
}

// 1 позиція, 2-4 позиції, 5+ позицій (11-14 — виняток).
function pluralizeItems(count) {
  const mod10 = count % 10;
  const mod100 = count % 100;

  if (mod10 === 1 && mod100 !== 11) {
    return 'позиція';
  }

  if ([2, 3, 4].includes(mod10) && ![12, 13, 14].includes(mod100)) {
    return 'позиції';
  }

  return 'позицій';
}

function buildItemsBlock(cartItems) {
  const items = Array.isArray(cartItems) ? cartItems : [];

  if (items.length === 0) {
    return '';
  }

  const lines = items
    .slice(0, MAX_ITEMS_IN_MESSAGE)
    .map(item => `• ${escapeHtml(item.name)} × ${escapeHtml(item.quantityOrdered)}`);

  if (items.length > MAX_ITEMS_IN_MESSAGE) {
    const rest = items.length - MAX_ITEMS_IN_MESSAGE;

    lines.push(`…і ще ${rest} ${pluralizeItems(rest)}`);
  }

  return lines.join('\n');
}

function buildAdminLink(numberOfOrder) {
  const base = (process.env.ADMIN_URL || '').replace(/\/+$/, '');

  if (!base) {
    return '';
  }

  // Роут адмінки — /admin/orders/:orderId, і вона відкриває замовлення саме за
  // numberOfOrder, а не за _id.
  return `🔗 <a href="${base}${ADMIN_ORDER_PATH}/${encodeURIComponent(
    numberOfOrder
  )}">Відкрити в адмінці</a>`;
}

function buildOrderMessage(order) {
  const customer = [order.lastName, order.firstName].filter(Boolean).join(' ');
  const delivery = [order.deliveryType, order.city, order.warehouse]
    .filter(Boolean)
    .join(', ');

  const lines = [
    `🛒 <b>Нове замовлення №${escapeHtml(order.numberOfOrder)}</b>`,
    `👤 ${escapeHtml(customer)}${order.tel ? `, ${escapeHtml(order.tel)}` : ''}`,
    `💰 <b>${formatMoney(order.together)} ₴</b>`,
    `💳 ${escapeHtml(getPaymentLabel(order.payment))}${getPaymentStatusSuffix(order)}`,
  ];

  const items = buildItemsBlock(order.cartItems);

  if (items) {
    lines.push(`📦\n${items}`);
  }

  if (delivery) {
    lines.push(`🚚 ${escapeHtml(delivery)}`);
  }

  if (order.comment) {
    lines.push(`💬 ${escapeHtml(order.comment)}`);
  }

  const link = buildAdminLink(order.numberOfOrder);

  if (link) {
    lines.push(link);
  }

  return lines.join('\n');
}

// Нове замовлення з Prom.ua.
//
// ⚠️ Окремий білдер, а не прапорець у buildOrderMessage. Той читає cartItems,
// яких у Prom-замовлення немає взагалі (позиції лежать у promProducts зі своєю
// формою), і спосіб оплати через getPaymentLabel — а в Prom назва приходить
// готовою в promPaymentName. Спроба обслужити обидва формати однією функцією
// дала б дві гілки в кожному рядку.
//
// ⚠️ Джерело в заголовку видно ОДРАЗУ. Замовлення з Prom менеджер обробляє в
// кабінеті Prom, а не в нас, і сповіщення, яке не каже про це з першого рядка,
// щоразу коштувало б відкритої картки, щоб це зрозуміти.
function buildPromItemsBlock(promProducts) {
  const items = Array.isArray(promProducts) ? promProducts : [];

  if (items.length === 0) {
    return '';
  }

  const lines = items
    .slice(0, MAX_ITEMS_IN_MESSAGE)
    .map(item => `• ${escapeHtml(item.name)} × ${escapeHtml(item.quantity)}`);

  if (items.length > MAX_ITEMS_IN_MESSAGE) {
    const rest = items.length - MAX_ITEMS_IN_MESSAGE;

    lines.push(`…і ще ${rest} ${pluralizeItems(rest)}`);
  }

  return lines.join('\n');
}

function buildPromOrderMessage(order) {
  const customer = [order.lastName, order.firstName].filter(Boolean).join(' ');
  const delivery = [order.deliveryType, order.city].filter(Boolean).join(', ');

  const lines = [
    `🛒 <b>Нове замовлення з Prom №${escapeHtml(order.numberOfOrder)}</b>`,
    `👤 ${escapeHtml(customer)}${order.tel ? `, ${escapeHtml(order.tel)}` : ''}`,
    `💰 <b>${formatMoney(order.together)} ₴</b>`,
  ];

  if (order.promPaymentName) {
    lines.push(`💳 ${escapeHtml(order.promPaymentName)}`);
  }

  const items = buildPromItemsBlock(order.promProducts);

  if (items) {
    lines.push(`📦\n${items}`);
  }

  if (delivery) {
    lines.push(`🚚 ${escapeHtml(delivery)}`);
  }

  if (order.promDeclarationNumber) {
    lines.push(`🚚 ТТН ${escapeHtml(order.promDeclarationNumber)}`);
  }

  if (order.comment) {
    lines.push(`💬 ${escapeHtml(order.comment)}`);
  }

  const link = buildAdminLink(order.numberOfOrder);

  if (link) {
    lines.push(link);
  }

  return lines.join('\n');
}

// Заявка з форми зв'язку. Поля взяті з реальної моделі (models/feedback.js):
// name, tel, comment (у запиті приходить як text) і власний numberOfOrder.
// Email у заявці не зберігається взагалі, тож рядка з ним тут немає.
function buildFeedbackMessage(feedback) {
  const lines = [
    `📝 <b>Нова заявка №${escapeHtml(feedback.numberOfOrder)}</b>`,
    `<i>форма зв'язку на сайті</i>`,
  ];

  if (feedback.name) {
    lines.push(`👤 ${escapeHtml(feedback.name)}`);
  }

  if (feedback.tel) {
    lines.push(`📞 ${escapeHtml(feedback.tel)}`);
  }

  if (feedback.comment) {
    lines.push(`💬 ${escapeHtml(feedback.comment)}`);
  }

  return lines.join('\n');
}

async function sendTelegramMessage(text) {
  try {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;

    // Без налаштувань просто мовчимо. Локальна розробка і тести не мають
    // сипати помилками через ненастроєний необов'язковий канал.
    if (!token || !chatId) {
      return false;
    }

    await telegramClient.post(`/bot${token}/sendMessage`, {
      chat_id: chatId,
      text: String(text).slice(0, MAX_MESSAGE_LENGTH),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });

    return true;
  } catch (error) {
    // Тіло відповіді Telegram пояснює причину набагато краще за статус
    // ("chat not found", "can't parse entities"), тож логуємо саме його.
    const details = error.response ? JSON.stringify(error.response.data) : error.message;
    console.error('[telegram] send failed:', details);

    return false;
  }
}

// Складання тексту теж під захистом. sendTelegramMessage ніколи не кидає, але
// buildOrderMessage працює з даними, які прийшли ззовні, і виклик у контролері
// робиться БЕЗ await — синхронний виняток звідси пішов би прямо в контролер і
// зламав би саме те, що ми обіцяли не ламати.
async function notifyNewOrder(order) {
  try {
    return await sendTelegramMessage(buildOrderMessage(order));
  } catch (error) {
    console.error('[telegram] order notification failed:', error.message);

    return false;
  }
}

async function notifyNewPromOrder(order) {
  try {
    return await sendTelegramMessage(buildPromOrderMessage(order));
  } catch (error) {
    console.error('[telegram] prom order notification failed:', error.message);

    return false;
  }
}

// Нові повідомлення в чаті Prom — ОДНИМ листом за прохід крона.
//
// ⚠️ Групування не косметика. Десять покупців за три хвилини — це
// десять окремих тривог у телефоні, після яких Telegram вимикають, і
// наступне справді важливе повідомлення вже ніхто не побачить.
//
// ⚠️ Тексту покупця тут рівно стільки, щоб зрозуміти, чи треба бігти
// до комп'ютера. Повну розмову читають в адмінці — вона й лишається єдиним
// місцем, де на неї можна відповісти.
function buildChatMessage(items, межа) {
  const усього = items.reduce((сума, item) => сума + (item.count || 1), 0);
  const заголовок =
    items.length === 1
      ? '💬 <b>Нове повідомлення в чаті Prom</b>'
      : `💬 <b>Нові повідомлення в чаті Prom</b> — ${усього} від ${items.length}`;

  const рядки = items.slice(0, межа).map(item => {
    const замовлення = item.orderNumber ? ` (замовлення №${escapeHtml(item.orderNumber)})` : '';
    const скільки = item.count > 1 ? ` ×${item.count}` : '';
    const текст = String(item.snippet || '').slice(0, 160);

    return `• <b>${escapeHtml(item.buyerName)}</b>${замовлення}${скільки}: ${escapeHtml(текст)}`;
  });

  if (items.length > межа) {
    рядки.push(`…і ще ${items.length - межа}`);
  }

  return [заголовок, '', ...рядки].join('\n');
}

async function notifyPromChat(items, межа = 5) {
  if (!items || items.length === 0) {
    return false;
  }

  try {
    return await sendTelegramMessage(buildChatMessage(items, межа));
  } catch (error) {
    console.error('[telegram] prom chat notification failed:', error.message);

    return false;
  }
}

// Проблема з доставкою: відмова, повернення, припинене зберігання.
//
// ⚠️ Єдиний вихід трекінгу «назовні». Решта того, що знаходить крон, лягає в
// журнал замовлення й чекає, поки менеджер відкриє картку; повернення ж коштує
// грошей і часу, і дізнатись про нього треба зараз, а не коли хтось гляне.
//
// ⚠️ Статус замовлення при цьому НЕ міняється: що робити з поверненням —
// рішення менеджера, а не автомата.
// ⚠️ Третій аргумент — КОНКРЕТНА посилка. Замовлення може їхати кількома
// коробками, і «проблема доставки №100504» без уточнення, якої саме, змушує
// менеджера відкривати картку й здогадуватись.
function buildDeliveryProblemMessage(order, statusText, parcel) {
  const lines = [
    `🔴 <b>Проблема доставки №${escapeHtml(order.numberOfOrder)}</b>`,
    `📦 ${escapeHtml(statusText)}`,
  ];

  if (parcel) {
    if (parcel.ttn) {
      lines.push(`🚚 ТТН ${escapeHtml(parcel.ttn)}`);
    }

    const товари = (parcel.items || [])
      .map(item => `${escapeHtml(item.name)} × ${escapeHtml(item.quantity)}`)
      .join(', ');

    if (товари) {
      lines.push(`📋 У посилці: ${товари}`);
    }

    // Інша адреса — саме та обставина, за якої повернення найчастіше й
    // трапляється: отримувач не той, кого попереджали.
    if (parcel.recipient && parcel.recipient.useClientAddress === false) {
      lines.push(
        `📍 ${escapeHtml(parcel.recipient.name || '')} · ${escapeHtml(
          parcel.recipient.cityName || ''
        )}, ${escapeHtml(parcel.recipient.warehouseName || '')}`
      );
    }
  }

  const customer = [order.lastName, order.firstName].filter(Boolean).join(' ');

  if (customer) {
    lines.push(`👤 ${escapeHtml(customer)}${order.tel ? `, ${escapeHtml(order.tel)}` : ''}`);
  }

  const link = buildAdminLink(order.numberOfOrder);

  if (link) {
    lines.push(link);
  }

  return lines.join('\n');
}

async function notifyDeliveryProblem(order, statusText, parcel) {
  try {
    return await sendTelegramMessage(
      buildDeliveryProblemMessage(order, statusText, parcel)
    );
  } catch (error) {
    console.error('[telegram] delivery problem notification failed:', error.message);

    return false;
  }
}

async function notifyNewFeedback(feedback) {
  try {
    return await sendTelegramMessage(buildFeedbackMessage(feedback));
  } catch (error) {
    console.error('[telegram] feedback notification failed:', error.message);

    return false;
  }
}

module.exports = {
  buildChatMessage,
  notifyPromChat,
  sendTelegramMessage,
  buildOrderMessage,
  buildPromOrderMessage,
  buildFeedbackMessage,
  buildDeliveryProblemMessage,
  notifyNewOrder,
  notifyNewPromOrder,
  notifyNewFeedback,
  notifyDeliveryProblem,
};
