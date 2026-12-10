// Агрегації для GET /api/adm/dashboard.
//
// Принцип: усе рахує MongoDB. У Node не приїжджає жодного сирого замовлення —
// лише готові числа й короткі списки. Інакше на кожне відкриття дашборду
// довелось би тягнути всю колекцію Order.
//
// Колекція невелика (тисячі документів), тож пайплайни свідомо прості й
// читабельні, без індексів під кожен блок.

const TIME_ZONE = 'Europe/Kyiv';
const DAY_MS = 24 * 60 * 60 * 1000;

// Замовлення, які не рахуються у виторг. Скасоване замовлення — це не продаж,
// і показувати його в revenue/середньому чеку означало б брехати власнику.
const { ORDER_STATUS, CARD_ONLINE, MONOPAY_PARTS } = require('./orderStatus');
const { ACQUIRING_STATUS } = require('./acquiring');
const { MONOPAY_STATE, MONOPAY_ACTIVE_SUB_STATES } = require('./monopay');
const {
  PROM_SOURCE,
  PROM_STATUS,
  PROM_PAYMENT_STATUS,
  PROM_PAID_STATUSES,
  PROM_UNIFIED_DELIVERED,
} = require('./prom');

const CANCELLED_STATUS = ORDER_STATUS.CANCELLED;

// ─── Періоди ───────────────────────────────────────────────────────────────

// Зміщення київського часу відносно UTC на конкретний момент (з урахуванням
// переходу на літній час). Render працює в UTC, а "сьогодні" для магазину —
// це київська доба, не UTC-доба.
function kyivOffsetMs(date) {
  const utc = new Date(date.toLocaleString('en-US', { timeZone: 'UTC' }));
  const kyiv = new Date(date.toLocaleString('en-US', { timeZone: TIME_ZONE }));

  return kyiv.getTime() - utc.getTime();
}

// Початок київської доби для переданого моменту, повернутий як UTC-Date.
function startOfKyivDay(date) {
  const offset = kyivOffsetMs(date);
  const shifted = new Date(date.getTime() + offset);
  shifted.setUTCHours(0, 0, 0, 0);

  return new Date(shifted.getTime() - offset);
}

// Рік і місяць у київському поясі.
function kyivMonthParts(date) {
  const shifted = new Date(date.getTime() + kyivOffsetMs(date));

  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() };
}

// Початок київського місяця як UTC-Date. Date.UTC сам нормалізує вихід за межі
// року, тож month = -1 чи 12 дає грудень попереднього / січень наступного.
//
// Зсув рахується двічі: спершу орієнтовний за наївною датою, потім уточнений
// уже за отриманим моментом — між серединою місяця і його першим числом може
// пролягати перехід на літній час, і одноразовий розрахунок давав би зсув на
// годину.
function startOfKyivMonth(year, month) {
  const naive = Date.UTC(year, month, 1, 0, 0, 0, 0);
  const approx = new Date(naive - kyivOffsetMs(new Date(naive)));

  return new Date(naive - kyivOffsetMs(approx));
}

// Розбирає параметр month у форматі YYYY-MM. Повертає null, якщо формат чи
// значення некоректні — контролер відповість 400, а не тихо покаже не той місяць.
function parseMonthParam(raw) {
  if (!raw) {
    return null;
  }

  const match = /^(\d{4})-(\d{2})$/.exec(String(raw));

  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]) - 1;

  if (month < 0 || month > 11 || year < 2000 || year > 2100) {
    return null;
  }

  return { year, month };
}

// Повертає {from, to} поточного періоду і {from, to} попереднього такої ж
// тривалості — саме з ним порівнюються картки пульсу.
function resolvePeriod(period, fromRaw, toRaw, monthRaw) {
  const now = new Date();
  let from;
  let to = now;
  let shiftDays;

  switch (period) {
    case 'today':
      from = startOfKyivDay(now);
      shiftDays = 1;
      break;
    case 'week':
      from = new Date(startOfKyivDay(now).getTime() - 6 * DAY_MS);
      shiftDays = 7;
      break;
    case 'custom': {
      const parsedFrom = new Date(fromRaw);
      const parsedTo = new Date(toRaw);

      if (Number.isNaN(parsedFrom.getTime()) || Number.isNaN(parsedTo.getTime())) {
        return null;
      }

      from = startOfKyivDay(parsedFrom);
      // to включно: беремо початок наступної доби після вказаної.
      to = new Date(startOfKyivDay(parsedTo).getTime() + DAY_MS);
      shiftDays = Math.max(1, Math.round((to.getTime() - from.getTime()) / DAY_MS));
      break;
    }
    case 'month':
    default: {
      // Календарний місяць, а не ковзні 30 днів: власник мислить місяцями
      // («скільки було в липні»), і межа, що повзе разом із сьогоднішньою
      // датою, робить сусідні відкриття дашборду непорівнюваними.
      //
      // Без параметра — поточний місяць; із month=YYYY-MM — будь-який інший.
      const explicit = parseMonthParam(monthRaw);

      if (monthRaw && !explicit) {
        return null;
      }

      const parts = explicit || kyivMonthParts(now);
      from = startOfKyivMonth(parts.year, parts.month);
      const nextMonth = startOfKyivMonth(parts.year, parts.month + 1);
      // Поточний місяць ще не скінчився — обрізаємо по «зараз».
      to = new Date(Math.min(now.getTime(), nextMonth.getTime()));

      const previousStart = startOfKyivMonth(parts.year, parts.month - 1);

      // Місяць ще триває, якщо «зараз» не дійшло до його кінця.
      const триває = now.getTime() < nextMonth.getTime();

      // Незавершений місяць порівнюємо з ТАКОЮ САМОЮ його частиною в
      // попередньому: 7 днів вересня проти повного серпня показували б обвал
      // на 70%, якого немає.
      //
      // ⚠️ Для завершеного місяця це ОКРЕМА гілка, а не те саме обрізання.
      // Обрізання міряє попередній місяць тривалістю поточного, а місяці
      // різної довжини: листопад (30 днів) відрізав жовтню 31-ше число, а
      // лютий відрізав січню аж три дні. База виходила заниженою, і зростання
      // на дашборді — завищеним.
      const previousTo = триває
        ? new Date(
            Math.min(
              from.getTime(),
              previousStart.getTime() + (to.getTime() - from.getTime())
            )
          )
        : from;

      return {
        from,
        to,
        previous: {
          from: previousStart,
          // Кінець попереднього місяця — це початок поточного: межа одна й та
          // сама, тож жодна доба не губиться й не рахується двічі.
          to: previousTo,
        },
      };
    }
  }

  // Попередній період зсуваємо на ЦІЛУ кількість діб, а не на тривалість
  // вікна. Для "сьогодні" це дає вчора до тієї ж години — те порівняння, якого
  // очікує людина. Зсув на тривалість (16 год) натомість зіставляв би ранок
  // сьогодні з вечором учора, і числа стрибали б залежно від часу відкриття.
  const shiftMs = shiftDays * DAY_MS;

  return {
    from,
    to,
    previous: {
      from: new Date(from.getTime() - shiftMs),
      to: new Date(to.getTime() - shiftMs),
    },
  };
}

