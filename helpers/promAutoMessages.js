// Автоповідомлення в чат Prom: який текст готувати, кому і як його доставити.
//
// Три типи, і різняться вони не стільки текстом, скільки тим, ХТО натискає
// кнопку:
//   • requisites   — реквізити на оплату, лише для «Оплата на счет»;
//   • confirmation — підтвердження замовлення, решта способів оплати;
//   • review       — прохання про відгук, за кілька днів після вручення.
// Перші два — напівавтомат: система готує чернетку, надсилає менеджер.
// Третій іде сам.
//
// ⚠️ Тільки замовлення з Prom. У чат ми вміємо писати лише там, і будь-яка
// спроба застосувати це до сайтових замовлень закінчилась би мовчазним
// нічим — тому `source` перевіряється в кожній точці входу.

const { ChatRoom } = require('../models/chatRoom');
const { PROM_SOURCE } = require('./prom');
const { renderTemplate } = require('./renderTemplate');
const {
  PROM_TEMPLATE,
  DEFAULT_PROM_TEMPLATES,
} = require('./messageTemplates');
const {
  sendChatMessage,
  sendChatOrderContext,
  МЕЖА_ПОВІДОМЛЕННЯ,
  МЕЖА_КОНТЕКСТУ,
} = require('./promChat');

// Типи — вони ж ключі в order.autoMessages.
const ТИП = {
  REQUISITES: 'requisites',
  CONFIRMATION: 'confirmation',
  REVIEW: 'review',
};

// Спосіб оплати Prom, за якого клієнту потрібні реквізити.
//
// ⚠️ ЧИСЛО, а не назва. Перевірено на 350 замовленнях: id стабільний, назви
// Prom віддає російською й може їх змінити. Решта трьох (11201725
// «Пром-оплата», 11201724 «Оплатить частями», 11201726 «Наложенный платеж»)
// реквізитів не потребують — там або вже заплачено, або платять при отриманні.
const ОПЛАТА_НА_РАХУНОК = 11201728;

const КЛЮЧ_ШАБЛОНУ = {
  [ТИП.REQUISITES]: PROM_TEMPLATE.REQUISITES,
  [ТИП.CONFIRMATION]: PROM_TEMPLATE.CONFIRMATION,
  [ТИП.REVIEW]: PROM_TEMPLATE.REVIEW,
};

// Який із двох вітальних типів належить цьому замовленню.
//
// ⚠️ Повертає ЗАВЖДИ один із двох, навіть коли спосіб оплати невідомий:
// кожне нове замовлення має отримати рівно одне повідомлення, і замовлення з
// порожнім promPaymentOptionId (стара імпортована історія, збій розбору)
// краще привітати підтвердженням, ніж не привітати взагалі. Реквізити — це
// вужчий випадок, і він вимагає точного збігу.
function типЗаОплатою(order) {
  return Number(order && order.promPaymentOptionId) === ОПЛАТА_НА_РАХУНОК
    ? ТИП.REQUISITES
    : ТИП.CONFIRMATION;
}

// Текст шаблону: власникова версія з налаштувань, інакше дефолт.
//
// ⚠️ Map, а не об'єкт — settings.messageTemplates оголошений як Map, і `.get`
// на ньому обов'язковий. Звичайний доступ по ключу мовчки дав би undefined і
// кожне повідомлення пішло б дефолтним текстом.
function шаблон(settings, тип) {
  const ключ = КЛЮЧ_ШАБЛОНУ[тип];
  const тексти = settings && settings.messageTemplates;
  const власний = тексти && typeof тексти.get === 'function' ? тексти.get(ключ) : null;

  return (власний && власний.trim()) || DEFAULT_PROM_TEMPLATES[ключ] || '';
}

// Чи ввімкнений цей тип у налаштуваннях.
function увімкнено(settings, тип) {
  const перемикачі = (settings && settings.promAutoMessages) || {};

  // ⚠️ Відсутнє значення — це «так». Налаштування адитивне: магазин, у якому
  // поля ще немає в базі, має працювати як із дефолтами моделі.
  return перемикачі[тип] !== false;
}

