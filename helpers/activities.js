const { Activity } = require('../models/activity');
const { OrderJournal } = require('../models/orderJournal');

// Дисципліна будь-якого запису в журнал: він НЕ валить те, що сталося.
//
// ⚠️ Журнал — довідка для менеджера. Клієнт, який щойно оформив замовлення, не
// повинен побачити помилку через те, що в нас не записався рядок історії; так
// само не має зірватись створення ТТН через збій запису про нього. Те саме
// рішення, що й в attachContactToOrder, і з тієї самої причини.
//
// Живе однією функцією на дві колекції — хронологію клієнта й журнал
// замовлення. Самі колекції різні (див. models/orderJournal.js), спільна тут
// саме поведінка при збої, і ось її дублювати не можна.
async function безпечнийЗапис(Model, мітка, data) {
  try {
    return await Model.create(data);
  } catch (error) {
    console.error(`[${мітка}] не вдалося записати подію:`, error.message);

    return null;
  }
}

// Запис у хронологію клієнта.
async function addActivity({ contactId, type, text, date, createdBy, isAuto = false, nextContactDate }) {
  if (!contactId) {
    return null;
  }

  return безпечнийЗапис(Activity, 'activities', {
    contactId,
    type,
    text,
    date: date || new Date(),
    createdBy: createdBy || '',
    isAuto,
    ...(nextContactDate ? { nextContactDate } : {}),
  });
}

// Запис у журнал замовлення.
//
// ⚠️ Не плутати з order.comment: то коментар клієнта з оформлення, а це
// внутрішній слід менеджера й системи.
async function addJournalEntry({ orderId, type, text, date, createdBy, isAuto = false }) {
  if (!orderId) {
    return null;
  }

  return безпечнийЗапис(OrderJournal, 'journal', {
    orderId,
    type,
    text,
    date: date || new Date(),
    createdBy: createdBy || '',
    isAuto,
  });
}

// Автоподії. Тексти зібрані тут, а не розсипані по контролерах: інакше та сама
// подія записувалась би трьома різними формулюваннями, і хронологія читалась би
// як склейка з різних систем.
const АВТО = {
  // Журнал замовлення
  status: (from, to) => `Статус змінено: ${from} → ${to}`,
  ttn: номер => `Створено ТТН: ${номер}`,
  // Замовлення приїхало з Prom.ua. Пишеться один раз, при створенні.
  //
  // ⚠️ Зміни статусу Prom у журнал НЕ пишуться: статус — дзеркало, і прохід
  // крона кожні десять хвилин перетворив би картку на стрічку з «Статус
  // змінено» на кожне ворушіння в кабінеті Prom. Поточний стан видно в самій
  // картці, і цього достатньо.
  prom: id => `Імпортовано з Prom (замовлення #${id})`,
  // Авто-«Виконано»: Пошта вручила, і ми закрили замовлення в Prom. Потрібне
  // саме для офлайнових оплат — Пром-оплату й розстрочку Prom закриває сам.
  promAutoDelivered: ттн =>
    `Пошта вручила ${ттн} — замовлення переведено у «Виконано» в Prom`,
  // Рух накладної Prom-замовлення в Пошті.
  promNpStatus: (ттн, текст) => `Накладна ${ттн}: ${текст}`,
  // Хронологія клієнта
  order: order =>
    `Створено замовлення №${order.numberOfOrder} на ${Math.round(Number(order.together) || 0)} ₴`,
  stage: (from, to) => `Стадія воронки: ${from} → ${to}`,
  reactivation: днів => `Потрапив у Реанімацію — мовчить ${днів} дн.`,
};

// Дії МЕНЕДЖЕРА над замовленням Prom.
//
// ⚠️ Окремо від АВТО, бо це не автоматика: ці записи йдуть у журнал з логіном
// людини й без isAuto. Різниця не косметична — коли статус у Prom виявиться не
// тим, якого чекали, перше питання буде «це крон чи хтось натиснув».
const PROM_ДІЇ = {
  status: підпис => `Статус у Prom: ${підпис}`,
  cancel: (причина, текст) =>
    `Скасовано в Prom: ${причина}${текст ? ` — ${текст}` : ''}`,
  ttnСтворено: (номер, спосіб) =>
    `Накладну ${номер} ${спосіб === 'manual' ? 'введено вручну' : 'створено'}`,
  ttnПередано: номер => `Номер накладної ${номер} передано в Prom`,
  // ⚠️ Окремий запис, і він навмисно гучний. Накладна вже існує й за неї
  // заплачено, але Prom про неї не знає — а за Пром-оплатою від цього
  // залежить зарахування грошей продавцю. Мовчазного рядка тут мало.
  ttnНеПередано: (номер, причина) =>
    `⚠️ Накладну ${номер} створено, але Prom її не прийняв (${причина}) — передайте повторно`,
};

const logAuto = (contactId, text) =>
  addActivity({ contactId, type: 'system', text, isAuto: true });

// Замовлення у хронології клієнта.
//
// ⚠️ Викликається ПІСЛЯ Order.create, а не разом із прив'язкою клієнта. Прив'язка
// стається до створення, і запис на тому місці означав би рядок «створено
// замовлення» про замовлення, яке могло не створитись.
const logOrderCreated = order =>
  order && order.contactId ? logAuto(order.contactId, АВТО.order(order)) : null;

// Автозапис у журнал замовлення.
const logJournal = (orderId, type, text) =>
  addJournalEntry({ orderId, type, text, isAuto: true });

// Запис про дію ЛЮДИНИ. Той самий журнал, але з логіном і без isAuto.
//
// ⚠️ Окрема функція, а не прапорець у logJournal: забути передати createdBy
// легко, і тоді дія менеджера виглядала б у стрічці як робота крона. Різниця
// з'ясовується саме тоді, коли щось пішло не так.
const logManagerJournal = (orderId, type, text, createdBy) =>
  addJournalEntry({ orderId, type, text, createdBy, isAuto: false });

module.exports = {
  addActivity,
  addJournalEntry,
  logAuto,
  logJournal,
  logManagerJournal,
  logOrderCreated,
  АВТО,
  PROM_ДІЇ,
};