// ─── Дрібні утиліти ────────────────────────────────────────────────────────

// Відсоток зміни до попереднього періоду. null (а не 0) означає "нема з чим
// порівнювати" — фронт має показати прочерк, а не «+0%», бо це різні речі.
function percentChange(current, previous) {
  if (!previous) {
    return current ? null : 0;
  }

  return Math.round(((current - previous) / previous) * 100);
}

// Ключ клієнта: email, а якщо його немає — телефон. Окремої колекції клієнтів
// для замовлень немає (гості оформлюють без реєстрації), тож групуємо по тому,
// що реально є в замовленні.
const CUSTOMER_KEY = {
  $toLower: {
    $trim: { chars: ' ', input: { $ifNull: ['$email', { $ifNull: ['$tel', ''] }] } },
  },
};

// Сума позиції кошика. cartItems не має схеми — ні Joi, ні Mongoose не
// описують форму товару, — тому будь-яке поле може бути відсутнім або
// рядком (price у типах фронту прямо оголошений як number | string).
// Звідси $convert з onError/onNull: одне зіпсоване легасі-значення інакше
// поклало б увесь дашборд, а не одну позицію.
const toNumber = value => ({ $convert: { input: value, to: 'double', onError: 0, onNull: 0 } });

// Шлях передається параметром, бо та сама сума потрібна двічі: для позиції
// після $unwind ('$cartItems') і для кожного елемента всередині $map ('$$item').
const itemSum = path => ({
  $let: {
    vars: {
      total: toNumber(`${path}.totalPrice`),
      fallback: {
        $multiply: [toNumber(`${path}.price`), toNumber({ $ifNull: [`${path}.quantityOrdered`, 1] })],
      },
    },
    in: { $cond: [{ $gt: ['$$total', 0] }, '$$total', '$$fallback'] },
  },
});

const ITEM_SUM = itemSum('$cartItems');

// Статуси, у яких гроші вже в магазині. Далі по конвеєру платіж сам по собі
// не зникає, тож «Відправлено» і «Доставлено» теж рахуються оплаченими.
const PAID_STATUSES = [
  ORDER_STATUS.PAID,
  ORDER_STATUS.SHIPPED,
  ORDER_STATUS.DELIVERED,
];

// Чи дійшли гроші до магазину.
//
// ⚠️ Навіщо взагалі. Платіжний шлюз СВІДОМО не чіпає робочий статус замовлення
// (controllers/acquiring.js, applyStatusToOrder) — його веде менеджер. Тому
// невдала розстрочка лишається в статусі «Нове»: не скасована, а отже для
// фільтра «все, крім скасованого» була повноцінним виторгом. Власник бачив у
// виторзі гроші, яких не отримував.
//
// ⚠️ Ознака оплати в кожного способу своя, і вигадувати її тут не можна:
// картка живе в `acquiringStatus`, розстрочка — у `monopayState`/
// `monopaySubState`, а накладений платіж і рахунок шлюзу не мають узагалі.
// Значення взяті з тих самих станів, за якими адмінка малює бейдж оплати
// (utils/helpers/payment.ts) — другий словник розійшовся б із нею, як колись
// розійшлися статуси Нової Пошти.
//
// ⚠️ Робочий статус лишається РІВНОПРАВНОЮ ознакою поряд зі шлюзом, а не
// запасною. Інакше з виторгу випали б замовлення, оплачені до появи
// еквайрингу (`acquiringStatus` у них порожній), і ті, де менеджер підтвердив
// оплату іншим шляхом. Крок уперед по статусу адмінка й так закриває, поки
// банк не підтвердив (getAdvanceLockReason), тож підтверджений статус — це
// рішення людини, а не випадковість.
//
// ⚠️ `hold` (кошти лише заблоковані) і `reversed` (оплату повернено) за
// оплату не рахуються: у першому випадку гроші ще не списані, у другому —
// уже повернені.
const CONFIRMED_PAYMENT = {
  $or: [
    { status: { $in: PAID_STATUSES } },
    { payment: CARD_ONLINE, acquiringStatus: ACQUIRING_STATUS.SUCCESS },
    { payment: MONOPAY_PARTS, monopayState: MONOPAY_STATE.SUCCESS },
    { payment: MONOPAY_PARTS, monopaySubState: { $in: MONOPAY_ACTIVE_SUB_STATES } },
  ],
};

