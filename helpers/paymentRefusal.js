// Остаточна відмова банку — і що з нею робити.
//
// ⚠️ Навіщо окремий файл: відмову бачать різні місця (вебхук monopay, ручне
// оновлення стану, вебхук еквайрингу), і правило «яка відмова остаточна»
// мусить бути одне. Коли воно жило в кожному з них по-своєму, замовлення
// №216 («перевищено ліміт») показувалось на дашборді як нове, бо дашборд про
// відмову не знав узагалі.

const { ORDER_STATUS } = require('./orderStatus');
const { ACQUIRING_STATUS } = require('./acquiring');
const { MONOPAY_STATE } = require('./monopay');
const { applyStockChange } = require('./stock');
const { logJournal, АВТО } = require('./activities');

// Відмови розстрочки, після яких клієнт ЩЕ МОЖЕ заплатити: адмінка показує
// на них кнопку «Надіслати запит повторно», і менеджер передзвонює.
//
// ⚠️ Той самий перелік є в адмінці (utils/helpers/monopay.ts,
// RESENDABLE_FAIL_SUB_STATES) — вона з нього вирішує, чи показувати кнопку.
// Якщо правити, то обидва: розійдуться — отримаємо замовлення, скасоване
// автоматично, з живою кнопкою «надіслати повторно» в картці.
const ПОВТОРЮВАНІ_ВІДМОВИ = new Set(['REJECTED_BY_CLIENT', 'CLIENT_PUSH_TIMEOUT']);

// Людські причини — щоб у журналі було видно, за що саме скасовано.
const ПРИЧИНИ_РОЗСТРОЧКИ = {
  EXCEEDED_SUM_LIMIT: 'перевищено ліміт',
  NOT_ENOUGH_MONEY_FOR_INIT_DEBIT: 'недостатньо коштів',
  CLIENT_NOT_FOUND: 'не клієнт monobank',
  EXISTS_OTHER_OPEN_ORDER: 'існує інше відкрите замовлення',
  FRAUD_REJECTED: 'заблоковано як підозріле',
  RESTRICTED_BY_RISKS: 'обмежено через ризики',
  PAY_PARTS_ARE_NOT_ACCEPTABLE: 'оплата частинами недоступна',
  REJECTED_BY_STORE: 'відхилено магазином',
};

// Статуси рахунку, після яких заплатити вже НЕ вийде.
//
// ⚠️ `failure` сюди НЕ входить, хоч це теж відмова банку: рахунок лишається
// живим, і клієнт може спробувати ще раз тією самою карткою або іншою —
// така оплата вдається доволі часто. Коли строк рахунку спливе, monobank
// сам перевидасть `expired`, і замовлення скасується вже тут.
const ОСТАТОЧНІ_РАХУНКИ = new Set([ACQUIRING_STATUS.EXPIRED, ACQUIRING_STATUS.REVERSED]);

// Чи є стан замовлення остаточною відмовою. Беремо поля з самого замовлення,
// щоб правило однаково працювало і на свіжому вебхуку, і на старих записах,
// які розбирає скрипт.
function остаточнаВідмова({ payment, monopayState, monopaySubState, acquiringStatus }) {
  if (payment === 'monopay_parts') {
    return monopayState === MONOPAY_STATE.FAIL && !ПОВТОРЮВАНІ_ВІДМОВИ.has(monopaySubState);
  }

  if (payment === 'card_online') {
    return ОСТАТОЧНІ_РАХУНКИ.has(acquiringStatus);
  }

  return false;
}

// Чим пояснити скасування в журналі.
function причинаВідмови({ payment, monopaySubState, acquiringStatus, acquiringFailureReason }) {
  if (payment === 'monopay_parts') {
    return ПРИЧИНИ_РОЗСТРОЧКИ[monopaySubState] || monopaySubState || 'відмовлено';
  }

  if (acquiringStatus === ACQUIRING_STATUS.REVERSED) {
    return 'оплату повернено';
  }

  if (acquiringStatus === ACQUIRING_STATUS.EXPIRED) {
    return 'строк рахунку минув';
  }

  return acquiringFailureReason || 'відмовлено';
}

// Скасувати замовлення, якщо банк відмовив остаточно.
//
// ⚠️ Нічого не робить, якщо замовлення вже закрите: скасоване вдруге не
// скасовуємо, а доставлене не чіпаємо взагалі — такий перехід заборонений і
// вручну (helpers/orderStatus).
//
// ⚠️ Повернення на склад — за фактом списання, а не за статусом. Для відмови
// банку списання зазвичай і не було (воно відбувається на «Оплачено»), але
// покластись на це не можна: менеджер міг провести замовлення руками до
// того, як прийшов вебхук.
//
// Повертає true, якщо замовлення справді скасовано цим викликом.
async function скасуватиЗаВідмовоюБанку(order) {
  if (!order || !остаточнаВідмова(order)) {
    return false;
  }

  if (order.status === ORDER_STATUS.CANCELLED || order.status === ORDER_STATUS.DELIVERED) {
    return false;
  }

  const поля = { status: ORDER_STATUS.CANCELLED };

  if (order.stockDeducted) {
    await applyStockChange(order.cartItems, 1, { orderId: order._id });
    поля.stockDeducted = false;
  }

  const попередній = order.status;

  await order.constructor.updateOne({ _id: order._id }, поля);

  // Журнал — щоб у картці було видно, що статус змінила автоматика, а не
  // хтось із менеджерів.
  await logJournal(
    order._id,
    'status',
    `${АВТО.status(попередній, ORDER_STATUS.CANCELLED)} — банк відмовив: ${причинаВідмови(order)}`
  );

  return true;
}

module.exports = {
  остаточнаВідмова,
  причинаВідмови,
  скасуватиЗаВідмовоюБанку,
  ПОВТОРЮВАНІ_ВІДМОВИ,
};
