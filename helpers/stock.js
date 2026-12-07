// Рух залишків на складі.
//
// ⚠️ ЄДИНА точка, де залишок змінюється. Викликається з двох місць:
// картки замовлення в адмінці (controllers/admin.js) і імпорту замовлень з
// Prom (jobs/promImportJob.js). Тримати логіку тут, а не копіювати, —
// єдиний спосіб не отримати два різні склади.
//
// Два рівні обліку живуть поруч, і це не перехідний стан, а постійний:
//
//   ТОВАР БЕЗ ЄМНОСТЕЙ (44 із 58) — залишок у полі `quantity`, як було
//   завжди. Нічого іншого в них немає, і вигадувати їм фіктивну ємність
//   немає за що.
//
//   ТОВАР З ЄМНОСТЯМИ — залишок у рядках `capacityStock`, по рядку на
//   ємність, а `quantity` стає ПОХІДНИМ (сума рядків). Похідне число
//   лишається правильним, тому дашборд, списки товарів, алерти й кнопка
//   кроку статусу читають його далі без жодних правок.

const { Product } = require('../models/product');
const { ProductZbirky } = require('../models/products_zbirky');
const { logJournal } = require('./activities');

// Товар може бути у двох колекціях. Шукаємо так само, як робив старий код.
async function знайтиТовар(_id) {
  if (!_id) {
    return null;
  }

  const товар = await Product.findById(_id).lean();

  if (товар) {
    return { Model: Product, товар };
  }

  const збірка = await ProductZbirky.findById(_id).lean();

  return збірка ? { Model: ProductZbirky, товар: збірка } : null;
}

// Перерахунок товарного `quantity` як суми по ємностях.
//
// ⚠️ ВИКЛИКАТИ ЛИШЕ ДЛЯ ТОВАРІВ ІЗ НЕПОРОЖНІМ capacityStock. На товарі без
// ємностей цей конвеєр поставить нуль — $sum порожнього масиву дорівнює
// нулю, — і залишок 44 простих товарів зникне мовчки. Перевірено.
async function перерахуватиСуму(Model, _id) {
  await Model.updateOne({ _id }, [
    { $set: { quantity: { $sum: '$capacityStock.quantity' } } },
  ]);
}

// Рух однієї позиції. sign: -1 списати, +1 повернути.
async function змінитиПозицію({ item, sign, orderId }) {
  const ordered = Number(item.quantityOrdered);

  if (!Number.isFinite(ordered) || ordered <= 0) {
    return { пропущено: true };
  }

  const знайдене = await знайтиТовар(item._id);

  if (!знайдене) {
    // ⚠️ Старий код тут мовчав. Товар, видалений після оформлення, — це
    // розбіжність складу, про яку менеджер мусить дізнатись із картки, а не
    // з інвентаризації через місяць.
    await сказати(orderId, `⚠️ Склад: товару «${item.name || item.codeOfGood}» уже немає в каталозі — залишок не змінено`);

    return { збій: 'немає товару' };
  }

  const { Model, товар } = знайдене;
  const рядки = товар.capacityStock || [];
  const ключ = item.capacityKey;

  // ── Товар без ємностей: старий шлях, без змін ──
  if (рядки.length === 0) {
    await Model.updateOne({ _id: товар._id }, { $inc: { quantity: sign * ordered } });

    return { рівень: 'товар' };
  }

  // ── Товар із ємностями ──
  //
  // ⚠️ Ємності немає в рядках — НЕ списуємо нічого й кажемо вголос.
  // Спокусливо було б зняти з товарного quantity, але воно похідне:
  // найближчий перерахунок затер би це списання, і склад розійшовся б тихо.
  if (!ключ || !рядки.some(р => р.key === ключ)) {
    await сказати(
      orderId,
      `⚠️ Склад: для «${item.name || item.codeOfGood}» немає ємності «${ключ || '—'}» — залишок не змінено`
    );

    return { збій: 'немає ємності' };
  }

  if (sign < 0) {
    // ⚠️ Умова В ОДНОМУ запиті з $inc, а не перевірка перед ним. Два
    // замовлення на останню штуку, що прийшли одночасно, між читанням і
    // записом обидва побачили б «є 1» і обидва списали б.
    //
    // ⚠️ arrayFilters, а не крапковий шлях: ключ «11.6» у шляху Mongo
    // розбере як два рівні вкладеності, зіпсує документ фантомною гілкою й
    // відзвітує про успіх.
    const { modifiedCount } = await Model.updateOne(
      {
        _id: товар._id,
        capacityStock: { $elemMatch: { key: ключ, quantity: { $gte: ordered } } },
      },
      { $inc: { 'capacityStock.$[el].quantity': -ordered } },
      { arrayFilters: [{ 'el.key': ключ }] }
    );

    if (modifiedCount === 0) {
      const було = (рядки.find(р => р.key === ключ) || {}).quantity;

      await сказати(
        orderId,
        `⚠️ Склад: не вистачило «${item.name || item.codeOfGood}» ${ключ} — ` +
          `треба ${ordered}, на залишку ${було}. Залишок не змінено.`
      );

      return { збій: 'не вистачило' };
    }
  } else {
    // Повернення — без умови: у плюс іти можна завжди.
    await Model.updateOne(
      { _id: товар._id },
      { $inc: { 'capacityStock.$[el].quantity': ordered } },
      { arrayFilters: [{ 'el.key': ключ }] }
    );
  }

  await перерахуватиСуму(Model, товар._id);

  return { рівень: 'ємність' };
}

