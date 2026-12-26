/**
 * Разовий скрипт: заповнити promClientId і promPaymentOptionId у вже
 * імпортованих замовленнях Prom.
 *
 * Навіщо. Обидва поля з'явились разом з автоповідомленнями. Нові замовлення
 * імпорт заповнює сам, а в тих, що вже лежать у базі, вони порожні — і без
 * них автоповідомлення не знало б ні до якого діалогу писати (promClientId),
 * ні який текст готувати (promPaymentOptionId).
 *
 * ⚠️ Беремо з promRaw, яке ми зберігаємо цілком, — тобто в Prom скрипт НЕ
 * ходить узагалі. Жодного мережевого запиту, жодного ліміту, і прогнати його
 * можна скільки завгодно разів.
 *
 * ⚠️ Нічого не надсилає. Більше того, ДРУГИЙ крок скрипта спеціально гасить
 * розсилку по архіву:
 *   1) усім уже врученим замовленням ставить відгук як «надіслано», хоч ми
 *      його не надсилали — щоб крон не попросив відгук у людини, яка забрала
 *      посилку пів року тому;
 *   2) фіксує момент старту (settings.promAutoMessages.startedAt), після
 *      якого автоповідомлення взагалі працюють.
 *
 * ⚠️ «Вручене» рахується ШИРОКО: deliveredAt, наш статус «Доставлено», стан
 * Prom 'delivered' і unified_status 'delivered'. Самого deliveredAt мало:
 * у старих замовлень його може не бути зовсім, а крон доставки, звівши таке
 * замовлення з Поштою, проставив би СЬОГОДНІШНЮ дату — і торішнє замовлення
 * виглядало б щойно врученим.
 *
 * ⚠️ Ідемпотентний: заповнює лише там, де порожньо. Замовлення, де поле вже
 * стоїть, не чіпає — навіть якщо promRaw каже інше (його могли виправити
 * руками, і це рішення людини).
 *
 * ЗАПУСК (з кореня бека, DB_HOST у .env вказує на потрібну базу):
 *   node scripts/backfill-prom-client-id.js --dry-run
 *   node scripts/backfill-prom-client-id.js
 */

require('dotenv').config();
const mongoose = require('mongoose');

const { Order } = require('../models/order');
const { Settings } = require('../models/settings');
const { getSettings } = require('../helpers/settings');
const { PROM_SOURCE, PROM_STATUS } = require('../helpers/prom');
const { ORDER_STATUS } = require('../helpers/orderStatus');

const сухий = process.argv.includes('--dry-run');

// Що можна дістати з сирого замовлення Prom.
function зPromRaw(raw) {
  if (!raw || typeof raw !== 'object') {
    return { clientId: null, paymentOptionId: null };
  }

  return {
    clientId: Number(raw.client_id || (raw.client && raw.client.id)) || null,
    paymentOptionId: (raw.payment_option && Number(raw.payment_option.id)) || null,
  };
}

