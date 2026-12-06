/**
 * Разовий скрипт: завести залишок по ємностях.
 *
 * Навіщо. Доти залишок був одним числом на весь товар (`quantity`), а
 * продаємо ми ємностями: «48v 20Ah» і «48v 30Ah» — різні речі з різною
 * ціною й різною наявністю. Через це на Prom кількість не відповідала
 * дійсності, і товар продавався, коли його вже не було.
 *
 * Скрипт створює `capacityStock` — по рядку на кожну ємність із `capacity`.
 *
 * ⚠️ УСІ РЯДКИ СТВОРЮЮТЬСЯ З НУЛЕМ, і це свідомо. Розкласти наявне число
 * між ємностями автоматично неможливо: 12 штук «48v» — це може бути 12
 * двадцяток, або 5 двадцяток і 7 тридцяток, і вгадувати тут означає
 * вигадати склад. Нулі чесніші, а рознести справжні числа власник може в
 * адмінці, у розділі «Prom — відповідності».
 *
 * ⚠️ Товарний `quantity` скрипт НЕ ЧІПАЄ. Він лишається тим, чим був, і
 * далі годує сайт, дашборд і списки. Інакше магазин одномоментно показав
 * би нульові залишки по всьому ємнісному асортименту.
 *
 * ⚠️ Рядок із нулем у Prom НЕ ЇДЕ: відправка бере лише зіставлені рядки, а
 * зіставлення (`promProductId`) тут не ставиться взагалі. Тобто поки власник
 * не рознесе числа й не зіставить позиції, у Prom не зміниться нічого.
 *
 * ⚠️ Ідемпотентний: товар, у якого `capacityStock` уже є, не чіпається —
 * повторний запуск не зітре рознесені числа.
 *
 * ЗАПУСК (з кореня бека, DB_HOST у .env вказує на потрібну базу):
 *   node scripts/init-capacity-stock.js --dry-run
 *   node scripts/init-capacity-stock.js
 */

require('dotenv').config();
const mongoose = require('mongoose');

const { Product } = require('../models/product');
const { ProductZbirky } = require('../models/products_zbirky');

const сухий = process.argv.includes('--dry-run');

// Ключі ємностей товару. Порядок не важливий: рядок знаходять за ключем.
function ключіЄмностей(товар) {
  const capacity = товар.capacity;

  if (!capacity || typeof capacity !== 'object') {
    return [];
  }

  return Object.keys(capacity);
}

async function пройти(Model, підпис, підсумок) {
  // ⚠️ .lean(), бо нам потрібні СИРІ дані. У звичайних товарів `capacity`
  // донедавна не було в схемі, і хоч тепер воно оголошене, покладатися на
  // гідратацію там, де ми читаємо чуже історичне поле, не варто.
  const товари = await Model.find({}).lean();

  for (const товар of товари) {
    const ключі = ключіЄмностей(товар);

    if (ключі.length === 0) {
      підсумок.безЄмностей += 1;
      continue;
    }

    if (Array.isArray(товар.capacityStock) && товар.capacityStock.length > 0) {
      підсумок.вжеЄ += 1;
      continue;
    }

    const рядки = ключі.map(key => ({
      key,
      quantity: 0,
      promProductId: null,
      syncedQuantity: null,
      syncError: null,
    }));

    підсумок.заведено += 1;
    підсумок.рядків += рядки.length;
    підсумок.список.push(
      `  ${підпис} ${товар.codeOfGood} · ${String(товар.name).slice(0, 44)} → ${ключі.join(', ')}`
    );

    if (!сухий) {
      await Model.updateOne({ _id: товар._id }, { $set: { capacityStock: рядки } });
    }
  }
}

(async () => {
  const { DB_HOST } = process.env;

  if (!DB_HOST) {
    console.error('DB_HOST не заданий — нема до чого підключатись');
    process.exit(1);
  }

  await mongoose.connect(DB_HOST);
  console.info(сухий ? '— СУХИЙ ПРОГІН, нічого не змінюю —\n' : '— БОЙОВИЙ ПРОГІН —\n');

  const підсумок = { заведено: 0, рядків: 0, вжеЄ: 0, безЄмностей: 0, список: [] };

  await пройти(Product, 'товар ', підсумок);
  await пройти(ProductZbirky, 'збірка', підсумок);

  console.info('Заведено залишок по ємностях:');
  console.info(підсумок.список.join('\n') || '  (нічого — усе вже заведено)');

  console.info('');
  console.info(`  товарів оброблено   : ${підсумок.заведено}`);
  console.info(`  рядків ємностей     : ${підсумок.рядків}`);
  console.info(`  уже мали залишок    : ${підсумок.вжеЄ}`);
  console.info(`  без ємностей (не чіпав): ${підсумок.безЄмностей}`);
  console.info('');
  console.info('⚠️ Усі рядки створені з НУЛЕМ. Товарний quantity не змінювався,');
  console.info('   тож сайт і дашборд показують те саме, що й до запуску.');
  console.info('   Рознесіть справжні числа в адмінці → Налаштування → Prom.');
  console.info('   Доки рядок не зіставлений з позицією Prom, у Prom він не їде.');

  await mongoose.disconnect();
})().catch(error => {
  console.error('ВПАЛО:', error.message);
  process.exit(1);
});
