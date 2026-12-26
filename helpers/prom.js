// Робота із замовленнями Prom.ua: читання (дзеркало) і дії менеджера.
//
// ДЗЕРКАЛО лишається основою: статус і стан оплати приходять з Prom, наша
// логіка статусів до них не застосовується. Дії (set_status, передача номера
// накладної) — це ЗАПИС у Prom, і кожна з них закінчується перечитуванням
// замовлення, щоб дзеркало не розійшлося з дійсністю.
//
// ⚠️ ГОЛОВНЕ ПРО ЗАПИС: у Prom успіх НЕ дорівнює HTTP 200. Дві різні пастки,
// обидві перевірені на живому API:
//
//   1. Помилку запиту Prom віддає полем `error` у тілі з кодом 200.
//   2. set_status віддає {processed_ids: […]}, і замовлення, яке він НЕ
//      обробив, просто відсутнє в цьому масиві — без жодної помилки.
//
// Тому кожна записова функція тут перевіряє ТІЛО, а не код, і вважає дію
// виконаною, лише побачивши підтвердження саме по нашому замовленню.
//
// ⚠️ Офіційна специфікація: prom.ua/cloud-cgi/static/uaprom-static/docs/swagger
// (documentation.json). Усього 21 ендпоінт, записових для замовлень три:
// orders/set_status, orders/refund і delivery/save_declaration_id. Створення
// накладної в API НЕМАЄ — Prom лише приймає готовий номер.
//
// ⚠️ Решта поведінки звірена з ЖИВИМИ відповідями на всіх 338 реальних
// замовленнях. Де вона неочевидна, у коментарі сказано, що саме
// спостерігалось, щоб наступний читач не повторював ту саму розвідку.

const axios = require('axios');

const { ORDER_STATUS } = require('./orderStatus');

const PROM_BASE_URL = 'https://my.prom.ua/api/v1';

// Значення поля `payment` у наших замовленнях, що приїхали з Prom.
//
// ⚠️ Власний слаг, а НЕ наші 'card_online' / 'monopay_parts'. Поле `payment`
// у нас одночасно керує ланцюжком статусів (helpers/orderStatus.js) і тим, чи
// рахуються гроші виторгом (helpers/dashboard.js). Підставити туди
// 'monopay_parts' для розстрочки Prom означало б, що дашборд піде шукати
// monopayState, якого в Prom-замовленні не буде ніколи, — і весь канал тихо
// випав би з виторгу.
const PROM_PAYMENT = 'prom';

// Значення поля `source`. Сайтові замовлення лишаються 'site' (default у
// моделі), і наявні записи, у яких поля немає взагалі, теж вважаються сайтом.
const PROM_SOURCE = 'prom';

// Власний клієнт, а не глобальний axios: у controllers/orders.js глобальному
// axios прописаний baseURL Нової Пошти. Та сама причина, що й у
// helpers/telegram.js і helpers/monopay.js.
const promClient = axios.create({
  baseURL: process.env.PROM_BASE_URL || PROM_BASE_URL,
  timeout: 20000,
});

// ─── Словники Prom ─────────────────────────────────────────────────────────

// Статуси замовлення. ЗАКРИТИЙ перелік із шести ключів — перевірено перебором:
// на будь-яке інше значення ?status= Prom відповідає «Incorrect status value».
//
// ⚠️ Окремого ендпоінта «список статусів компанії» в API НЕМАЄ (перебрано
// вісім варіантів шляху, усі 404), і кастомних статусів Prom не дає. Тож цей
// словник — не кеш, а єдине джерело: розширити його можна лише тоді, коли
// Prom розширить сам enum.
const PROM_STATUS = {
  PENDING: 'pending',
  RECEIVED: 'received',
  PAID: 'paid',
  DELIVERED: 'delivered',
  CANCELED: 'canceled',
  DRAFT: 'draft',
};

// Стан ОПЛАТИ — окрема вісь від статусу замовлення, рівно як у нас
// acquiringStatus окремо від status.
//
// ⚠️ Приходить лише для способів, де гроші йдуть через Prom: 'evopay'
// («Пром-оплата») і 'rpay_parts' (розстрочка Prom). Для «Оплата на счет» і
// «Наложенный платеж» payment_data === null — і це НОРМА, а не збій: там
// гроші поза Prom, і стану в нього взятись нізвідки.
const PROM_PAYMENT_STATUS = {
  PAID_OUT: 'paid_out',
  UNPAID: 'unpaid',
  REFUNDED: 'refunded',
};

// Статуси, у яких гроші вважаються отриманими, КОЛИ стану оплати немає взагалі
// (офлайнові способи). Для онлайнових вирішує payment_data — див.
// isPromPaymentConfirmed.
const PROM_PAID_STATUSES = [PROM_STATUS.PAID, PROM_STATUS.DELIVERED];