// Готовий текст для замовлення.
function скластиТекст(order, settings, тип) {
  return renderTemplate(шаблон(settings, тип), order, settings);
}

// ── Доставка ──────────────────────────────────────────────────────────────

// Кімната покупця в нашому дзеркалі.
//
// ⚠️ Шукаємо за buyerClientId, бо це єдиний ключ, який є з обох боків:
// client_id замовлення Prom дорівнює buyer_client_id кімнати. Фільтра за
// покупцем у /chat/rooms немає, тож питати про це сам Prom безглуздо.
//
// ⚠️ buyerClientId = 0 означає гостя без акаунта (84 кімнати зі 188). Нуль
// збігається з нулем у скількох завгодно кімнатах, тому такий пошук
// заборонений: інакше повідомлення полетіло б випадковому чужому покупцеві.
async function знайтиКімнату(order) {
  const клієнт = Number(order && order.promClientId);

  if (!Number.isFinite(клієнт) || клієнт <= 0) {
    return null;
  }

  return ChatRoom.findOne({ buyerClientId: клієнт });
}

// Відправити текст у чат покупця, відкривши діалог, якщо його ще немає.
//
// Три випадки, і всі три трапляються в житті:
//   1. Кімната є                     → send_message (до 2000 символів).
//   2. Кімнати немає, текст ≤ 1000  → send_order_context, він і відкриє діалог.
//   3. Кімнати немає, текст > 1000  → send_order_context коротким вступом
//      (діалог відкрито, ident отримано), і одразу повний текст у кімнату.
//
// Третій випадок існує через реквізити: IBAN, отримувач, ЄДРПОУ та
// призначення платежу легко переростають тисячу символів, а обрізати
// банківські дані посередині — найгірше, що можна зробити.
//
// Повертає { messageId, roomIdent }.
async function доставити(order, текст) {
  const готовий = String(текст || '').trim();

  if (!готовий) {
    throw new Error('Порожній текст — нема чого надсилати');
  }

  const кімната = await знайтиКімнату(order);

  if (кімната && кімната.roomIdent) {
    const messageId = await sendChatMessage(
      кімната.roomIdent,
      готовий.slice(0, МЕЖА_ПОВІДОМЛЕННЯ)
    );

    return { messageId, roomIdent: кімната.roomIdent };
  }

  const промId = order.promOrderId || order.numberOfOrder;

  if (готовий.length <= МЕЖА_КОНТЕКСТУ) {
    const { messageId, roomIdent } = await sendChatOrderContext(промId, готовий);
    await запамятатиКімнату(order, roomIdent);

    return { messageId, roomIdent };
  }

  // ⚠️ Вступ має бути самодостатнім реченням, а не першою тисячею символів
  // реквізитів. Якщо друге повідомлення раптом не піде, покупець побачить
  // осмислене «зараз надішлемо реквізити», а не обірваний номер рахунку.
  const вступ =
    `Вітаю! Дякуємо за замовлення №${order.numberOfOrder}. ` +
    'Надсилаю реквізити для оплати наступним повідомленням.';

  const { roomIdent } = await sendChatOrderContext(промId, вступ);
  await запамятатиКімнату(order, roomIdent);

  const messageId = await sendChatMessage(roomIdent, готовий.slice(0, МЕЖА_ПОВІДОМЛЕННЯ));

  return { messageId, roomIdent };
}

// Записати в дзеркало кімнату, яку щойно відкрив Prom.
//
// ⚠️ upsert, а не create: крон чату міг завести цю кімнату секунду тому, і
// падіння на дублікаті ключа коштувало б уже НАДІСЛАНОГО повідомлення —
// текст у покупця, а в нас помилка й «не надіслано».
//
// ⚠️ Помилку ковтаємо свідомо. Дзеркало — зручність, а не істина: крон чату
// однаково підхопить кімнату наступним проходом. Втратити через нього факт
// успішного надсилання було б значно гірше.
async function запамятатиКімнату(order, roomIdent) {
  if (!roomIdent) {
    return;
  }

  try {
    await ChatRoom.updateOne(
      { roomIdent },
      {
        $setOnInsert: {
          roomIdent,
          buyerClientId: Number(order.promClientId) || 0,
          status: 'active',
          orderRef: order._id,
          orderNumber: String(order.numberOfOrder || ''),
        },
      },
      { upsert: true }
    );
  } catch (error) {
    console.error(`[авто-чат] кімнату ${roomIdent} не записано в дзеркало: ${error.message}`);
  }
}