// Запис у журнал замовлення, якщо є куди.
//
// ⚠️ Не валить рух складу: logJournal і сам ковтає помилки, але виклик без
// orderId (наприклад зі скрипта) має просто нічого не робити.
async function сказати(orderId, текст) {
  console.warn(`[stock] ${текст}`);

  if (orderId) {
    await logJournal(orderId, 'system', текст);
  }
}

// Списання / повернення залишків по кошику.
//
// ⚠️ $inc, а не запис абсолютного значення. Стара версія рахувала
// `item.quantity ± quantityOrdered`, де `item.quantity` приходило З ТІЛА
// ЗАПИТУ — тобто залишок на момент, коли адмінка востаннє бачила товар.
// При підтвердженні це ще працювало, а от при скасуванні адмінка шле кошик
// як є, зі стоком на момент ОФОРМЛЕННЯ. На тесті це давало 13 замість 10:
// товар з'являвся з повітря.
async function applyStockChange(cartItems, sign, { orderId } = {}) {
  if (!Array.isArray(cartItems)) {
    return { змінено: 0, збоїв: 0 };
  }

  const підсумок = { змінено: 0, збоїв: 0 };

  for (const item of cartItems) {
    const наслідок = await змінитиПозицію({ item, sign, orderId });

    if (наслідок.збій) {
      підсумок.збоїв += 1;
    } else if (!наслідок.пропущено) {
      підсумок.змінено += 1;
    }
  }

  return підсумок;
}

// Наш товар і ємність за позицією Prom.
//
// ⚠️ Шукаємо у двох місцях, бо зіставлення живе на двох рівнях: у товарів
// без ємностей — на самому товарі, в ємнісних — у рядку capacityStock.
async function знайтиЗаPromId(promProductId) {
  const id = Number(promProductId);

  if (!Number.isFinite(id)) {
    return null;
  }

  for (const Model of [Product, ProductZbirky]) {
    const безЄмностей = await Model.findOne({ promProductId: id }).lean();

    if (безЄмностей) {
      return { _id: безЄмностей._id, capacityKey: null, name: безЄмностей.name };
    }

    const зЄмністю = await Model.findOne({ 'capacityStock.promProductId': id }).lean();

    if (зЄмністю) {
      const рядок = (зЄмністю.capacityStock || []).find(р => Number(р.promProductId) === id);

      return { _id: зЄмністю._id, capacityKey: рядок ? рядок.key : null, name: зЄмністю.name };
    }
  }

  return null;
}