// Статус Prom → наш підпис.
//
// ⚠️ 'Відправлено' тут немає і бути не може: у Prom такого статусу не існує
// взагалі. Факт відправки видно лише з delivery_provider_data (номер накладної
// + unified_status), а не зі status, тож замовлення стрибає з «Оплачено»
// одразу в «Доставлено».
//
// ⚠️ status_name, який Prom присилає поруч, РОСІЙСЬКОЮ («Выполнен», «Отменен»).
// Показуємо виключно наш підпис із цієї мапи; сирий ключ зберігаємо в
// promStatus, сиру назву — ні.
// ⚠️ ЦЕ ГРУБЕ МІЖКАНАЛЬНЕ ДЗЕРКАЛО, А НЕ ТЕ, ЩО БАЧИТЬ МЕНЕДЖЕР. Підпис на
// екрані дає PROM_STATUS_LABELS нижче. Тут статус Prom зводиться до одного з
// НАШИХ чотирьох, бо на поле `status` спираються запити, яким усе одно, з
// якого каналу замовлення: «Замовлення в роботі» відбирає через
// $nin: [Доставлено, Скасовано], тривоги й списки — так само. Покласти сюди
// «Прийнятий» означало б, що жоден із цих запитів такого замовлення більше не
// впізнає, і канал Prom залип би в роботі назавжди.
const STATUS_MAP = {
  [PROM_STATUS.PENDING]: ORDER_STATUS.NEW,
  // «Принят» — менеджер Prom підтвердив замовлення, але це ще не гроші. Наше
  // «Оплачено» тут було б брехнею, тож теж «Нове». Менеджеру при цьому видно
  // саме «Прийнятий» — див. PROM_STATUS_LABELS.
  [PROM_STATUS.RECEIVED]: ORDER_STATUS.NEW,
  [PROM_STATUS.PAID]: ORDER_STATUS.PAID,
  [PROM_STATUS.DELIVERED]: ORDER_STATUS.DELIVERED,
  [PROM_STATUS.CANCELED]: ORDER_STATUS.CANCELLED,
  // DRAFT свідомо відсутній: чернетки не імпортуються взагалі (див.
  // isImportablePromOrder), і давати їм підпис означало б натякати, що вони
  // колись опиняться в списку.
};

function mapPromStatus(statusKey) {
  // Невідомий ключ → «Нове». Prom може додати статус у свій enum без
  // попередження, і замовлення в такому разі мусить приїхати менеджеру
  // видимим, а не зникнути чи покласти прохід.
  return STATUS_MAP[statusKey] || ORDER_STATUS.NEW;
}

// ─── Лінійка статусів Prom ─────────────────────────────────────────────────

// Підписи, які менеджер бачить на замовленні з Prom.
//
// ⚠️ ОКРЕМА ЛІНІЙКА, А НЕ ЗАМІНА STATUS_MAP, і причина не косметична.
// «Принят» у Prom за нашим дзеркалом — це «Нове», тобто рівно те саме слово,
// що в замовлення, якого ніхто не торкався. Менеджер натискав «Прийняти»,
// бачив той самий чип і шукав баг там, де його немає. Тепер на екрані стоїть
// стан Prom, а `status` лишається службовим дзеркалом для запитів.
//
// ⚠️ Підписи НАШІ, не status_name з Prom: той приходить російською
// («Выполнен», «Отменен»), а вся адмінка україномовна.
const PROM_STATUS_LABELS = {
  [PROM_STATUS.PENDING]: 'Новий',
  [PROM_STATUS.RECEIVED]: 'Прийнятий',
  [PROM_STATUS.PAID]: 'Оплачений',
  [PROM_STATUS.DELIVERED]: 'Виконаний',
  [PROM_STATUS.CANCELED]: 'Скасований',
  // Чернетки не імпортуються, але підпис хай буде: Prom може перевести в
  // draft замовлення, яке ми вже завели, і чип не має показувати сирий ключ.
  [PROM_STATUS.DRAFT]: 'Чернетка',
};

// Підпис стану Prom.
//
// ⚠️ Порожній promStatus падає на наш `status` — саме через цей рядок питання
// міграції не існує взагалі: запис, якого імпорт колись не доторкнувся,
// підписується як раніше, а не порожнім місцем.
//
// ⚠️ Невідомий ключ показуємо ЯК Є. Prom розширить свій enum без
// попередження, і замовлення в такому разі мусить лишитись видимим з чужим
// словом на чипі, а не зникнути з усіх лінійок.
function getPromStatusLabel(promStatus, fallback = '') {
  if (!promStatus) {
    return fallback;
  }

  return PROM_STATUS_LABELS[promStatus] || promStatus;
}

// Куди можна перейти з кожного стану.
//
// ⚠️ PROM ЦИХ ПРАВИЛ НЕ ОПИСУЄ НІДЕ. У специфікації про переходи жодного
// слова (перевірено в documentation.json: `SetOrderStatus` має лише enum), а
// дізнатись їх напевно можна тільки записом у чужу систему на живому
// замовленні. Таблиця складена з того, що Prom приймає, і з його поведінки на
// 340 реальних замовленнях, де конвеєр щоразу був
// pending → received → delivered | canceled.
//
// ⚠️ Останнє слово лишається за Prom, і це не формальність: він відмовляє,
// не включивши наш id у processed_ids (див. setPromOrderStatus), і та відмова
// доїжджає до менеджера текстом. Тобто хибний рядок цієї таблиці може лише
// СХОВАТИ кнопку, але не вміє зробити в Prom нічого зайвого.
const PROM_ALLOWED_TRANSITIONS = {
  [PROM_STATUS.PENDING]: [
    PROM_STATUS.RECEIVED,
    PROM_STATUS.PAID,
    PROM_STATUS.DELIVERED,
    PROM_STATUS.CANCELED,
  ],
  [PROM_STATUS.RECEIVED]: [PROM_STATUS.PAID, PROM_STATUS.DELIVERED, PROM_STATUS.CANCELED],
  [PROM_STATUS.PAID]: [PROM_STATUS.DELIVERED, PROM_STATUS.CANCELED],
  // Закрите замовлення не оживає: Prom такий виклик просто проігнорував би.
  [PROM_STATUS.DELIVERED]: [],
  [PROM_STATUS.CANCELED]: [],
  [PROM_STATUS.DRAFT]: [],
};

