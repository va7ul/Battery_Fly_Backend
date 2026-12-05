/**
 * ТЕРМІНОВИЙ разовий скрипт: полагодити індекс promOrderId.
 *
 * ЩО СТАЛОСЬ. Поле promOrderId приїхало з описом
 * `{ type: Number, default: null, unique: true, sparse: true }`. Задум був
 * такий: sparse виключить з унікального індексу сайтові замовлення, бо в них
 * цього поля немає. Насправді sparse виключає лише документи, де поля НЕМАЄ
 * ВЗАГАЛІ, а `default: null` записував promOrderId: null у КОЖНЕ сайтове
 * замовлення — поле наявне, значення null, індекс його враховує.
 *
 * Унікальний індекс дозволяє рівно один null. Тож перше сайтове замовлення
 * після деплою зберігалось, а ДРУГЕ й усі наступні падали з
 * «E11000 duplicate key error ... dup key: { promOrderId: null }».
 * Тобто магазин переставав приймати замовлення.
 *
 * ЩО РОБИТЬ СКРИПТ
 *   1. Знімає старий індекс promOrderId_1 — саме це миттєво повертає
 *      можливість оформлювати замовлення, ще до деплою нового коду.
 *   2. Прибирає promOrderId: null із сайтових замовлень ($unset). Не
 *      обов'язково для роботи, але лишати в базі поле-привид, яке нічого не
 *      означає, не варто.
 *   3. Створює ПРАВИЛЬНИЙ індекс: частковий, лише для документів, де
 *      promOrderId справді число. Ідемпотентність імпорту з Prom
 *      відновлюється, а сайтові замовлення в індекс не потрапляють ніколи —
 *      незалежно від того, відсутнє в них поле чи лежить null.
 *
 * ⚠️ ЧОМУ ІНДЕКС СТВОРЮЄ САМЕ СКРИПТ, А НЕ ДЕПЛОЙ. Mongoose наявний індекс
 * не перебудовує: побачивши promOrderId_1 з іншими опціями, він лише напише
 * помилку в лог, а поламаний індекс залишиться. Крім того, між зняттям
 * індексу й деплоєм Render міг би перезапуститись і створити старий індекс
 * заново. Тому скрипт доводить базу до кінцевого стану сам, а деплой нового
 * коду після нього — то вже збіг опису з тим, що в базі.
 *
 * ⚠️ Ідемпотентний: повторний запуск нічого не зламає.
 *
 * ЗАПУСК (з кореня бека, DB_HOST у .env вказує на ПОТРІБНУ базу):
 *   node scripts/fix-prom-order-index.js --dry-run
 *   node scripts/fix-prom-order-index.js
 */

require('dotenv').config();
const mongoose = require('mongoose');

const СТАРИЙ_ІНДЕКС = 'promOrderId_1';

const НОВІ_ОПЦІЇ = {
  name: СТАРИЙ_ІНДЕКС,
  unique: true,
  partialFilterExpression: { promOrderId: { $type: 'number' } },
};

const сухий = process.argv.includes('--dry-run');

(async () => {
  const { DB_HOST } = process.env;

  if (!DB_HOST) {
    console.error('DB_HOST не заданий — нема до чого підключатись');
    process.exit(1);
  }

  await mongoose.connect(DB_HOST);
  console.info(сухий ? '— СУХИЙ ПРОГІН, нічого не змінюю —\n' : '— БОЙОВИЙ ПРОГІН —\n');

  // ⚠️ Працюємо з колекцією НАПРЯМУ, без моделі: підключення моделі запустило
  // б autoIndex і створило б той самий індекс, який ми тут і лікуємо.
  const orders = mongoose.connection.collection('orders');

  const індекси = await orders.indexes();
  const наявний = індекси.find(i => i.name === СТАРИЙ_ІНДЕКС);

  console.info('Індекси promOrderId зараз:');
  console.info(наявний ? `  ${JSON.stringify(наявний)}` : '  немає жодного');

  const правильний =
    наявний &&
    наявний.unique === true &&
    JSON.stringify(наявний.partialFilterExpression) ===
      JSON.stringify(НОВІ_ОПЦІЇ.partialFilterExpression);

  if (правильний) {
    console.info('\n✅ Індекс уже правильний — лишаю як є.');
  }

  // 1. Зняти поламаний
  if (наявний && !правильний) {
    console.info(`\n1. Знімаю ${СТАРИЙ_ІНДЕКС} (саме це розблоковує оформлення замовлень)`);

    if (!сухий) {
      await orders.dropIndex(СТАРИЙ_ІНДЕКС);
      console.info('   знято');
    }
  }

  // 2. Прибрати поля-привиди
  //
  // ⚠️ $type: 'null', а НЕ `{ promOrderId: null }`. Друге в Mongo збігається
  // ще й з документами, де поля немає зовсім, — тобто порахувало б усю стару
  // історію магазину й звіт показав би тисячі замість десятків.
  const зNull = await orders.countDocuments({ promOrderId: { $type: 'null' } });
  console.info(`\n2. Сайтових замовлень із promOrderId: null — ${зNull}`);

  if (зNull > 0 && !сухий) {
    const { modifiedCount } = await orders.updateMany(
      { promOrderId: { $type: 'null' } },
      { $unset: { promOrderId: '' } }
    );
    console.info(`   прибрано поле у ${modifiedCount}`);
  }

  // 3. Створити правильний
  if (!правильний) {
    console.info('\n3. Створюю частковий унікальний індекс');
    console.info(`   ${JSON.stringify(НОВІ_ОПЦІЇ)}`);

    if (!сухий) {
      // ⚠️ Якщо в базі вже є два замовлення Prom з однаковим id, створення
      // впаде — і це правильно: мовчки проковтнути дублікат означало б
      // втратити єдину гарантію ідемпотентності імпорту.
      await orders.createIndex({ promOrderId: 1 }, НОВІ_ОПЦІЇ);
      console.info('   створено');
    }
  }

  // Контроль
  if (!сухий) {
    const після = (await orders.indexes()).find(i => i.name === СТАРИЙ_ІНДЕКС);
    console.info(`\nСтало: ${JSON.stringify(після)}`);
  }

  const promЗамовлень = await orders.countDocuments({ promOrderId: { $type: 'number' } });
  console.info(`Замовлень з Prom у базі: ${promЗамовлень}`);

  await mongoose.disconnect();
})().catch(error => {
  console.error('ВПАЛО:', error.message);
  process.exit(1);
});