// ⚠️ ТІЛЬКИ САЙТОВІ ЗАМОВЛЕННЯ. Додається В КОЖНУ точку входу цього файлу, і
// це не перестороги заради: замовлення з Prom лежать у тій самій колекції
// Order, тож будь-яка агрегація без цієї умови почала б рахувати їх разом із
// сайтовими — тихо, без помилки, просто іншими числами.
//
// ⚠️ Це НЕ означає «дашборд про сайт». Пульс (виторг, замовлення,
// середній чек) складається з обох каналів у sumChannels, а графік «Виторг
// по днях» рахується по обох одразу (allChannelsRevenueMatch). Сайтовими
// лишаються рівно ті зрізи, яких у Prom немає або які в нього інші:
// категорії (його товари з нашим каталогом не зіставлені), способи оплати,
// нові/повторні клієнти, час обробки — і картка каналу «Сайт», яка на те й
// сайтова.
//
// ⚠️ `$ne: 'prom'`, а НЕ `source: 'site'`. Поле source з'явилось разом з
// Prom, і в усіх замовлень, створених раніше, його немає взагалі — точна
// рівність відсікла б усю історію магазину.
const SITE_ONLY = { source: { $ne: 'prom' } };

// Замовлення періоду, які рахуються ГРОШИМА: виторг, середній чек, виторг по
// категоріях, по днях, по способах оплати, суми топ-клієнтів.
const revenueMatch = (from, to) => ({
  createdAt: { $gte: from, $lt: to },
  status: { $ne: CANCELLED_STATUS },
  ...SITE_ONLY,
  ...CONFIRMED_PAYMENT,
});

// Замовлення періоду, які рахуються ШТУКАМИ. Тут потрібні всі, крім
// скасованих: картка «Замовлень» відповідає на питання «скільки замовлень
// прийшло», і неоплачене замовлення — теж звернення, яке магазин обробляв.
const ordersMatch = (from, to) => ({
  createdAt: { $gte: from, $lt: to },
  status: { $ne: CANCELLED_STATUS },
  ...SITE_ONLY,
});

// ─── Пульс ─────────────────────────────────────────────────────────────────

async function aggregateTotals(Order, from, to) {
  // ⚠️ Два окремих рахунки, бо бази різні: гроші — з підтверджених оплат,
  // кількість — з усіх незаскасованих.
  const [[paidRow], [ordersRow]] = await Promise.all([
    Order.aggregate([
      { $match: revenueMatch(from, to) },
      {
        $group: {
          _id: null,
          revenue: { $sum: toNumber('$together') },
          count: { $sum: 1 },
        },
      },
    ]),
    Order.aggregate([
      { $match: ordersMatch(from, to) },
      { $group: { _id: null, count: { $sum: 1 } } },
    ]),
  ]);

  const revenue = paidRow ? paidRow.revenue : 0;
  const paidOrdersCount = paidRow ? paidRow.count : 0;
  const ordersCount = ordersRow ? ordersRow.count : 0;

  return {
    revenue,
    ordersCount,
    // Скільки замовлень дало цей виторг. Їде на фронт, щоб середній чек не
    // виглядав помилкою: ділити показану кількість замовлень на показаний
    // виторг більше не можна — бази різні, і підпис на картці це пояснює.
    paidOrdersCount,
    // ⚠️ Середній чек рахується по ОПЛАЧЕНИХ, а не по всіх: інакше
    // підтверджені гроші ділились би на кількість, яка включає неоплачені,
    // і показник був би занижений рівно на долю неоплачених.
    avgCheck: paidOrdersCount ? Math.round(revenue / paidOrdersCount) : 0,
  };
}

// ─── Канал Prom ────────────────────────────────────────────────────────────

// Чи дійшли гроші в замовленні з Prom. Те саме правило, що в helpers/prom.js
// → isPromPaymentConfirmed, перекладене мовою Mongo.
//
// ⚠️ Правило живе у двох місцях, і це свідомо: у JS воно потрібне НА ВХОДІ
// (вирішити, що писати в базу), у Mongo — НА ВИХОДІ, бо весь цей файл рахує
// в базі й не тягне замовлення в Node. Два формулювання одного правила — це
// ризик, що вони розійдуться, тому обидва прогоняються одним тестом на тих
// самих даних.
//
// ⚠️ Ознака оплати — promPaymentStatus, а НЕ статус. На живих даних є
// замовлення «Доставлено» зі станом `unpaid`: статус у Prom веде менеджер, а
// стан оплати — платіжка. Рахувати за статусом означало б показати власнику
// гроші, яких він не отримав, — рівно той баг, який ми вже виправили в
// CONFIRMED_PAYMENT для сайту.
const PROM_CONFIRMED_PAYMENT = {
  $or: [
    // Онлайнові способи Prom (evopay — «Пром-оплата», rpay_parts —
    // розстрочка): вирішує виключно стан платіжки.
    { promPaymentStatus: PROM_PAYMENT_STATUS.PAID_OUT },
    // Офлайнові («Оплата на счет», «Наложенный платеж») стану не мають
    // узагалі, і єдина доступна ознака — статус.
    // ⚠️ `null` у Mongo збігається і з ВІДСУТНІМ полем — саме те, що тут
    // потрібно: у частини записів поля може не бути.
    { promPaymentStatus: null, promStatus: { $in: PROM_PAID_STATUSES } },
  ],
};

// ⚠️ Скасоване не є виторгом НІКОЛИ, навіть якщо платіжка встигла показати
// paid_out. Тому status перевіряється окремо, ПОРУЧ із ознакою оплати, а не
// замість неї — так само, як у сайтовому revenueMatch.
const promRevenueMatch = (from, to) => ({
  source: PROM_SOURCE,
  createdAt: { $gte: from, $lt: to },
  status: { $ne: CANCELLED_STATUS },
  ...PROM_CONFIRMED_PAYMENT,
});