// ⚠️ Невідомий поточний стан → ДОЗВОЛЯЄМО. Якщо ми не розуміємо, де
// замовлення стоїть (новий ключ у Prom, порожній promStatus), вирішувати має
// Prom, а не наша здогадка: інакше одне незнайоме значення замкнуло б
// замовлення намертво, і зняти його з місця не було б як узагалі.
function isPromTransitionAllowed(from, to) {
  const дозволені = PROM_ALLOWED_TRANSITIONS[from];

  return дозволені ? дозволені.includes(to) : true;
}

// «Вручено» очима Prom — значення delivery_provider_data.unified_status.
//
// ⚠️ Поля НЕМА в специфікації (перевірено: у `delivery_provider_data` описано
// лише provider, type, warehouse-id і declaration_number). Воно приходить
// живим API і є єдиною ознакою відправки, бо статусу «Відправлено» в Prom не
// існує. Тому значення лежить константою, а не рядком по коду.
const PROM_UNIFIED_DELIVERED = 'delivered';

// Чернетку не імпортуємо: в кабінеті Prom це ще не замовлення.
function isImportablePromOrder(promOrder) {
  return Boolean(promOrder) && promOrder.status !== PROM_STATUS.DRAFT;
}

// ─── Формати ───────────────────────────────────────────────────────────────

// Prom віддає гроші РЯДКОМ з нерозривним пробілом: "16 540 грн".
//
// ⚠️ Саме U+00A0, а не звичайний пробіл — Number("16 540 грн") дає NaN на
// обох, але прибирати треба обидва. Трапляється і U+202F (вузький нерозривний),
// тому ріжемо будь-який пробільний символ, а не конкретний.
//
// ⚠️ Повертає 0, а не NaN: це число йде в `together`, по якому рахується
// виторг. NaN доїхав би до бази і зробив би весь дашборд NaN — одне зіпсоване
// значення поклало б усі числа, а не одне замовлення.
function parsePromPrice(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }

  if (!value) {
    return 0;
  }

  const cleaned = String(value)
    // усі пробільні, зокрема NBSP і вузький NBSP
    .replace(/[\s\u00A0\u202F]/g, '')
    // десятковий роздільник у Prom — кома
    .replace(',', '.')
    // решта (літери «грн», символи валюти) — геть
    .replace(/[^\d.]/g, '');

  const number = Number.parseFloat(cleaned);

  return Number.isFinite(number) ? number : 0;
}

// Комісія Prom приходить рядком ("1636.80") всередині cpa_commission — на
// відміну від delivery_cost, який число. Той самий парсер підходить: точка тут
// уже десяткова, а зайвих символів немає.
function parsePromCommission(cpaCommission) {
  if (!cpaCommission) {
    return null;
  }

  const amount = parsePromPrice(cpaCommission.amount);

  // 0 і «немає даних» — різні речі, і null чесніший: нуль у звіті читався б як
  // «Prom не взяв комісії», а не як «ми її не знаємо».
  return amount > 0 ? amount : null;
}

// ─── Чи дійшли гроші ───────────────────────────────────────────────────────

// ⚠️ ГОЛОВНЕ ПРАВИЛО ВИТОРГУ КАНАЛУ, і воно НЕ таке, як здається на перший
// погляд.
//
// Спокусливо вважати грошима все, що в статусі paid/delivered. На живих даних
// це дає неправду: знайшлось замовлення delivered зі станом оплати unpaid, і
// ще чотири canceled з refunded. Тобто статус у Prom веде менеджер, а стан
// оплати — платіжка, і вони розходяться так само, як у нас розходяться
// робочий status і acquiringStatus.
//
// Це рівно той баг, який ми вже виправили на сайті (див. CONFIRMED_PAYMENT у
// helpers/dashboard.js): невдала розстрочка лишалась у виторзі, бо не була
// скасована. Повторювати його в другому каналі не будемо.
//
// Порядок перевірок навмисний:
//   1. скасоване й чернетка — не гроші НІКОЛИ, яким би не був payment_data;
//   2. є стан оплати — вирішує ВИКЛЮЧНО він (unpaid і refunded не гроші);
//   3. стану немає (рахунок, накладений платіж) — лишається статус, бо іншої
//      ознаки в Prom просто не існує.
function isPromPaymentConfirmed(promOrder) {
  if (!promOrder) {
    return false;
  }

  const { status } = promOrder;

  if (status === PROM_STATUS.CANCELED || status === PROM_STATUS.DRAFT) {
    return false;
  }

  const paymentStatus = promOrder.payment_data && promOrder.payment_data.status;

  if (paymentStatus) {
    return paymentStatus === PROM_PAYMENT_STATUS.PAID_OUT;
  }

  return PROM_PAID_STATUSES.includes(status);
}

// ─── Запити ────────────────────────────────────────────────────────────────

