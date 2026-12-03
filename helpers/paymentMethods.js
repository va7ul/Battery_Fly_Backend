// Доступність способів оплати: які з них магазин приймає просто зараз.
//
// ⚠️ Це НЕ про технічну налаштованість (ключі monobank, договір із банком), а
// про рішення власника «зараз не приймаємо». Вимкнений спосіб лишається
// видимим на сайті — просто недоступним для вибору.
//
// ⚠️ Ключі — ті самі СЛАГИ, що й у шаблонах повідомлень. Другий словник
// означав би другий мапер «значення payment → ключ», і рано чи пізно вони
// розійшлися б: спосіб, вимкнений в одному місці, лишався б увімкненим у
// другому.
const { PAYMENT_SLUG, getPaymentSlug } = require('./messageTemplates');

const PAYMENT_METHOD_KEYS = [
  PAYMENT_SLUG.CARD_ONLINE,
  PAYMENT_SLUG.MONOPAY_PARTS,
  PAYMENT_SLUG.COD,
  PAYMENT_SLUG.INVOICE,
];

// Підписи для адмінки й для повідомлення про помилку. Тримаємо поруч із
// ключами: список способів міняється рідко, але міняється цілком.
const PAYMENT_METHOD_LABELS = {
  [PAYMENT_SLUG.CARD_ONLINE]: 'Онлайн-оплата карткою',
  [PAYMENT_SLUG.MONOPAY_PARTS]: 'Оплата частинами',
  [PAYMENT_SLUG.COD]: 'Накладений платіж',
  [PAYMENT_SLUG.INVOICE]: 'Рахунок для юр. осіб або ФОП',
};

// Стан усіх способів у вигляді простого об'єкта.
//
// ⚠️ Читаємо з запасом у true: документ налаштувань міг бути створений до
// появи цього поля, і відсутнє значення має означати «працює», а не «вимкнено
// мовчки». Магазин, який сам собі вимкнув усі оплати після деплою, —
// найгірший можливий наслідок адитивної зміни.
function getPaymentMethods(settings) {
  const stored = (settings && settings.paymentMethods) || {};

  return PAYMENT_METHOD_KEYS.reduce((acc, key) => {
    acc[key] = stored[key] !== false;

    return acc;
  }, {});
}

// Чи приймаємо зараз цей спосіб оплати. `payment` — значення із замовлення
// (воно ж буває легасі-рядком), зводиться до слага тим самим резолвером, що й
// для шаблонів.
function isPaymentEnabled(settings, payment) {
  return getPaymentMethods(settings)[getPaymentSlug(payment)] !== false;
}

// Що лишиться увімкненим після цієї правки. Повертає масив ключів.
function getEnabledKeys(methods) {
  return PAYMENT_METHOD_KEYS.filter(key => methods[key] !== false);
}

module.exports = {
  PAYMENT_METHOD_KEYS,
  PAYMENT_METHOD_LABELS,
  getPaymentMethods,
  isPaymentEnabled,
  getEnabledKeys,
};