// ── Чернетки ──────────────────────────────────────────────────────────────

// Підготувати чернетку вітального повідомлення (реквізити або підтвердження).
//
// Повертає тип, якщо чернетку створено, інакше null.
//
// ⚠️ Готуємо лише раз. Стан рухається none → pending → sent, і повторний
// виклик на будь-якому з двох останніх нічого не робить: інакше крон
// щогодини затирав би текст, який менеджер щойно відредагував.
async function підготуватиВітання(order, settings) {
  if (!order || order.source !== PROM_SOURCE) {
    return null;
  }

  const тип = типЗаОплатою(order);
  const стан = (order.autoMessages && order.autoMessages[тип]) || {};

  if (стан.status && стан.status !== 'none') {
    return null;
  }

  if (!увімкнено(settings, тип)) {
    return null;
  }

  const текст = скластиТекст(order, settings, тип);

  if (!текст) {
    return null;
  }

  // ⚠️ Інший тип гасимо в тому ж записі. Реквізити й підтвердження —
  // взаємовиключні: замовлення має отримати рівно одне вітання, і якби спосіб
  // оплати змінився після підготовки, у черзі зависли б обидва.
  const інший = тип === ТИП.REQUISITES ? ТИП.CONFIRMATION : ТИП.REQUISITES;
  const станІншого = (order.autoMessages && order.autoMessages[інший]) || {};

  const поля = {
    [`autoMessages.${тип}.status`]: 'pending',
    [`autoMessages.${тип}.text`]: текст,
    [`autoMessages.${тип}.preparedAt`]: new Date(),
  };

  if (станІншого.status === 'pending') {
    поля[`autoMessages.${інший}.status`] = 'none';
    поля[`autoMessages.${інший}.text`] = '';
  }

  await order.constructor.updateOne({ _id: order._id }, { $set: поля });

  return тип;
}

// Надіслати підготовлену чернетку (натиснув менеджер) або будь-який тип
// напряму (відгук — кроном).
//
// ⚠️ Прапорець ставимо ПІСЛЯ успішного надсилання, і це принципово: Prom
// може відмовити, і «sent» на невідправленому повідомленні означав би, що
// покупець ніколи його не отримає, а черга вважатиме справу закритою.
async function надіслати(order, тип, { текст } = {}) {
  if (!order || order.source !== PROM_SOURCE) {
    throw new Error('Автоповідомлення працюють лише для замовлень із Prom');
  }

  const стан = (order.autoMessages && order.autoMessages[тип]) || {};

  if (стан.status === 'sent') {
    return { вже: true, messageId: стан.messageId };
  }

  const готовий = String(текст || стан.text || '').trim();
  const { messageId, roomIdent } = await доставити(order, готовий);

  await order.constructor.updateOne(
    { _id: order._id },
    {
      $set: {
        [`autoMessages.${тип}.status`]: 'sent',
        [`autoMessages.${тип}.text`]: готовий,
        [`autoMessages.${тип}.sentAt`]: new Date(),
        [`autoMessages.${тип}.messageId`]: messageId,
        [`autoMessages.${тип}.roomIdent`]: roomIdent,
      },
    }
  );

  return { вже: false, messageId, roomIdent };
}

module.exports = {
  ТИП,
  ОПЛАТА_НА_РАХУНОК,
  типЗаОплатою,
  шаблон,
  увімкнено,
  скластиТекст,
  знайтиКімнату,
  доставити,
  підготуватиВітання,
  надіслати,
};