// Замовлення Prom ШТУКАМИ: усі, крім скасованих, — та сама основа, що й у
// сайтовій картці «Замовлень».
const promOrdersMatch = (from, to) => ({
  source: PROM_SOURCE,
  createdAt: { $gte: from, $lt: to },
  status: { $ne: CANCELLED_STATUS },
});

// Канал Prom за період: виторг, комісія Prom і чистий дохід.
//
// ⚠️ Комісія рахується по ТОМУ Ж набору, що й виторг. Інакше чистий дохід
// вийшов би різницею двох різних вибірок: комісія за скасовані замовлення
// з'їдала б гроші, яких у виторзі немає.
//
// ⚠️ Повернену комісію (`promCommissionRefunded`) не віднімаємо — Prom її вже
// віддав. У живих даних прапорець стоїть рівно у скасованих (91 із 91), тож
// у виторг вони й так не входять; умова тут — на випадок, коли Prom поставить
// його деінде.
async function aggregatePromChannel(Order, from, to) {
  const [[revenueRow], [countRow]] = await Promise.all([
    Order.aggregate([
      { $match: promRevenueMatch(from, to) },
      {
        $group: {
          _id: null,
          revenue: { $sum: toNumber('$together') },
          commission: {
            $sum: {
              $cond: [
                { $eq: ['$promCommissionRefunded', true] },
                0,
                toNumber('$promCommission'),
              ],
            },
          },
          count: { $sum: 1 },
        },
      },
    ]),
    Order.aggregate([
      { $match: promOrdersMatch(from, to) },
      { $group: { _id: null, count: { $sum: 1 } } },
    ]),
  ]);

  const revenue = revenueRow ? revenueRow.revenue : 0;
  const commission = revenueRow ? Math.round(revenueRow.commission) : 0;
  const paidOrdersCount = revenueRow ? revenueRow.count : 0;

  return {
    revenue,
    ordersCount: countRow ? countRow.count : 0,
    paidOrdersCount,
    commission,
    // Те, що магазин справді залишає собі з каналу.
    netRevenue: revenue - commission,
    avgCheck: paidOrdersCount ? Math.round(revenue / paidOrdersCount) : 0,
  };
}

// ─── Усі площадки разом ────────────────────────────────────────

// Пульс дашборду (виторг, замовлення, середній чек) — ПО ВСІХ КАНАЛАХ разом.
// Розбивка по площадках лишається нижче, у картках каналів.
//
// ⚠️ Складаємо ГОТОВІ числа, а не робимо третій запит у базу: картки
// каналів беруть ті самі `totals` і `promChannel`, тож окремий запит на те
// саме рано чи пізно розійшовся б із ними — власник бачив би вгорі одне, а в
// розбивці інше, без жодного способу зрозуміти, яке з них правильне.
//
// ⚠️ Середній чек рахується ЗАНОВО із сум, а не як середнє двох
// середніх: канали різні за обсягом, і середнє середніх дало б число, якого
// немає в жодному замовленні.
function sumChannels(site, prom) {
  const revenue = site.revenue + prom.revenue;
  const paidOrdersCount = site.paidOrdersCount + prom.paidOrdersCount;

  return {
    revenue,
    ordersCount: site.ordersCount + prom.ordersCount,
    paidOrdersCount,
    avgCheck: paidOrdersCount ? Math.round(revenue / paidOrdersCount) : 0,
  };
}

// Гроші БУДЬ-ЯКОГО каналу за період — для графіка «Виторг по днях», який
// стоїть під карткою виторгу й мусить складатись у те саме число.
//
// ⚠️ Це не «те саме з іншим source»: ознака оплати в кожного каналу
// своя (у сайту — шлюз і робочий статус, у Prom — стан платіжки), тож це
// об'єднання двох ПОВНИХ умов. Пласкою однією умовою їх не злити: поля
// `promPaymentStatus` у сайтового замовлення немає взагалі, і навпаки.
const allChannelsRevenueMatch = (from, to) => ({
  createdAt: { $gte: from, $lt: to },
  status: { $ne: CANCELLED_STATUS },
  $or: [
    { ...SITE_ONLY, ...CONFIRMED_PAYMENT },
    { source: PROM_SOURCE, ...PROM_CONFIRMED_PAYMENT },
  ],
});

// Середній час обробки. Період міряємо по ДАТІ ДОСТАВКИ, а не створення:
// показник відповідає на питання «як швидко ми віддаємо замовлення зараз».
// Замовлення без deliveredAt (доставлені до появи поля) не враховуються.
async function aggregateProcessingTime(Order, from, to) {
  const [row] = await Order.aggregate([
    { $match: { ...SITE_ONLY, deliveredAt: { $ne: null, $gte: from, $lt: to } } },
    {
      $group: {
        _id: null,
        avgMs: { $avg: { $subtract: ['$deliveredAt', '$createdAt'] } },
        count: { $sum: 1 },
      },
    },
  ]);

  if (!row || !row.count) {
    return { hours: null, count: 0 };
  }

  return { hours: Math.round((row.avgMs / (60 * 60 * 1000)) * 10) / 10, count: row.count };
}

// ─── Тривоги ───────────────────────────────────────────────────────────────

// Замовлення вважається застряглим, якщо провисіло в «Нове» довше доби.
// Було три дні — на практиці це надто пізно: клієнт устигає передумати.
const STUCK_AFTER_HOURS = 24;
// Онлайн-оплату не позначаємо проблемною одразу: клієнт може бути на сторінці
// банку просто зараз.
const UNPAID_AFTER_HOURS = 2;

