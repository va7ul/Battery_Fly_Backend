const { Settings } = require('../models/settings');
const { getPaymentMethods } = require('./paymentMethods');
const {
  DEFAULT_TEMPLATES,
  TEMPLATE_MATRIX,
  PROM_TEMPLATE,
  DEFAULT_PROM_TEMPLATES,
} = require('./messageTemplates');

// Усі дефолти разом — і сітка «оплата_статус», і три тексти для чату Prom.
const ВСІ_ДЕФОЛТИ = { ...DEFAULT_TEMPLATES, ...DEFAULT_PROM_TEMPLATES };

// Налаштування — singleton. Документа може не бути (свіжа база, перший запуск),
// тому читання завжди йде через find-or-create: жоден виклик не має падати
// через те, що власник ще не заходив у розділ.
async function getSettings() {
  const existing = await Settings.findOne({});

  if (existing) {
    return existing;
  }

  return Settings.create({
    messageTemplates: new Map(Object.entries(ВСІ_ДЕФОЛТИ)),
  });
}

// Повний перелік ключів, які має знати адмінка. Береться з матриці, а не з
// того, що вже лежить у базі: нова комбінація (новий спосіб оплати) інакше не
// з'явилась би в редакторі, поки хтось не запише її вручну.
function getAllTemplateKeys() {
  return [
    ...Object.entries(TEMPLATE_MATRIX).flatMap(([paymentSlug, statuses]) =>
      statuses.map(statusSlug => `${paymentSlug}_${statusSlug}`)
    ),
    // ⚠️ Три тексти чату Prom живуть у тій самій Map, але поза матрицею: вони
    // залежать не від статусу замовлення, а від події (замовлення приїхало,
    // посилку вручили). Без цього рядка редактор у адмінці їх не показав би.
    ...Object.values(PROM_TEMPLATE),
  ];
}

// Шаблони у вигляді звичайного об'єкта, з дефолтом там, де власник ще нічого
// не вписав. Map із Mongoose у JSON перетворюється неоднаково між версіями,
// тож розгортаємо явно.
function templatesToObject(settings) {
  const stored = settings.messageTemplates || new Map();
  const result = {};

  getAllTemplateKeys().forEach(key => {
    const value = stored.get ? stored.get(key) : stored[key];

    result[key] = value === undefined || value === null ? ВСІ_ДЕФОЛТИ[key] || '' : value;
  });

  return result;
}

// Те, що віддається адмінці й використовується renderTemplate.
function toPlainSettings(settings) {
  return {
    prepaymentPercent: settings.prepaymentPercent,
    requisites: settings.requisites,
    // ⚠️ Через getPaymentMethods, а не піддокументом як є: документ міг бути
    // створений до появи поля, і адмінці має приїхати повний набір із true,
    // а не порожнеча, у якій перемикачів просто не буде.
    paymentMethods: getPaymentMethods(settings),
    messageTemplates: templatesToObject(settings),
    // Розгортаємо явно, а не віддаємо піддокумент як є: у JSON з Mongoose
    // приїхали б ще _id і зайві методи, і адмінка слала б їх назад у PUT.
    // Перемикач сповіщень чату. Через !== false, а не як є: у документа,
    // створеного до появи поля, його немає, і адмінка мусить побачити
    // «увімкнено», а не порожнечу, у якій перемикач виглядає вимкненим.
    chatTelegramEnabled: settings.chatTelegramEnabled !== false,
    // Автоповідомлення в чат Prom. Те саме правило «відсутнє = увімкнено», що
    // й у чаті з Telegram: документ, створений до появи поля, має показувати
    // перемикачі ввімкненими, а не порожнечею.
    promAutoMessages: {
      requisites: settings.promAutoMessages?.requisites !== false,
      confirmation: settings.promAutoMessages?.confirmation !== false,
      review: settings.promAutoMessages?.review !== false,
      shippingDays: settings.promAutoMessages?.shippingDays ?? 2,
      reviewDelayDays: settings.promAutoMessages?.reviewDelayDays ?? 7,
      // ⚠️ ТІЛЬКИ ЧИТАННЯ. Адмінка показує цю дату як підпис «працює для
      // замовлень від …», але PUT її не приймає (див. updateShopSettings):
      // зсунути момент старту назад означає відчинити шлюз в архів Prom, і
      // робити це кліком у формі не можна.
      startedAt: settings.promAutoMessages?.startedAt ?? null,
    },
    npSender: {
      counterpartyRef: settings.npSender?.counterpartyRef || '',
      counterpartyName: settings.npSender?.counterpartyName || '',
      contactRef: settings.npSender?.contactRef || '',
      contactName: settings.npSender?.contactName || '',
      phone: settings.npSender?.phone || '',
      cityName: settings.npSender?.cityName || '',
      warehouseName: settings.npSender?.warehouseName || '',
    },
    npDefaults: {
      weight: settings.npDefaults?.weight ?? 1,
      width: settings.npDefaults?.width ?? 20,
      length: settings.npDefaults?.length ?? 20,
      height: settings.npDefaults?.height ?? 10,
      description: settings.npDefaults?.description || '',
    },
  };
}

// Чи заповнене все, без чого InternetDocument.save не викликати.
//
// Перевіряється ПЕРЕД зверненням до Пошти: інакше менеджер отримав би її
// внутрішнє «Sender not found» замість зрозумілого «заповніть відправника».
function getMissingSenderFields(settings) {
  const sender = settings.npSender || {};
  // ⚠️ Місто й відділення перевіряються за НАЗВОЮ, а не за Ref. Ref для
  // адреси відправника ніде не зберігається — його резолвить create-ttn, рівно
  // тим самим механізмом, що й для адреси отримувача. Тримати Ref у
  // налаштуваннях означало б другий спосіб отримати те саме значення.
  const required = [
    ['counterpartyRef', 'контрагент-відправник'],
    ['contactRef', 'контактна особа'],
    ['phone', 'телефон відправника'],
    ['cityName', 'місто відправлення'],
    ['warehouseName', 'відділення відправлення'],
  ];

  return required.filter(([key]) => !sender[key]).map(([, label]) => label);
}

module.exports = {
  getSettings,
  getAllTemplateKeys,
  templatesToObject,
  toPlainSettings,
  getMissingSenderFields,
};
