/**
 * Разовий скрипт: закрити замовлення, де банк відмовив остаточно.
 *
 * Навіщо. Відмову банку записували в `monopayState` / `acquiringStatus`, але
 * робочий `status` лишався тим, що був. Через це замовлення, яке оплатити
 * вже неможливо, висіло на дашборді в «Замовлення в роботі» як нове — саме
 * так поводилось №216 («перевищено ліміт»), з якого й почалась ця правка.
 *
 * Відтепер такі замовлення закриваються самі (helpers/paymentRefusal,
 * вебхуки monopay та еквайрингу). Цей скрипт потрібен ОДИН раз — для тих,
 * що вже лежать у базі.
 *
 * ⚠️ Що вважається остаточною відмовою, вирішує helpers/paymentRefusal —
 * той самий модуль, що й у вебхуках. Окремого переліку тут немає навмисно:
 * два переліки розійшлись би, і скрипт закривав би не те, що автоматика.
 *
 * ⚠️ «Клієнт не встиг» і «клієнт відхилив» НЕ чіпаються: на них адмінка
 * показує «Надіслати запит повторно», тобто угода ще жива.
 *
 * ⚠️ Залишки повертаються лише там, де вони СПИСУВАЛИСЬ (`stockDeducted`).
 * Для відмови банку списання зазвичай і не було — воно відбувається на
 * «Оплачено».
 *
 * ЗАПУСК (з кореня бека, DB_HOST у .env вказує на потрібну базу):
 *   node scripts/cancel-refused-payments.js --dry-run
 *   node scripts/cancel-refused-payments.js
 */

require('dotenv').config();
const mongoose = require('mongoose');

const { Order } = require('../models/order');
const { ORDER_STATUS } = require('../helpers/orderStatus');
const {
  остаточнаВідмова,
  причинаВідмови,
  скасуватиЗаВідмовоюБанку,
} = require('../helpers/paymentRefusal');

const сухий = process.argv.includes('--dry-run');

async function main() {
  const { DB_HOST } = process.env;

  if (!DB_HOST) {
    console.error('DB_HOST не заданий — нема куди підключатись');
    process.exit(1);
  }

  await mongoose.connect(DB_HOST);
  console.log(сухий ? '— СУХИЙ ПРОГІН, нічого не змінюю —\n' : '— БОЙОВИЙ ПРОГІН —\n');

  // Беремо лише відкриті замовлення з онлайн-оплатою: решти правило не
  // стосується взагалі.
  const кандидати = await Order.find({
    payment: { $in: ['monopay_parts', 'card_online'] },
    status: { $nin: [ORDER_STATUS.CANCELLED, ORDER_STATUS.DELIVERED] },
  });

  console.log(`відкритих замовлень з онлайн-оплатою: ${кандидати.length}`);

  const доЗакриття = кандидати.filter(замовлення => остаточнаВідмова(замовлення));

  if (доЗакриття.length === 0) {
    console.log('остаточних відмов немає — робити нічого');
    await mongoose.disconnect();

    return;
  }

  console.log(`з них банк відмовив остаточно: ${доЗакриття.length}\n`);

  let закрито = 0;

  for (const замовлення of доЗакриття) {
    const підпис =
      `№${замовлення.numberOfOrder} · ${замовлення.payment} · ${замовлення.status}` +
      ` → Скасовано (${причинаВідмови(замовлення)})` +
      (замовлення.stockDeducted ? ' · повертаю залишки' : '');

    if (сухий) {
      console.log(`  [сухий] ${підпис}`);
      continue;
    }

    // eslint-disable-next-line no-await-in-loop
    const вийшло = await скасуватиЗаВідмовоюБанку(замовлення);

    console.log(`  ${вийшло ? '✓' : '—'} ${підпис}`);

    if (вийшло) {
      закрито += 1;
    }
  }

  console.log(
    сухий
      ? `\nпідсумок: під скасування ${доЗакриття.length}`
      : `\nпідсумок: закрито ${закрито} з ${доЗакриття.length}`
  );

  await mongoose.disconnect();
}

main().catch(async error => {
  console.error('ПОМИЛКА:', error.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