async function aggregateStuckOrders(Order) {
  const threshold = new Date(Date.now() - STUCK_AFTER_HOURS * 60 * 60 * 1000);

  return Order.aggregate([
    { $match: { ...SITE_ONLY, status: ORDER_STATUS.NEW, createdAt: { $lt: threshold } } },
    { $sort: { createdAt: 1 } },
    { $limit: 20 },
    {
      $project: {
        _id: 1,
        numberOfOrder: 1,
        customer: { $concat: [{ $ifNull: ['$lastName', ''] }, ' ', { $ifNull: ['$firstName', ''] }] },
        together: 1,
        createdAt: 1,
        daysWaiting: {
          $floor: { $divide: [{ $subtract: ['$$NOW', '$createdAt'] }, DAY_MS] },
        },
        // З добовим порогом самих лише днів мало: 25 і 47 годин обидва
        // показувались би як «1 день». Години дають UI змогу написати точніше.
        hoursWaiting: {
          $floor: {
            $divide: [{ $subtract: ['$$NOW', '$createdAt'] }, 60 * 60 * 1000],
          },
        },
      },
    },
  ]);
}

// Замовлення Prom, яке стоїть без руху.
//
// ⚠️ Окрема агрегація, а не SITE_ONLY навиворіт, і причини дві.
//
// По-перше, «застрягло» в Prom — це ДВА стани, а не один: `pending` (його ще
// не підтвердили) і `received` (підтвердили й забули). Наш `status` обидва
// зводить у «Нове», тож по ньому їх не відрізнити.
//
// По-друге, є випадок, де доби чекати не можна взагалі: Пошта вже ВРУЧИЛА
// посилку, а в Prom замовлення досі «Принят». За Пром-оплатою від цього
// статусу залежить зарахування грошей продавцю, тобто тиша тут коштує
// грошей — і саме так три замовлення простояли, поки їх не знайшли руками.
async function aggregatePromStuck(Order) {
  const threshold = new Date(Date.now() - STUCK_AFTER_HOURS * 60 * 60 * 1000);

  return Order.aggregate([
    {
      $match: {
        source: PROM_SOURCE,
        promStatus: { $in: [PROM_STATUS.PENDING, PROM_STATUS.RECEIVED] },
        $or: [
          // Вручене Поштою потрапляє сюди ОДРАЗУ, без порогу.
          { promUnifiedStatus: PROM_UNIFIED_DELIVERED },
          { createdAt: { $lt: threshold } },
        ],
      },
    },
    // ⚠️ Прапорець рахуємо ДО $sort: за полем, якого ще немає, не посортувати.
    {
      $addFields: {
        npDelivered: { $eq: ['$promUnifiedStatus', PROM_UNIFIED_DELIVERED] },
      },
    },
    // Вручене Поштою — вгору, далі найдовше мовчазні.
    { $sort: { npDelivered: -1, createdAt: 1 } },
    { $limit: 20 },
    {
      $project: {
        _id: 1,
        numberOfOrder: 1,
        customer: { $concat: [{ $ifNull: ['$lastName', ''] }, ' ', { $ifNull: ['$firstName', ''] }] },
        together: 1,
        createdAt: 1,
        // Сирий ключ, а не підпис: словник лінійки живе в адмінці, і два
        // словники розійшлися б на першій правці.
        promStatus: 1,
        npDelivered: 1,
        // Ті самі два поля, що в сайтових застряглих: картка тривоги спільна,
        // і підпис очікування в ній один.
        daysWaiting: {
          $floor: { $divide: [{ $subtract: ['$$NOW', '$createdAt'] }, DAY_MS] },
        },
        hoursWaiting: {
          $floor: {
            $divide: [{ $subtract: ['$$NOW', '$createdAt'] }, 60 * 60 * 1000],
          },
        },
      },
    },
  ]);
}

// Неоплачені онлайн-замовлення: рахунок створено, але success так і не настав.
async function aggregateUnpaidOnline(Order) {
  const threshold = new Date(Date.now() - UNPAID_AFTER_HOURS * 60 * 60 * 1000);

  return Order.aggregate([
    {
      $match: {
        ...SITE_ONLY,
        payment: 'card_online',
        status: { $ne: CANCELLED_STATUS },
        createdAt: { $lt: threshold },
        acquiringStatus: { $nin: ['success', null] },
      },
    },
    { $sort: { createdAt: -1 } },
    { $limit: 20 },
    {
      $project: {
        _id: 1,
        numberOfOrder: 1,
        customer: { $concat: [{ $ifNull: ['$lastName', ''] }, ' ', { $ifNull: ['$firstName', ''] }] },
        together: 1,
        acquiringStatus: 1,
        acquiringFailureReason: 1,
        createdAt: 1,
      },
    },
  ]);
}

// Товари, що закінчуються. quantity === 0 свідомо не показуємо: вони вже
// закінчились, це інша задача (закупівля), а не сигнал «встигни докупити».
// Збірки лежать в окремій колекції, але для власника це той самий склад.
async function aggregateLowStock(Product, ProductZbirky) {
  const match = { quantity: { $gt: 0, $lt: 5 } };
  const project = { _id: 1, codeOfGood: 1, name: 1, quantity: 1, category: 1 };

  const [products, assemblies] = await Promise.all([
    Product.find(match, project).sort({ quantity: 1 }).limit(20).lean(),
    ProductZbirky.find(match, project).sort({ quantity: 1 }).limit(20).lean(),
  ]);

  return [...products, ...assemblies]
    .sort((a, b) => a.quantity - b.quantity)
    .slice(0, 20);
}

// ─── Замовлення в роботі ───────────────────────────────────────────────────