// Позиції замовлення Prom → кошик у формі, зрозумілій applyStockChange.
//
// Повертає { позиції, безМапи } — друге не порожнє, якщо хоч одну позицію
// Prom ми не вміємо зіставити з нашим товаром.
async function кошикЗPromЗамовлення(promProducts) {
  const позиції = [];
  const безМапи = [];

  for (const товар of promProducts || []) {
    const знайдене = await знайтиЗаPromId(товар.promProductId);

    if (!знайдене) {
      безМапи.push(товар.name || товар.sku || String(товар.promProductId));

      continue;
    }

    позиції.push({
      _id: знайдене._id,
      capacityKey: знайдене.capacityKey,
      quantityOrdered: Number(товар.quantity) || 0,
      name: знайдене.name,
    });
  }

  return { позиції, безМапи };
}

// Рядки залишку для НОВОГО ємнісного товару — усі з нулем.
//
// ⚠️ Навіщо на створенні. Міграція завела рядки лише наявним товарам. Збірка,
// створена після неї, лишилась би з ємностями й без рядків: на сторінці
// відповідностей вона виглядала б як товар «без ємностей», і синхронізувати
// її по ємностях не було б як — тихо й без жодної помилки.
function рядкиДляНового(ключі) {
  return (ключі || []).map(key => ({
    key: String(key),
    quantity: 0,
    promProductId: null,
    syncedQuantity: null,
    syncError: null,
  }));
}

// Форма товару пише `quantity` — а в ємнісного товару воно ПОХІДНЕ.
//
// ⚠️ Навіщо. Поле «Кількість» у формі товару шлеться завжди, і для товару з
// ємностями цей запис затирав би суму рядків числом, яке менеджер бачив у
// формі. Через хвилину наступне списання або збереження на сторінці
// відповідностей повернуло б суму назад — тобто введене число просто
// зникало б, без жодного слова. Справжній залишок ємнісного товару вводиться
// на сторінці «Prom — відповідності», по рядку на ємність.
function прибратиПохіднийЗалишок(current, updateFields) {
  const ємнісний = Array.isArray(current.capacityStock) && current.capacityStock.length > 0;

  if (!ємнісний || !Object.prototype.hasOwnProperty.call(updateFields, 'quantity')) {
    return false;
  }

  delete updateFields.quantity;

  return true;
}

// Звести рядки залишку з набором ємностей товару.
//
// ⚠️ Навіщо. Ємності збірки редагуються у формі товару: одну додали, другу
// видалили. Без зведення нова ємність лишилась би без рядка (і її взагалі не
// було б як обліковувати), а видалена — з рядком-сиротою, який далі шле свою
// кількість у Prom на позицію, якої в нас уже немає.
//
// Нова ємність отримує НУЛЬ: скільки її є, знає лише власник.
// Видалена ємність забирає рядок разом із зіставленням — ємності немає, тож
// і відповідності в Prom їй уже не треба.
function звестиРядки(current, ключі) {
  const рядки = current.capacityStock || [];

  if (рядки.length === 0) {
    return null;
  }

  const набір = new Set(ключі.map(String));
  const лишаємо = рядки.filter(р => набір.has(String(р.key)));
  const бракує = ключі
    .map(String)
    .filter(ключ => !рядки.some(р => String(р.key) === ключ))
    .map(key => ({ key, quantity: 0, promProductId: null, syncedQuantity: null, syncError: null }));

  if (лишаємо.length === рядки.length && бракує.length === 0) {
    return null;
  }

  const зведені = [...лишаємо, ...бракує];

  return {
    capacityStock: зведені,
    // ⚠️ Суму перераховуємо ТУТ, а не окремим проходом: рядок могли
    // видалити, і товарне `quantity` без перерахунку лишилось би з його
    // кількістю всередині.
    quantity: зведені.reduce((сума, р) => сума + (Number(р.quantity) || 0), 0),
  };
}

module.exports = {
  рядкиДляНового,
  прибратиПохіднийЗалишок,
  звестиРядки,
  знайтиЗаPromId,
  кошикЗPromЗамовлення,
  applyStockChange,
  перерахуватиСуму,
  знайтиТовар,
};