// ⚠️ Токен читається НА ВИКЛИК, а не при завантаженні модуля. require цього
// файлу трапляється раніше, ніж dotenv встигає прочитати .env у частині
// сценаріїв (тести, скрипти), і зафіксований при імпорті undefined дав би
// 401 без жодного натяку на причину.
function getToken() {
  const token = process.env.PROM_API_TOKEN;

  if (!token) {
    throw new Error('PROM_API_TOKEN не заданий — імпорт із Prom неможливий');
  }

  return token;
}

// ⚠️ Prom повідомляє про невалідний запит ПОЛЕМ `error` у тілі з кодом HTTP
// 200. Перевірено: ?status=невідоме повертає 200 і {"error": "Incorrect status
// value"}. Покладатись на код статусу тут не можна — без цієї перевірки
// помилковий запит виглядав би як «нуль замовлень», і прохід тихо не робив би
// нічого.
async function promGet(path, params = {}) {
  const { data } = await promClient.get(path, {
    params,
    headers: {
      Authorization: `Bearer ${getToken()}`,
      Accept: 'application/json',
    },
  });

  if (data && data.error) {
    throw new Error(`Prom API: ${data.error}`);
  }

  return data;
}

// Запис у Prom. Та сама перевірка `error` при HTTP 200, що й у читанні, —
// вона тут навіть важливіша: мовчазно «успішна» зміна статусу означає, що
// менеджер вважає замовлення обробленим, а в кабінеті Prom нічого не сталося.
async function promPost(path, body) {
  const { data } = await promClient.post(path, body, {
    headers: {
      Authorization: `Bearer ${getToken()}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
  });

  if (data && data.error) {
    throw new Error(`Prom API: ${data.error}`);
  }

  return data;
}

// Одне замовлення з Prom. Відповідь обгорнута в {order: …} — на відміну від
// списку, який віддає {orders: […]}.
async function fetchPromOrder(id) {
  const data = await promGet(`/orders/${id}`);
  const order = data && data.order;

  if (!order) {
    throw new Error(`Prom API: замовлення #${id} не повернулось`);
  }

  return order;
}

// Стеля limit у Prom — 100. Просили 300, отримали 100, без жодної помилки.
const PROM_PAGE_LIMIT = 100;

// ⚠️ Prom приймає ЛИШЕ наївний datetime 'YYYY-MM-DDTHH:MM:SS'. Перевірено
// живими запитами: toISOString() (з мілісекундами і 'Z'), варіант із 'Z' без
// мілісекунд і варіант зі зміщенням '+00:00' — усі три відкидаються як
// «Incorrect datetime format». Приймаються лише наївний ISO, наївний з
// пробілом замість 'T' і сама дата.
//
// ⚠️ Наївний час Prom читає ЯК UTC — зміряно бінарним пошуком межі фільтра на
// реальних замовленнях: для трьох із чотирьох межа зійшлася з їхнім
// date_modified із точністю до секунд.
//
// ⚠️ І найважливіше: цю помилку формату Prom віддає з HTTP 200 у полі `error`.
// Без перевірки в promGet крон щопроходу отримував би «нуль замовлень» і
// виглядав би цілком здоровим.
function toPromDateTime(value) {
  return new Date(value).toISOString().slice(0, 19);
}

// Сторінка замовлень. Пагінація КУРСОРНА: у відповіді лише {orders}, ні total,
// ні next — наступна сторінка береться через last_id останнього запису.
async function fetchPromOrdersPage({ lastId, lastModifiedFrom, limit = PROM_PAGE_LIMIT }) {
  const params = { limit };

  if (lastId) {
    params.last_id = lastId;
  }

  // ⚠️ last_modified_from, а не date_from. date_from фільтрує за датою
  // СТВОРЕННЯ, тож зміна статусу в старому замовленні (а саме її дзеркалимо)
  // під такий фільтр не потрапила б ніколи.
  if (lastModifiedFrom) {
    params.last_modified_from = toPromDateTime(lastModifiedFrom);
  }

  const data = await promGet('/orders/list', params);

  return Array.isArray(data.orders) ? data.orders : [];
}

// ─── Складання нашого замовлення ───────────────────────────────────────────

// ПОКУПЕЦЬ — той, хто оформив замовлення.
//
// ⚠️ Беремо з `client`, і це не те саме, що верхній рівень. Prom дає ТРИ
// різні набори:
//   client                      — власник акаунта Prom; це і є покупець;
//   client_first_name / phone   — те, що ввели на оформленні, тобто ОТРИМУВАЧ
//                                 (збігається з delivery_recipient у 334
//                                 замовленнях із 340);
//   delivery_recipient          — отримувач посилки.
//
// ⚠️ Доти ім'я бралося з `client`, а телефон — з верхнього рівня, і виходила
// СУМІШ: ім'я покупця з телефоном отримувача. Накладна через це виписувалась
// на ім'я однієї людини з номером іншої — у 13 замовленнях із 340.
//
// Запасні значення лишаються: у вибірці `client` порожнім не був жодного
// разу, але замовлення без покупця має приїхати з хоч якимось іменем, а не з
// прочерком.
function покупець(promOrder) {
  const client = promOrder.client || {};
  const recipient = promOrder.delivery_recipient || {};

  return {
    first: client.first_name || promOrder.client_first_name || recipient.first_name || '',
    last: client.last_name || promOrder.client_last_name || recipient.last_name || '',
    phone: client.phone || promOrder.phone || recipient.phone || '',
  };
}

// ОТРИМУВАЧ — кому Пошта має віддати посилку.
//
// ⚠️ Повертає null, якщо отримувача не задано. Об'єкт delivery_recipient
// приходить ЗАВЖДИ (340 із 340), але в 4 замовленнях він порожній — ні імені,
// ні телефону. Порожній отримувач і відсутній для нас одне й те саме: ТТН
// тоді виписується на покупця.
//
// ⚠️ Поля НЕ порівнюємо з покупцем тут. «Отримувач збігається з покупцем» —
// питання показу (бірка «Інший отримувач»), а не зберігання: збережений
// отримувач має лишатись тим, що сказав Prom, навіть коли він той самий.
function отримувач(promOrder) {
  const r = promOrder.delivery_recipient || {};

  const lastName = String(r.last_name || '').trim();
  const firstName = String(r.first_name || '').trim();
  const middleName = String(r.second_name || '').trim();
  const phone = String(r.phone || '').trim();

  if (!lastName && !firstName && !phone) {
    return null;
  }

  return {
    lastName,
    firstName,
    middleName,
    name: [lastName, firstName, middleName].filter(Boolean).join(' '),
    phone,
  };
}

// Місто й «відділення» для показу в картці.
//
// ⚠️ Назви відділення Prom не віддає — у recipient_address лежить лише
// warehouse_id (UUID). Людиночитний рядок є тільки один, delivery_address, і
// саме він їде в warehouse: менеджеру потрібна адреса, а не UUID.
function деЗабирати(promOrder) {
  const address = (promOrder.delivery_provider_data || {}).recipient_address || {};

  return {
    city: address.city_name || '—',
    warehouse: promOrder.delivery_address || address.city_name || '—',
  };
}

// Позиції Prom «ЯК Є».
//
// ⚠️ Складаються в promProducts, а НЕ в cartItems. cartItems — строгий
// контракт нашої картки й складу: там codeOfGood, capacityKey, герметизація,
// холдер, quantityOrdered. Нічого з цього в Prom немає — external_id порожній
// у 200 замовленнях з 200, а sku збігається з нашим codeOfGood 1 раз із 39.
// Підкласти туди здогад означало б зламати адмінку й залишки; порожній
// cartItems чесніший. Прив'язка до каталогу — Фаза 3.
function buildPromProducts(promOrder) {
  return (promOrder.products || []).map(product => ({
    name: product.name || '',
    sku: product.sku || '',
    // quantity у Prom — float (1.0, 2.0, 50.0), лишаємо числом як є.
    quantity: Number(product.quantity) || 0,
    price: parsePromPrice(product.price),
    total: parsePromPrice(product.total_price),
    image: product.image || '',
    url: product.url || '',
    promProductId: product.id || null,
  }));
}

// Повний об'єкт нашого замовлення з замовлення Prom.
//
// ⚠️ numberOfOrder = id Prom рядком. Менеджер бачить ТОЙ САМИЙ номер, що в
// кабінеті Prom, і наш лічильник NumberOfOrders лишається недоторканим — що
// важливо ще й тому, що він працює через «прочитати → додати → записати» і
// паралельний прохід крона зіткнувся б на ньому з живим чекаутом.
//
// ⚠️ createdAt задається ЯВНО — датою створення в Prom, а не моментом імпорту.
// Перевірено в джерелі Mongoose 8
// (lib/helpers/timestamps/setupTimestamps.js: `if (createdAt && !this.get(createdAt))`):
// передане значення шанується, автоматика його не перетирає. Без цього вся
// історія з квітня злетілась би в дату першого проходу, і дашборд за
// періодами разом із сортуванням списку за датою показували б дурницю.
function buildOrderFromProm(promOrder) {
  const { first, last, phone } = покупець(promOrder);
  const { city, warehouse } = деЗабирати(promOrder);
  const promStatus = promOrder.status;
  const сума = parsePromPrice(promOrder.full_price);
  const providerData = promOrder.delivery_provider_data || {};

  return {
    source: PROM_SOURCE,
    promOrderId: promOrder.id,
    numberOfOrder: String(promOrder.id),
    payment: PROM_PAYMENT,

    status: mapPromStatus(promStatus),
    promStatus,
    promPaymentStatus: (promOrder.payment_data && promOrder.payment_data.status) || null,
    promPaymentName: (promOrder.payment_option && promOrder.payment_option.name) || null,
    // ⚠️ Id способу оплати — саме за ним вибирається автоповідомлення
    // (helpers/promAutoMessages). Назва поруч лишається для показу людині.
    promPaymentOptionId: (promOrder.payment_option && promOrder.payment_option.id) || null,
    // Покупець у Prom. Ключ до його діалогу в чаті: дорівнює buyer_client_id
    // кімнати. Нуль і null рівноцінні «не знаємо» — у чат за ними не пишемо.
    promClientId:
      Number(promOrder.client_id || (promOrder.client && promOrder.client.id)) || null,

    promCommission: parsePromCommission(promOrder.cpa_commission),
    promCommissionRefunded: Boolean(
      promOrder.cpa_commission && promOrder.cpa_commission.is_refunded
    ),

    // ⚠️ Тут і далі — ПОКУПЕЦЬ. Це той самий зміст, що в сайтових
    // замовленнях: той, хто оформив. Кому віддати посилку — окреме поле
    // promRecipient нижче.
    firstName: first || '—',
    lastName: last || '—',
    // ⚠️ Пошти немає у 170 замовленнях із 200 — у Prom це необов'язкове поле.
    // Порожній рядок, а не вигаданий placeholder: фальшива адреса поїхала б у
    // CRM і могла б склеїти клієнта з чужим акаунтом.
    email: promOrder.email || '',
    tel: phone,
    comment: promOrder.client_notes || '',

    // Отримувач, якщо покупець указав іншу людину. null — отримувач не
    // заданий, і накладна виписується на покупця.
    promRecipient: отримувач(promOrder),

    total: сума,
    together: сума,
    // Знижок Prom у вибірці немає жодної (discount, special_offer_discount,
    // price_with_special_offer — null у 200 з 200), але поля в нашій моделі
    // обов'язкові, тож ставимо нулі явно.
    promoCodeDiscount: 0,
    discountValue: 0,

    cartItems: [],
    promProducts: buildPromProducts(promOrder),

    deliveryType: (promOrder.delivery_option && promOrder.delivery_option.name) || '—',
    city,
    warehouse,

    // ⚠️ Номер накладної ПОКАЗУЄМО, але в parcels не кладемо. Накладною керує
    // Prom, і варто їй потрапити в parcels — наш крон трекінгу почне її
    // опитувати, міняти статуси й писати в журнал про посилку, якої ми не
    // створювали.
    promDeclarationNumber: providerData.declaration_number || null,

    // Стан доставки очима Prom: 'delivered' | 'rejected' | null.
    //
    // ⚠️ Окремо від promStatus і потрібне саме тому, що вони розходяться: у
    // живих даних є замовлення, де Пошта вже вручила (`delivered`), а статус
    // у Prom лишився `received`. Звідси ж рахується «не забрав» у статистиці
    // клієнта — `rejected`.
    promUnifiedStatus: providerData.unified_status || null,

    // Акція дешевої доставки. ⚠️ Поле зветься free, але сама акція —
    // «Дешевая доставка»: частину платить продавець, решту Prom. Умови
    // тримаємо текстом як є, бо вони різні в різних замовленнях.
    promFreeDelivery: Boolean(promOrder.has_order_promo_free_delivery),
    promPromotion: promOrder.ps_promotion || null,

    createdAt: new Date(promOrder.date_created),
    // Дата доставки потрібна лише «часу обробки» на дашборді, а той рахується
    // по сайтових замовленнях. Ставимо все одно — щоб поле не брехало, коли
    // канал колись туди ввійде.
    deliveredAt:
      promStatus === PROM_STATUS.DELIVERED && promOrder.date_modified
        ? new Date(promOrder.date_modified)
        : null,

    // Сирий об'єкт цілком: тут лежить і причина скасування (cancellation —
    // російською, тому окремим полем її не показуємо), і utm, і комісія
    // prosale. Розбирати це все наперед немає потреби, а втратити — шкода.
    promRaw: promOrder,
  };
}

// ─── Дії менеджера (ЗАПИС у Prom) ──────────────────────────────────────────

// Причини скасування. ЗАКРИТИЙ перелік із восьми ключів — узятий зі
// специфікації (SetOrderStatus.cancellation_reason), не вигаданий.
//
// ⚠️ `текст: true` означає, що Prom ВИМАГАЄ cancellation_text. Без нього він
// відмовить, тож перевіряємо це в себе заздалегідь — щоб менеджер побачив
// зрозумілу вимогу у формі, а не відмову Prom після натискання.
const PROM_CANCELLATION_REASONS = {
  not_available: { підпис: 'Товару немає в наявності', текст: false },
  price_changed: { підпис: 'Змінилась ціна', текст: true },
  buyers_request: { підпис: 'На прохання покупця', текст: false },
  not_enough_fields: { підпис: 'Недостатньо даних у замовленні', текст: true },
  duplicate: { підпис: 'Замовлення-дублікат', текст: false },
  invalid_phone_number: { підпис: 'Невірний номер телефону', текст: false },
  less_than_minimal_price: { підпис: 'Сума менша за мінімальну', текст: false },
  another: { підпис: 'Інша причина', текст: true },
};

// Статуси, які менеджер може виставити з нашої адмінки.
//
// ⚠️ Це НЕ весь enum Prom. `draft` сюди не входить — повернути замовлення в
// чернетку означає сховати його з усіх списків; `canceled` має власну ручку,
// бо вимагає причини.
const PROM_SETTABLE_STATUSES = [
  PROM_STATUS.RECEIVED,
  PROM_STATUS.PAID,
  PROM_STATUS.DELIVERED,
];

// Статуси, після яких дії вже не мають сенсу: замовлення закрите.
const PROM_FINAL_STATUSES = [PROM_STATUS.DELIVERED, PROM_STATUS.CANCELED];

// Зміна статусу замовлення в Prom.
//
// ⚠️ НАЙВАЖЛИВІШЕ В ЦЬОМУ ФАЙЛІ. Prom відповідає {processed_ids: […]} і
// мовчки НЕ включає туди замовлення, яке не зміг обробити. Тобто «HTTP 200»
// і навіть «немає error» ще нічого не означають: якщо нашого id в масиві
// немає, статус НЕ змінився. Без цієї перевірки менеджер бачив би зелений
// тост, замовлення лишалось би необробленим, і помітилось би це днями пізніше
// — у кращому разі.
async function setPromOrderStatus({ id, status, cancellationReason, cancellationText }) {
  const body = { status, ids: [id] };

  if (status === PROM_STATUS.CANCELED) {
    body.cancellation_reason = cancellationReason;

    if (cancellationText) {
      body.cancellation_text = cancellationText;
    }
  }

  const data = await promPost('/orders/set_status', body);
  const оброблені = (data && data.processed_ids) || [];

  // Порівняння за числом: id у нас число, а Prom міг би віддати рядок.
  if (!оброблені.map(Number).includes(Number(id))) {
    throw new Error(
      `Prom не змінив статус замовлення #${id}. ` +
        `Відповідь: ${JSON.stringify(data)}`
    );
  }

  return data;
}

// Передача номера накладної в Prom.
//
// ⚠️ Створити накладну через API Prom НЕ МОЖНА — такого методу не існує.
// Єдиний доставковий ендпоінт приймає вже готовий номер, згенерований поза
// кабінетом Prom. Тому накладну робимо ми, а сюди віддаємо номер.
//
// ⚠️ Це не косметика: за Пром-оплатою зарахування коштів продавцю залежить від
// того, чи бачить Prom рух посилки. Номер, який не доїхав до Prom, означає
// гроші, які не доїдуть до власника.
//
// Відповідь має власну форму, не схожу на решту API:
//   успіх  → {status: "success"}
//   збій   → {status: "error", message, errors: {declaration_id: "…"}}
async function savePromDeclarationId({ orderId, declarationId }) {
  const data = await promPost('/delivery/save_declaration_id', {
    order_id: Number(orderId),
    declaration_id: String(declarationId),
    delivery_type: 'nova_poshta',
  });

  if (!data || data.status !== 'success') {
    const деталі =
      (data && data.errors && Object.values(data.errors).join('; ')) ||
      (data && data.message) ||
      JSON.stringify(data);

    throw new Error(`Prom не прийняв номер накладної: ${деталі}`);
  }

  return data;
}

// ─── Каталог і залишки ─────────────────────────────────────────────────────

// Скільки позицій шлемо одним запитом.
//
// ⚠️ Справжньої стелі Prom не називає, а в тесті пройшов пакет із трьох.
// П'ятдесят — свідомо обережно: якщо Prom почне відмовляти, це видно по
// errors одразу, а не через місяць на великому асортименті.
const PROM_STOCK_BATCH = 50;

// Увесь каталог Prom. Потрібен для таблиці відповідностей: менеджер обирає
// позицію пошуком, тож список має бути повний.
//
// ⚠️ Пагінація курсорна, як у замовленнях (`last_id`), хоч зараз позицій 98
// і вони вміщаються в одну сторінку. Писати «limit=100 і досить» означало б
// мовчки загубити товари, щойно їх стане 101.
async function fetchPromCatalog() {
  const усі = [];
  let lastId = null;

  for (let сторінка = 0; сторінка < 40; сторінка += 1) {
    const params = { limit: PROM_PAGE_LIMIT };

    if (lastId) {
      params.last_id = lastId;
    }

    const data = await promGet('/products/list', params);
    const пачка = Array.isArray(data.products) ? data.products : [];

    if (пачка.length === 0) {
      break;
    }

    усі.push(...пачка);

    if (пачка.length < PROM_PAGE_LIMIT) {
      break;
    }

    lastId = пачка[пачка.length - 1].id;
  }

  return усі;
}

// Наявність за кількістю.
//
// ⚠️ ПАРА, А НЕ ДВІ НЕЗАЛЕЖНІ РЕЧІ. Перевірено живим запитом: Prom
// відхиляє `quantity_in_stock: 0` у товару, що значиться в наявності, —
// «Неверное значение для товара в наличии», processed_ids порожній. І
// навпаки: повернувши залишок, але не знявши not_available, ми лишили б
// товар згашеним назавжди. Тому кількість і наявність завжди їдуть разом.
const наявність = кількість => (Number(кількість) > 0 ? 'available' : 'not_available');

// Відправка залишків у Prom пакетом.
//
// Приймає [{ id, quantity }], повертає { ok: [id…], errors: { id: причина } }.
//
// ⚠️ УСПІХ РАХУЄТЬСЯ ПО КОЖНОМУ id ОКРЕМО. `HTTP 200` тут не означає нічого:
// у живому тесті Prom відповів 200 із порожнім processed_ids і поясненням в
// errors. Якби код вірив кодові відповіді, залишок вважався б відправленим,
// а в Prom лишилося б старе число — тобто рівно те, заради чого вся ця
// синхронізація й робиться.
async function updatePromStock(позиції) {
  const результат = { ok: [], errors: {} };

  for (let i = 0; i < позиції.length; i += PROM_STOCK_BATCH) {
    const пачка = позиції.slice(i, i + PROM_STOCK_BATCH);

    const тіло = пачка.map(({ id, quantity }) => ({
      id: Number(id),
      quantity_in_stock: Number(quantity),
      presence: наявність(quantity),
    }));

    let data;

    try {
      data = await promPost('/products/edit', тіло);
    } catch (error) {
      // Упала вся пачка — позначаємо кожну позицію, щоб наступний прохід
      // спробував знову, а менеджер побачив причину.
      пачка.forEach(({ id }) => {
        результат.errors[id] = error.message;
      });

      continue;
    }

    const оброблені = new Set((data.processed_ids || []).map(Number));
    const помилки = data.errors || {};

    пачка.forEach(({ id }) => {
      if (оброблені.has(Number(id))) {
        результат.ok.push(Number(id));

        return;
      }

      const причина = помилки[id] || помилки[String(id)];

      // ⚠️ Рядок віддаємо ЯК Є, без JSON.stringify. Prom найчастіше присилає
      // саме рядок («Товар знято з публікації»), і stringify додавав до нього
      // лапки — менеджер читав їх разом із текстом, як частину помилки.
      // Об'єкт чи масив усе ще перетворюємо: інакше в чип поїхало б
      // «[object Object]», і причину не дізнався б ніхто.
      результат.errors[id] = причина
        ? (typeof причина === 'string' ? причина : JSON.stringify(причина))
        : 'Prom не підтвердив оновлення (немає в processed_ids)';
    });
  }

  return результат;
}

// Поля, які імпорт має право ПЕРЕЗАПИСУВАТИ на вже наявному замовленні.
//
// ⚠️ Список білий, а не чорний, і це принципово. internalNote, isViewed,
// contactId — НАШІ: примітку написав менеджер, «переглянуто» він натиснув,
// клієнта CRM прив'язали ми. Прохід крона кожні десять хвилин затирав би все
// це наново, і робота менеджера зникала б без слідів. Брати «усе, що зібрав
// buildOrderFromProm» було б саме такою поведінкою.
const ОНОВЛЮВАНІ_ПОЛЯ = [
  'status',
  'promStatus',
  // ⚠️ Отримувач оновлюваний: покупець може змінити його в Prom, і ми мусимо
  // це побачити ДО того, як випишемо накладну. Порожній (null) теж
  // записується — отримувача справді прибрали, і ТТН має впасти на покупця.
  'promRecipient',
  'promPaymentStatus',
  'promPaymentName',
  // ⚠️ Обидва — у НЕ_ЗАТИРАТИ_ПОРОЖНІМ нижче. Вони визначають, яке
  // автоповідомлення піде покупцеві і в чий діалог; прохід, де Prom віддав
  // замовлення без payment_option (збій, часткова відповідь), не має права
  // обнулити вже відоме.
  'promPaymentOptionId',
  'promClientId',
  'promCommission',
  'promCommissionRefunded',
  'promProducts',
  'promDeclarationNumber',
  'promUnifiedStatus',
  'promFreeDelivery',
  'promPromotion',
  'deliveryType',
  'city',
  'warehouse',
  'total',
  'together',
  'comment',
  'firstName',
  'lastName',
  'email',
  'tel',
  'deliveredAt',
  'promRaw',
];

// Поля, які НЕ можна затирати порожнечею з Prom.
//
// ⚠️ Знайдено тестом, і це була б утрата грошей. Послідовність така: ми
// створюємо накладну в Пошті, зберігаємо номер у себе, віддаємо його в Prom
// через save_declaration_id — і одразу перечитуємо замовлення, щоб дзеркало
// не розійшлося. Але Prom у цій відповіді ще віддає declaration_number: null
// (він його застосовує не миттєво). Дзеркало слухняно записувало цей null
// поверх нашого номера — і накладна, за яку вже заплачено, зникала без сліду:
// ні в нас, ні в Prom її потім не знайти.
//
// Тому правило: порожнє значення з Prom НЕ перезаписує непорожнє наше. Якщо
// в Prom номер з'явиться (його виписали в кабінеті) — він приїде й запишеться
// як звичайно.
const НЕ_ЗАТИРАТИ_ПОРОЖНІМ = ['promDeclarationNumber', 'promPaymentOptionId', 'promClientId'];

function buildPromUpdate(promOrder) {
  const повний = buildOrderFromProm(promOrder);

  return ОНОВЛЮВАНІ_ПОЛЯ.reduce((acc, key) => {
    const значення = повний[key];

    // Ключа просто немає в $set — наявне значення лишається недоторканим.
    if (НЕ_ЗАТИРАТИ_ПОРОЖНІМ.includes(key) && !значення) {
      return acc;
    }

    acc[key] = значення;

    return acc;
  }, {});
}

module.exports = {
  PROM_BASE_URL,
  PROM_PAGE_LIMIT,
  PROM_PAYMENT,
  PROM_SOURCE,
  PROM_STATUS,
  PROM_STATUS_LABELS,
  getPromStatusLabel,
  PROM_ALLOWED_TRANSITIONS,
  isPromTransitionAllowed,
  PROM_UNIFIED_DELIVERED,
  PROM_PAYMENT_STATUS,
  PROM_PAID_STATUSES,
  promClient,
  promGet,
  promPost,
  fetchPromOrder,
  toPromDateTime,
  fetchPromOrdersPage,
  parsePromPrice,
  parsePromCommission,
  mapPromStatus,
  isImportablePromOrder,
  isPromPaymentConfirmed,
  PROM_CANCELLATION_REASONS,
  PROM_SETTABLE_STATUSES,
  PROM_FINAL_STATUSES,
  setPromOrderStatus,
  savePromDeclarationId,
  fetchPromCatalog,
  updatePromStock,
  PROM_STOCK_BATCH,
  buildOrderFromProm,
  buildPromUpdate,
  покупець,
  отримувач,
  ОНОВЛЮВАНІ_ПОЛЯ,
};