// «В роботі» тепер визначається від протилежного: усе, що НЕ доставлене й НЕ
// скасоване. Перелік проміжних статусів залежить від способу оплати й з часом
// змінюватиметься — білий список довелося б правити при кожній такій зміні,
// і блок мовчки переставав би показувати частину замовлень.
// ⚠️ ЄДИНИЙ блок дашборду БЕЗ SITE_ONLY — і це свідомо.
//
// Решта одинадцяти агрегацій цього файлу лишаються сайтовими: грошові числа
// власник вирішив тримати окремо по каналах. Але «Замовлення в роботі» — не
// звіт, а СПИСОК РОБОТИ. Відколи менеджер обробляє замовлення Prom у нашій
// адмінці, ховати їх звідси означає, що єдине місце «що треба зробити
// сьогодні» показує половину роботи. Саме так три вручені замовлення Prom
// простояли в «Принят», поки їх не знайшли вручну.
async function aggregateOrdersInWork(Order, limit = 15) {
  return Order.aggregate([
    { $match: { status: { $nin: [ORDER_STATUS.DELIVERED, ORDER_STATUS.CANCELLED] } } },
    { $sort: { createdAt: -1 } },
    { $limit: limit },
    {
      $project: {
        _id: 1,
        numberOfOrder: 1,
        customer: { $concat: [{ $ifNull: ['$lastName', ''] }, ' ', { $ifNull: ['$firstName', ''] }] },
        together: 1,
        payment: 1,
        status: 1,
        createdAt: 1,
        acquiringStatus: 1,
        // Причина відмови потрібна вже тут: без неї бейдж у списку показував
        // би «Оплата не пройшла: причина невідома» при відомій причині.
        acquiringFailureReason: 1,
        monopayState: 1,
        monopaySubState: 1,
        // Назва товару в рядку дашборду. Беремо ПЕРШУ позицію й окремо
        // кількість позицій: у списку замовлень уже той самий підхід, і
        // повний склад однаково відкривається в картці, куди веде клік.
        //
        // $arrayElemAt, а не $first: $first як оператор масиву з'явився лише в
        // MongoDB 4.4, і на старішому сервері агрегація впала б цілком —
        // разом з усім дашбордом, бо блоки рахуються одним Promise.all.
        // ⚠️ Назву й кількість беремо з ТОГО масиву, який у цього каналу
        // непорожній: у сайтових це cartItems, у Prom — promProducts
        // (кошик там порожній, бо зіставлення товарів Prom з нашим каталогом
        // не існує). Без цього рядок Prom показував би порожню назву й «0».
        firstItemName: {
          $ifNull: [
            { $arrayElemAt: ['$cartItems.name', 0] },
            { $arrayElemAt: ['$promProducts.name', 0] },
          ],
        },
        itemsCount: {
          $cond: [
            { $gt: [{ $size: { $ifNull: ['$cartItems', []] } }, 0] },
            { $size: { $ifNull: ['$cartItems', []] } },
            { $size: { $ifNull: ['$promProducts', []] } },
          ],
        },
        // Канал і назва способу оплати Prom: у рядку треба показати бейдж і
        // зрозумілу оплату («Пром-оплата»), а не наш службовий слаг 'prom'.
        source: 1,
        promPaymentName: 1,
        // ⚠️ Стан платіжки Prom. Без нього рядок показував «Без статусу
        // оплати» навіть для paid_out: бейдж оплати рахується зі стану, а
        // стану в проєкції не було — тобто оплачене замовлення виглядало як
        // неоплачене рівно там, де менеджер вирішує, чим зайнятись.
        promPaymentStatus: 1,
        // ⚠️ Статус Prom обов'язковий саме тут. Рядок цього блоку підписаний
        // лінійкою Prom, а `status` для нього — грубе дзеркало: без цього
        // поля прийняте замовлення показувалось би в роботі як «Нове».
        promStatus: 1,
      },
    },
  ]);
}

// ─── Клієнти ───────────────────────────────────────────────────────────────

const WHOLESALE_MIN_ORDERS = 3;
const WHOLESALE_MIN_SUM = 50000;
const WHOLESALE_WINDOW_DAYS = 30;