// Крок 2: погасити відгуки по всьому, що вже вручене, і зафіксувати старт.
async function погаситиАрхів() {
  console.log('\n── відгуки по архіву ──\n');

  const вжеВручене = {
    source: PROM_SOURCE,
    // ⚠️ $or, а не одне поле: кожна з цих ознак сама по собі означає
    // «посилку віддали», і жодна не присутня в усіх замовленнях одразу.
    $or: [
      { deliveredAt: { $ne: null } },
      { status: ORDER_STATUS.DELIVERED },
      { promStatus: PROM_STATUS.DELIVERED },
      { promUnifiedStatus: 'delivered' },
    ],
  };

  const [усього, доПозначення] = await Promise.all([
    Order.countDocuments(вжеВручене),
    Order.countDocuments({ ...вжеВручене, 'autoMessages.review.status': 'none' }),
  ]);

  console.log(`вже вручених замовлень Prom: ${усього}`);
  console.log(`з них відгук ще не позначений: ${доПозначення}`);
  console.log(`пропускаємо (вже позначені раніше): ${усього - доПозначення}`);

  if (!сухий && доПозначення > 0) {
    const наслідок = await Order.updateMany(
      { ...вжеВручене, 'autoMessages.review.status': 'none' },
      {
        $set: {
          'autoMessages.review.status': 'sent',
          'autoMessages.review.sentAt': new Date(),
          // ⚠️ Текст лишається порожнім НАВМИСНО: ми нічого не надсилали, і
          // підкласти сюди шаблон означало б показати менеджеру в картці
          // повідомлення, якого покупець ніколи не бачив.
          'autoMessages.review.text': '',
        },
      }
    );

    console.log(`позначено як надіслані: ${наслідок.modifiedCount}`);
  } else if (сухий) {
    console.log(`[сухий] позначилось би: ${доПозначення}`);
  }

  // Момент старту.
  const settings = await getSettings();
  const стоїть = settings.promAutoMessages && settings.promAutoMessages.startedAt;

  if (стоїть) {
    console.log(`\nмомент старту вже зафіксований: ${new Date(стоїть).toISOString()}`);
    console.log('(повторний прогін його НЕ зсуває — інакше відчинився б шлюз в архів)');

    return;
  }

  if (сухий) {
    console.log('\n[сухий] момент старту був би зафіксований на час прогону');

    return;
  }

  const тепер = new Date();

  await Settings.updateOne(
    { _id: settings._id },
    { $set: { 'promAutoMessages.startedAt': тепер } }
  );

  console.log(`\nмомент старту зафіксовано: ${тепер.toISOString()}`);
  console.log('Вітальні чернетки — лише для замовлень, створених після цієї');
  console.log('хвилини. Відгуки — лише за вручення після неї.');
}

async function main() {
  const { DB_HOST } = process.env;

  if (!DB_HOST) {
    console.error('DB_HOST не заданий — нема куди підключатись');
    process.exit(1);
  }

  await mongoose.connect(DB_HOST);
  console.log(сухий ? '— СУХИЙ ПРОГІН, нічого не змінюю —\n' : '— БОЙОВИЙ ПРОГІН —\n');

  const кандидати = await Order.find({
    source: PROM_SOURCE,
    $or: [
      { promClientId: null },
      { promPaymentOptionId: null },
      { promClientId: { $exists: false } },
      { promPaymentOptionId: { $exists: false } },
    ],
  });

  console.log(`замовлень Prom із порожніми полями: ${кандидати.length}`);

  if (кандидати.length === 0) {
    console.log('усе вже заповнено — крок 1 пропускаємо');
    await погаситиАрхів();
    await mongoose.disconnect();

    return;
  }

  const підсумок = { заповнено: 0, безRaw: 0, частково: 0 };

  for (const замова of кандидати) {
    const { clientId, paymentOptionId } = зPromRaw(замова.promRaw);
    const поля = {};

    if (!замова.promClientId && clientId) {
      поля.promClientId = clientId;
    }

    if (!замова.promPaymentOptionId && paymentOptionId) {
      поля.promPaymentOptionId = paymentOptionId;
    }

    if (Object.keys(поля).length === 0) {
      // ⚠️ Таке буває й це не помилка: promRaw з'явилось пізніше за частину
      // замовлень. Їх автоповідомлення просто обходять — історію ми все одно
      // не вітаємо.
      підсумок.безRaw += 1;
      continue;
    }

    if (!поля.promClientId && !замова.promClientId) {
      підсумок.частково += 1;
    }

    if (сухий) {
      console.log(
        `  [сухий] №${замова.numberOfOrder}: ${Object.entries(поля)
          .map(([k, v]) => `${k}=${v}`)
          .join(', ')}`
      );
      підсумок.заповнено += 1;
      continue;
    }

    // eslint-disable-next-line no-await-in-loop
    await Order.updateOne({ _id: замова._id }, { $set: поля });
    підсумок.заповнено += 1;
  }

  console.log(
    `\nпідсумок: ${сухий ? 'заповнилось би' : 'заповнено'} ${підсумок.заповнено}, ` +
      `без даних у promRaw ${підсумок.безRaw}`
  );

  if (підсумок.частково > 0) {
    console.log(
      `⚠️ у ${підсумок.частково} замовленнях немає client_id навіть у promRaw — ` +
        'їм автоповідомлення не підуть (нема до якого діалогу писати)'
    );
  }

  await погаситиАрхів();
  await mongoose.disconnect();
}

main().catch(async error => {
  console.error('ПОМИЛКА:', error.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