// Профілі клієнтів-оптовиків.
//
// ⚠️ Оптовість — статус, який заробляється ОДИН РАЗ і більше не втрачається:
// клієнт є оптовиком, якщо ХОЧ КОЛИСЬ мав >3 замовлень і >50 000 ₴ у межах
// будь-якого 30-денного вікна. Раніше статус перераховувався у вікні перед
// останнім замовленням, і це давало систематично хибний результат: перед тим,
// як зникнути, клієнт майже завжди зменшує темп, тож в останньому вікні
// порогу вже не було — і найцінніші «зниклі оптовики» просто не потрапляли
// у вибірку.
//
// Вікна будуються від кожного замовлення вперед на 30 днів. Замовлень на
// одного клієнта — десятки, тож квадратична перевірка тут безпечна.
async function aggregateWholesaleCustomers(Order, from, to) {
  const rows = await Order.aggregate([
    { $match: { ...SITE_ONLY, status: { $ne: CANCELLED_STATUS } } },
    {
      $group: {
        _id: CUSTOMER_KEY,
        orders: { $push: { createdAt: '$createdAt', together: toNumber('$together') } },
        lastOrderAt: { $max: '$createdAt' },
        firstName: { $last: '$firstName' },
        lastName: { $last: '$lastName' },
        email: { $last: '$email' },
        tel: { $last: '$tel' },
      },
    },
    { $match: { _id: { $ne: '' } } },
    {
      $addFields: {
        qualifyingWindows: {
          $filter: {
            input: {
              $map: {
                input: '$orders',
                as: 'anchor',
                in: {
                  $let: {
                    vars: {
                      window: {
                        $filter: {
                          input: '$orders',
                          as: 'order',
                          cond: {
                            $and: [
                              { $gte: ['$$order.createdAt', '$$anchor.createdAt'] },
                              {
                                $lt: [
                                  '$$order.createdAt',
                                  {
                                    $add: [
                                      '$$anchor.createdAt',
                                      WHOLESALE_WINDOW_DAYS * DAY_MS,
                                    ],
                                  },
                                ],
                              },
                            ],
                          },
                        },
                      },
                    },
                    in: {
                      count: { $size: '$$window' },
                      sum: { $sum: '$$window.together' },
                    },
                  },
                },
              },
            },
            as: 'window',
            cond: {
              $and: [
                { $gt: ['$$window.count', WHOLESALE_MIN_ORDERS] },
                { $gt: ['$$window.sum', WHOLESALE_MIN_SUM] },
              ],
            },
          },
        },
        // Замовлення всередині вибраного періоду — потрібні, щоб зрозуміти,
        // чи клієнт мовчав саме в цьому періоді.
        ordersInPeriod: {
          $filter: {
            input: '$orders',
            as: 'order',
            cond: {
              $and: [
                { $gte: ['$$order.createdAt', from] },
                { $lt: ['$$order.createdAt', to] },
              ],
            },
          },
        },
        // Усе, що було ДО кінця періоду. Потрібне, щоб рахувати мовчання
        // станом на кінець періоду, а не на сьогодні: у виборі за липень
        // важливо, скільки клієнт мовчав ТОДІ, а не скільки минуло відтоді.
        ordersBeforePeriodEnd: {
          $filter: {
            input: '$orders',
            as: 'order',
            cond: { $lt: ['$$order.createdAt', to] },
          },
        },
      },
    },
    { $match: { 'qualifyingWindows.0': { $exists: true } } },
    {
      $addFields: {
        lastOrderBeforePeriodEnd: { $max: '$ordersBeforePeriodEnd.createdAt' },
      },
    },
    {
      $project: {
        _id: 1,
        firstName: 1,
        lastName: 1,
        email: 1,
        tel: 1,
        lastOrderAt: 1,
        lastOrderBeforePeriodEnd: 1,
        ordersInPeriodCount: { $size: '$ordersInPeriod' },
        totalSum: { $sum: '$orders.together' },
        ordersCount: { $size: '$orders' },
        daysSilentAtPeriodEnd: {
          $cond: [
            { $ifNull: ['$lastOrderBeforePeriodEnd', false] },
            {
              $floor: {
                $divide: [
                  { $subtract: [to, '$lastOrderBeforePeriodEnd'] },
                  DAY_MS,
                ],
              },
            },
            null,
          ],
        },
      },
    },
  ]);

  return rows;
}

// Оптовики, які мовчали у ВИБРАНОМУ періоді.
//
// Прив'язка до періоду — свідома: розділ мусить відповідати на питання «хто з
// оптовиків нічого не купив за цей місяць», і тому реагувати на фільтр угорі.
// Жорсткого вікна «20–60 днів» більше немає: воно ховало саме тих, хто зник
// давно, хоча це найсильніший сигнал зателефонувати. Давність показуємо
// числом, щоб було видно різницю між «місяць тому» і «рік тому».
function selectInactiveWholesale(customers, limit = 10) {
  return customers
    .filter(
      customer =>
        // Жодного замовлення в періоді — і при цьому клієнт існував ДО його
        // кінця. Перевірка на lastOrderAt < from була б помилкою: клієнт, який
        // мовчав у липні, але повернувся в серпні, у вибірці за липень має
        // бути — саме тоді він і зникав.
        customer.ordersInPeriodCount === 0 && customer.lastOrderBeforePeriodEnd
    )
    .sort((a, b) => b.daysSilentAtPeriodEnd - a.daysSilentAtPeriodEnd)
    .slice(0, limit)
    .map(customer => ({
      key: customer._id,
      name: `${customer.lastName || ''} ${customer.firstName || ''}`.trim(),
      email: customer.email,
      tel: customer.tel,
      daysSilent: customer.daysSilentAtPeriodEnd,
      lastOrderAt: customer.lastOrderBeforePeriodEnd,
      totalSum: customer.totalSum,
      ordersCount: customer.ordersCount,
    }));
}

async function aggregateTopCustomers(Order, from, to, wholesaleKeys, limit = 8) {
  const rows = await Order.aggregate([
    { $match: revenueMatch(from, to) },
    {
      $group: {
        _id: CUSTOMER_KEY,
        totalSum: { $sum: toNumber('$together') },
        ordersCount: { $sum: 1 },
        firstName: { $last: '$firstName' },
        lastName: { $last: '$lastName' },
        email: { $last: '$email' },
        tel: { $last: '$tel' },
      },
    },
    { $match: { _id: { $ne: '' } } },
    // ⚠️ І тут: при рівних сумах на межі limit склад списку інакше
    // мінявся б від запиту до запиту.
    { $sort: { totalSum: -1, _id: 1 } },
    { $limit: limit },
  ]);

  return rows.map(row => ({
    key: row._id,
    name: `${row.lastName || ''} ${row.firstName || ''}`.trim(),
    email: row.email,
    tel: row.tel,
    totalSum: row.totalSum,
    ordersCount: row.ordersCount,
    isWholesale: wholesaleKeys.has(row._id),
  }));
}

// Нові (перше в житті замовлення потрапило в цей період) проти повторних.
async function aggregateNewVsReturning(Order, from, to) {
  const rows = await Order.aggregate([
    { $match: { ...SITE_ONLY, status: { $ne: CANCELLED_STATUS } } },
    {
      $group: {
        _id: CUSTOMER_KEY,
        firstOrderAt: { $min: '$createdAt' },
        inPeriod: {
          $sum: { $cond: [{ $and: [{ $gte: ['$createdAt', from] }, { $lt: ['$createdAt', to] }] }, 1, 0] },
        },
      },
    },
    { $match: { _id: { $ne: '' }, inPeriod: { $gt: 0 } } },
    {
      $group: {
        _id: null,
        newCustomers: { $sum: { $cond: [{ $gte: ['$firstOrderAt', from] }, 1, 0] } },
        returningCustomers: { $sum: { $cond: [{ $lt: ['$firstOrderAt', from] }, 1, 0] } },
      },
    },
  ]);

  const row = rows[0] || {};

  return {
    newCustomers: row.newCustomers || 0,
    returningCustomers: row.returningCustomers || 0,
  };
}

// ─── Аналітика ─────────────────────────────────────────────────────────────

// Виторг за категоріями. cartItems зберігає ВЕСЬ документ товару, тож category
// лежить прямо в позиції — джойн до Product не потрібен.
//
// ⚠️ Знижка (промокод і ручна) живе на РІВНІ ЗАМОВЛЕННЯ, а не позиції:
// `together` = сума позицій − discountValue. Тому проста сума позицій дає
// валовий виторг і не сходиться з числом у «Пульсі». На реальних даних вересня
// 2026 це давало 103 370 ₴ за категоріями проти 98 580 ₴ обороту — рівно
// 4 790 ₴ ручних знижок по п'яти замовленнях.
//
// Знижку неможливо коректно віднести до однієї категорії, тож розподіляємо її
// між позиціями пропорційно їхній валовій сумі: кожна позиція дає
// gross × (together / itemsGross). Сума категорій після цього збігається з
// виторгом до копійок.
async function aggregateRevenueByCategory(Order, from, to) {
  const rows = await Order.aggregate([
    { $match: revenueMatch(from, to) },
    // Валова сума позицій — знаменник розподілу. Рахується ДО $unwind, поки
    // кошик ще цілий.
    {
      $addFields: {
        itemsGross: {
          $sum: {
            $map: { input: { $ifNull: ['$cartItems', []] }, as: 'item', in: itemSum('$$item') },
          },
        },
      },
    },
    { $unwind: '$cartItems' },
    {
      $group: {
        _id: { $ifNull: ['$cartItems.category', 'Інше'] },
        revenue: {
          $sum: {
            $let: {
              vars: { gross: ITEM_SUM, paid: toNumber('$together') },
              in: {
                // Ділення захищене нулем у знаменнику. Замовлення з `together`
                // = 0 (є одне легасі, #100004) свідомо дає нуль і тут: «Пульс»
                // рахує його як нульовий виторг, тож у категоріях воно теж має
                // важити нуль — інакше сума категорій знову розійдеться з
                // оборотом, а саме заради збігу все це й робиться.
                $cond: [
                  { $gt: ['$itemsGross', 0] },
                  { $multiply: ['$$gross', { $divide: ['$$paid', '$itemsGross'] }] },
                  0,
                ],
              },
            },
          },
        },
        itemsCount: { $sum: toNumber({ $ifNull: ['$cartItems.quantityOrdered', 1] }) },
      },
    },
    // Той самий запобіжник від довільного порядку при рівних сумах.
    { $sort: { revenue: -1, _id: 1 } },
    { $limit: 12 },
  ]);

  return rows.map(row => ({
    category: row._id || 'Інше',
    revenue: Math.round(row.revenue),
    itemsCount: row.itemsCount,
  }));
}

async function aggregatePaymentMethods(Order, from, to) {
  const rows = await Order.aggregate([
    { $match: revenueMatch(from, to) },
    {
      $group: {
        _id: { $ifNull: ['$payment', 'Не вказано'] },
        ordersCount: { $sum: 1 },
        revenue: { $sum: toNumber('$together') },
      },
    },
    // ⚠️ Другий ключ сортування обов'язковий. За однакової кількості
    // замовлень Mongo віддає групи в довільному порядку, і блок «Способи
    // оплати» перетасовувався сам собою між оновленнями сторінки — власник
    // бачив щоразу інший порядок при тих самих числах. Знайдено регресійним
    // тестом, який порівнює дашборд побайтово.
    { $sort: { ordersCount: -1, _id: 1 } },
  ]);

  return rows.map(row => ({
    payment: row._id,
    ordersCount: row.ordersCount,
    revenue: row.revenue,
  }));
}

// Виторг по днях — для лінії тренду. Дата групується в київському поясі,
// інакше вечірні замовлення падали б у наступну добу.
// ⚠️ Обидва канали, бо картка виторгу вгорі теж по обох. Доти графік
// рахував лише сайт: під заголовком стояло одне число, а стовпчики під ним
// складались у менше, і зрозуміти, котре з них бреше, було нізвідки.
async function aggregateRevenueByDay(Order, from, to) {
  const rows = await Order.aggregate([
    { $match: allChannelsRevenueMatch(from, to) },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: TIME_ZONE } },
        revenue: { $sum: toNumber('$together') },
        ordersCount: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  return rows.map(row => ({ date: row._id, revenue: row.revenue, ordersCount: row.ordersCount }));
}

module.exports = {
  TIME_ZONE,
  resolvePeriod,
  percentChange,
  aggregateTotals,
  aggregatePromChannel,
  sumChannels,
  aggregateProcessingTime,
  aggregateStuckOrders,
  aggregatePromStuck,
  aggregateUnpaidOnline,
  aggregateLowStock,
  aggregateOrdersInWork,
  aggregateWholesaleCustomers,
  selectInactiveWholesale,
  aggregateTopCustomers,
  aggregateNewVsReturning,
  aggregateRevenueByCategory,
  aggregatePaymentMethods,
  aggregateRevenueByDay,
};
