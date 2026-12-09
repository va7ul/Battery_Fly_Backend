// Дії менеджера над замовленням з Prom.ua.
//
// ⚠️ БІЛИЙ СПИСОК, А НЕ ПОСЛАБЛЕННЯ СТОРОЖА. Редагування Prom-замовлення
// цілим об'єктом (updateOrderById) лишається закритим — 409 там нікуди не
// подівся. Причина та сама: наступний прохід імпорту за десять хвилин затре
// будь-яку нашу правку значенням із Prom, і менеджер побачить, що зміна
// «не зберігається». Тут натомість три вузькі ручки, кожна робить РІВНО одну
// дію, після якої дзеркало перечитується з Prom.
//
// ⚠️ УСПІХ НЕ ДОРІВНЮЄ HTTP 200 — вся перевірка в helpers/prom.js, але варто
// знати й тут: Prom віддає помилку полем `error` з кодом 200, а set_status
// мовчки не включає необроблене замовлення в `processed_ids`. Жодна з цих
// функцій не вважає дію виконаною без підтвердження саме по нашому id.
//
// ⚠️ ПОМИЛКА PROM НЕ МІНЯЄ НАШ СТАН. Якщо Prom відмовив — ми не чіпаємо
// нічого в себе і віддаємо менеджеру його текст. Єдиний виняток описаний у
// createPromTtn: накладна вже створена в Пошті, і втратити її не можна.

const { Order } = require('../models/order');
const { Product } = require('../models/product');
const { ProductZbirky } = require('../models/products_zbirky');
const { Admin } = require('../models/admin');
const { HttpError, ctrlWrapper } = require('../helpers');
const {
  PROM_SOURCE,
  PROM_STATUS,
  PROM_SETTABLE_STATUSES,
  PROM_FINAL_STATUSES,
  PROM_CANCELLATION_REASONS,
  getPromStatusLabel,
  isPromTransitionAllowed,
  setPromOrderStatus,
  savePromDeclarationId,
  fetchPromOrder,
  fetchPromCatalog,
  buildPromUpdate,
} = require('../helpers/prom');
const { перерахуватиСуму, рядкиДляНового } = require('../helpers/stock');
const { logManagerJournal, PROM_ДІЇ } = require('../helpers/activities');
const { getSettings, getMissingSenderFields } = require('../helpers/settings');
const { створитиНакладнуЗаАдресою } = require('../helpers/ttn');
const {
  resolveCityByRef,
  resolveWarehouseByRef,
  NovaPoshtaError,
} = require('../helpers/novaposhta');

// Спосіб оплати Prom, за якого з клієнта ще треба зібрати гроші.
//
// ⚠️ Назва приходить від Prom російською і порівнюється як є — це його
// значення, не наше. Перекладаємо лише для показу в адмінці.
const PROM_НАКЛАДЕНИЙ = 'Наложенный платеж';

// Хто це і з яким замовленням працює.
//
// ⚠️ Перевірка `source === 'prom'` тут обов'язкова в КОЖНІЙ ручці: без неї
// ці методи стали б другим, непомітним шляхом міняти сайтові замовлення в
// обхід усієї логіки статусів, складу й листів.
async function знайти(req) {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const order = await Order.findOne({ numberOfOrder: req.params.numberOfOrder });

  if (!order) {
    throw HttpError(404, 'Замовлення не знайдено');
  }

  if (order.source !== PROM_SOURCE) {
    throw HttpError(409, 'Ця дія доступна лише для замовлень з Prom');
  }

  return { order, admin };
}

// Перечитати замовлення з Prom і оновити дзеркало.
//
// ⚠️ Після КОЖНОЇ дії, і саме з Prom, а не «проставити в себе те, що ми
// щойно надіслали». Prom міг застосувати не все (наприклад, перевести в
// delivered і заразом закрити оплату), і єдине джерело правди про його стан —
// він сам.
//
// ⚠️ buildPromUpdate — той самий білий список полів, що в імпорті, тож
// internalNote, isViewed і contactId переживають дію.
async function дзеркалити(order) {
  const свіже = await fetchPromOrder(order.promOrderId);

  await Order.updateOne({ _id: order._id }, { $set: buildPromUpdate(свіже) });

  return Order.findById(order._id);
}

// ─── Зміна статусу ─────────────────────────────────────────────────────────

const setPromStatus = async (req, res) => {
  const { order, admin } = await знайти(req);
  const { status } = req.body;

  if (!PROM_SETTABLE_STATUSES.includes(status)) {
    throw HttpError(
      400,
      `Статус «${status}» виставити не можна. Доступні: ${PROM_SETTABLE_STATUSES.join(', ')}`
    );
  }

  // ⚠️ Закрите замовлення не чіпаємо. Prom такий виклик, найімовірніше,
  // проігнорував би мовчки (id просто не потрапив би в processed_ids), і
  // менеджер отримав би незрозумілу помилку замість зрозумілої відмови.
  if (PROM_FINAL_STATUSES.includes(order.promStatus)) {
    throw HttpError(
      409,
      `Замовлення вже ${order.promStatus === PROM_STATUS.DELIVERED ? 'виконане' : 'скасоване'} — змінити статус не можна`
    );
  }

  // ⚠️ Перехід звіряється з таблицею лінійки Prom, а не лише «чи закрите».
  // Перевірка на БЕКУ, а не лише ховання кнопки: адмінка на Netlify
  // викладається руками й може відставати, а зайвий виклик у Prom — це запис
  // у чужу систему, після якого стан замовлення вже не наш.
  if (!isPromTransitionAllowed(order.promStatus, status)) {
    throw HttpError(
      409,
      `Перехід «${getPromStatusLabel(order.promStatus, order.status)}» → ` +
        `«${getPromStatusLabel(status)}» у Prom не передбачений`
    );
  }

  await setPromOrderStatus({ id: order.promOrderId, status });

  const оновлене = await дзеркалити(order);

  // ⚠️ У журналі — підпис ЛІНІЙКИ PROM, а не наш `status`. Доти запис про
  // прийняте замовлення звучав як «Статус у Prom: Нове»: менеджер щойно
  // натиснув «Прийняти», а історія казала протилежне.
  await logManagerJournal(
    order._id,
    'status',
    PROM_ДІЇ.status(getPromStatusLabel(оновлене.promStatus, оновлене.status)),
    admin.login
  );

  res.status(200).json({ result: оновлене });
};

// ─── Скасування ────────────────────────────────────────────────────────────

const cancelPromOrder = async (req, res) => {
  const { order, admin } = await знайти(req);
  const { reason, text } = req.body;

  const причина = PROM_CANCELLATION_REASONS[reason];

  if (!причина) {
    throw HttpError(400, 'Оберіть причину скасування зі списку Prom');
  }

  const пояснення = String(text || '').trim();

  // ⚠️ Перевірка тут, а не лише у формі: адмінка на Netlify викладається
  // руками й може відставати, а Prom без тексту відмовить — і менеджер
  // побачить його внутрішню помилку замість зрозумілої вимоги.
  if (причина.текст && !пояснення) {
    throw HttpError(400, `Для причини «${причина.підпис}» потрібно додати пояснення`);
  }

  if (PROM_FINAL_STATUSES.includes(order.promStatus)) {
    throw HttpError(409, 'Замовлення вже закрите — скасувати його не можна');
  }

  await setPromOrderStatus({
    id: order.promOrderId,
    status: PROM_STATUS.CANCELED,
    cancellationReason: reason,
    cancellationText: пояснення || undefined,
  });

  const оновлене = await дзеркалити(order);

  await logManagerJournal(
    order._id,
    'status',
    PROM_ДІЇ.cancel(причина.підпис, пояснення),
    admin.login
  );

  res.status(200).json({ result: оновлене });
};

// ─── Накладна ──────────────────────────────────────────────────────────────

// Адреса отримувача для Prom-замовлення.
//
// ⚠️ Беремо REF-и, а не назви. Prom дає адресу двома формами: людським
// рядком `delivery_address` («м. Павлоград (Дніпропетровська обл.), м.
// Павлоград (Дніпропетровська обл.), №11 (до 30 кг на одне місце): просп.
// Шахтобудівників, 13») і структурою `recipient_address` з city_id та
// warehouse_id. Перше з довідником Пошти не зіставляється взагалі — пошук за
// назвою чесно відповів би «відділення не знайдено» на цілком правильну
// адресу. Другі — це Ref-и, які Пошта розуміє напряму.
async function адресаProm(order) {
  const дані = (order.promRaw && order.promRaw.delivery_provider_data) || {};
  const адреса = дані.recipient_address || {};

  if (!адреса.city_id || !адреса.warehouse_id) {
    throw HttpError(
      400,
      'У замовленні Prom немає кодів міста й відділення Нової Пошти — ' +
        'випишіть накладну в кабінеті Prom і введіть її номер вручну'
    );
  }

  const city = await resolveCityByRef(адреса.city_id);
  const warehouse = await resolveWarehouseByRef(адреса.warehouse_id);

  return { city, warehouse };
}

// Номер накладної в сирому замовленні Prom.
const номерНакладноїProm = promOrder =>
  ((promOrder && promOrder.delivery_provider_data) || {}).declaration_number || '';

// Кому Пошта має віддати посилку.
//
// ⚠️ ОТРИМУВАЧ, а не покупець, і це головне в цьому файлі після перевірок
// відповіді Prom. Покупець і отримувач — різні люди в 13 замовленнях із 340,
// і доти накладна виписувалась на покупця: людина приходила у відділення за
// посилкою, оформленою на чуже ім'я.
//
// ⚠️ Телефон теж ЙОГО. Пошта шле SMS про прибуття саме на RecipientsPhone, і
// номер покупця тут означав би, що про посилку дізнається не той, хто по неї
// приїде.
//
// Отримувача немає (у Prom його не задали) — виписуємо на покупця, як і раніше.
//
// ⚠️ Вимагаємо і ПІБ, і телефон разом. Напівзаповненого отримувача в живих
// даних немає жодного (перевірено на всіх 340: або є і ім'я, і номер, або
// немає нічого), а накладна на ім'я без номера — це посилка, про яку людина
// не дізнається: SMS про прибуття Пошта шле саме на телефон отримувача.
function комуВіддати(order) {
  const r = order.promRecipient;

  if (r && (r.lastName || r.firstName) && r.phone) {
    return {
      lastName: r.lastName,
      firstName: r.firstName,
      middleName: r.middleName,
      phone: r.phone,
    };
  }

  return {
    firstName: order.firstName,
    lastName: order.lastName,
    phone: order.tel,
  };
}

const createPromTtn = async (req, res) => {
  const { order, admin } = await знайти(req);

  // ⚠️ Друга накладна на те саме замовлення — це друга коробка, за яку хтось
  // заплатить. Для Prom ми такого сценарію не підтримуємо (посилок у нього
  // немає), тож відмовляємо голосно, а не створюємо тихо ще одну.
  if (order.promDeclarationNumber) {
    throw HttpError(
      409,
      `Для цього замовлення вже є накладна ${order.promDeclarationNumber}`
    );
  }

  // ⚠️ І ПЕРЕПИТУЄМО PROM, а не віримо лише своєму дзеркалу.
  //
  // Дзеркало відстає на час до наступного проходу імпорту (до десяти хвилин).
  // Якщо за цей проміжок власник виписав накладну в кабінеті Prom, у нас поле
  // ще порожнє — і ми спокійно створили б ДРУГУ накладну в Пошті, за яку вже
  // списано гроші. Гірше: одразу після створення дзеркало підтягнуло б із
  // Prom його власний номер, і наш новий зник би без сліду. Саме цей слід і
  // лишився б єдиним доказом, що гроші пішли.
  //
  // Один зайвий GET проти оплаченої дубль-накладної — обмін очевидний.
  const уProm = await fetchPromOrder(order.promOrderId);
  const номерУProm = (номерНакладноїProm(уProm) || '').trim();

  if (номерУProm) {
    await Order.updateOne(
      { _id: order._id },
      { $set: { promDeclarationNumber: номерУProm, promTtnSource: 'prom' } }
    );

    throw HttpError(
      409,
      `У Prom для цього замовлення вже є накладна ${номерУProm} — ` +
        'її виписали в кабінеті. Картку оновлено.'
    );
  }

  const { method = 'auto', ttn: ручнийTtn } = req.body;

  let номер;
  let ref = null;

  if (method === 'manual') {
    номер = String(ручнийTtn || '').trim();

    if (!номер) {
      throw HttpError(400, 'Введіть номер ТТН');
    }
  } else {
    const settings = await getSettings();
    const missing = getMissingSenderFields(settings);

    if (missing.length > 0) {
      throw HttpError(
        400,
        `Не заповнено дані відправника в Налаштуваннях: ${missing.join(', ')}`
      );
    }

    const positive = (value, label) => {
      const number = Number(value);

      if (!Number.isFinite(number) || number <= 0) {
        throw HttpError(400, `${label}: вкажіть число більше за нуль`);
      }

      return number;
    };

    const опис = String(req.body.description || '').trim();

    if (!опис) {
      throw HttpError(400, 'Опис відправлення обовʼязковий');
    }

    // Контроль оплати — лише для накладеного платежу Prom.
    //
    // ⚠️ redeliverySum() з helpers/ttn.js тут НЕ підходить: вона впізнає
    // накладений платіж за нашим `payment === 'Накладений платіж'` і віднімає
    // `prepaymentAmount`. У Prom-замовлення payment === 'prom', а передоплати
    // немає взагалі — суму називає менеджер, і за замовчуванням адмінка
    // підставляє повну суму замовлення.
    const наложка = Number(req.body.codAmount);
    const беремоГроші =
      order.promPaymentName === PROM_НАКЛАДЕНИЙ &&
      Number.isFinite(наложка) &&
      наложка > 0;

    const manual = {
      weight: positive(req.body.weight, 'Вага'),
      width: positive(req.body.width, 'Ширина'),
      length: positive(req.body.length, 'Довжина'),
      height: positive(req.body.height, 'Висота'),
      seatsAmount: Math.max(1, Math.trunc(Number(req.body.seatsAmount) || 1)),
      cost: Math.max(0, Math.round(Number(req.body.cost) || 0)),
      description: опис,
      codAmount: беремоГроші ? Math.round(наложка) : 0,
    };

    const { city, warehouse } = await адресаProm(order);

    try {
      const створена = await створитиНакладнуЗаАдресою({
        order,
        settings,
        manual,
        city,
        warehouse,
        отримувач: комуВіддати(order),
      });

      номер = створена.ttn;
      ref = створена.ttnRef;
    } catch (error) {
      if (error instanceof NovaPoshtaError) {
        throw HttpError(422, error.errors.join('; '));
      }

      throw error;
    }
  }

  // ⚠️ Зберігаємо НЕГАЙНО, до звернення в Prom. Накладна вже існує в Пошті й
  // коштує грошей; якщо наступний крок упаде, а ми не записали номер — вона
  // просто загубиться, і ніхто про неї не дізнається.
  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        promDeclarationNumber: номер,
        promTtnRef: ref,
        promTtnSource: 'ours',
        // Поки не передали — вважаємо неприйнятою. Так стан у базі ніколи не
        // буває оптимістичнішим за дійсність.
        promTtnAccepted: false,
      },
    }
  );

  await logManagerJournal(order._id, 'ttn', PROM_ДІЇ.ttnСтворено(номер, method), admin.login);

  // ⚠️ Передача номера в Prom — не косметика. За Пром-оплатою зарахування
  // грошей продавцю залежить від того, чи бачить Prom рух посилки.
  try {
    await savePromDeclarationId({ orderId: order.promOrderId, declarationId: номер });
  } catch (error) {
    // Накладна є, Prom про неї не знає. Не падаємо: номер уже збережений, і
    // менеджер має побачити і його, і проблему, і спосіб повторити.
    await logManagerJournal(
      order._id,
      'system',
      PROM_ДІЇ.ttnНеПередано(номер, error.message),
      admin.login
    );

    res.status(200).json({
      result: await Order.findById(order._id),
      promAccepted: false,
      message: `Накладну ${номер} створено, але Prom її не прийняв: ${error.message}`,
    });

    return;
  }

  await Order.updateOne({ _id: order._id }, { $set: { promTtnAccepted: true } });
  await logManagerJournal(order._id, 'system', PROM_ДІЇ.ttnПередано(номер), admin.login);

  res.status(200).json({ result: await дзеркалити(order), promAccepted: true });
};

// Повторна передача номера, якщо перша не вдалась.
const resendPromTtn = async (req, res) => {
  const { order, admin } = await знайти(req);

  if (!order.promDeclarationNumber) {
    throw HttpError(400, 'У замовлення ще немає накладної');
  }

  await savePromDeclarationId({
    orderId: order.promOrderId,
    declarationId: order.promDeclarationNumber,
  });

  await Order.updateOne({ _id: order._id }, { $set: { promTtnAccepted: true } });
  await logManagerJournal(
    order._id,
    'system',
    PROM_ДІЇ.ttnПередано(order.promDeclarationNumber),
    admin.login
  );

  res.status(200).json({ result: await дзеркалити(order), promAccepted: true });
};

// ─── Таблиця відповідностей «наш товар + ємність → позиція Prom» ───────────

// Дві колекції товарів живуть паралельно, і рядок мапи має знати, з якої він.
const КОЛЕКЦІЇ = { product: Product, zbirky: ProductZbirky };

// Каталог Prom для вибору позиції.
//
// ⚠️ Ходить у Prom НА КОЖЕН запит, без кешу. Позицій ~100, сторінка
// відповідностей відкривається зрідка, а застарілий кеш тут гірший за зайвий
// запит: менеджер обирав би позицію, якої вже немає.
const getPromCatalog = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const товари = await fetchPromCatalog();

  // Віддаємо лише те, що потрібно для вибору: решта (опис, ключові слова)
  // роздула б відповідь у рази без жодної користі.
  res.status(200).json({
    result: товари.map(т => ({
      id: т.id,
      name: т.name,
      sku: т.sku || '',
      image: (т.images && т.images[0] && т.images[0].thumbnail_url) || т.main_image || '',
      quantityInStock: т.quantity_in_stock ?? null,
      presence: т.presence || null,
      status: т.status || null,
    })),
  });
};

// Рядки нашого боку: по рядку на ємність, плюс по рядку на товар без ємностей.
function рядкиТовару(товар, collection) {
  const спільне = {
    _id: String(товар._id),
    collection,
    codeOfGood: товар.codeOfGood,
    name: товар.name,
    image: (товар.image || [])[0] || '',
  };

  const рядки = товар.capacityStock || [];

  if (рядки.length === 0) {
    return [
      {
        ...спільне,
        capacityKey: null,
        quantity: Number(товар.quantity) || 0,
        promProductId: товар.promProductId ?? null,
        syncedQuantity: товар.syncedQuantity ?? null,
        syncError: товар.syncError ?? null,
      },
    ];
  }

  return рядки.map(р => ({
    ...спільне,
    capacityKey: р.key,
    quantity: Number(р.quantity) || 0,
    promProductId: р.promProductId ?? null,
    syncedQuantity: р.syncedQuantity ?? null,
    syncError: р.syncError ?? null,
  }));
}

// Переконатись, що в товару є рядки залишку, і знайти серед них потрібний.
//
// ⚠️ Рядки заводяться ВСІ ОДРАЗУ, за всіма ємностями товару, а не один під
// запис. Товарний `quantity` у ємнісного товару — сума рядків
// (helpers/stock.js), тож один-єдиний рядок означав би, що решта ємностей
// рахується нулем: товар із тринадцятьма ємностями після запису в одну
// показав би на сайті її кількість як увесь свій залишок.
//
// ⚠️ Самі числа тут НЕ вигадуються: нові рядки — нулі, а справжні значення
// кладе той самий запит, що викликав цю функцію. Картка товару шле їх усі
// разом саме тому, що інакше решта ємностей залишилась би з нулями, і
// менеджер дізнався б про це зі скарги покупця.
//
// ⚠️ Повертає ключ ТАК, ЯК ВІН ЛЕЖИТЬ У БАЗІ. Ключ із форми проходить через
// Number() («11,60» → «11.6»), а в базі може лежати «11.60» — arrayFilters
// порівнює рядки побайтово й на такій парі не знайшов би нічого.
async function забезпечитиРядки(Model, _id, capacityKey) {
  const товар = await Model.findById(_id).lean();

  if (!товар) {
    throw HttpError(404, 'Товар не знайдено');
  }

  let рядки = товар.capacityStock || [];

  if (рядки.length === 0) {
    const ключі = Object.keys(товар.capacity || {});

    if (ключі.length === 0) {
      throw HttpError(409, `У товару «${товар.name}» немає ємностей — залишок у нього товарний`);
    }

    рядки = рядкиДляНового(ключі);

    await Model.updateOne({ _id }, { $set: { capacityStock: рядки } });
  }

  const шукане = Number(capacityKey);
  const знайдений = рядки.find(р => Number(р.key) === шукане);

  if (!знайдений) {
    throw HttpError(404, `Не знайдено ємність «${capacityKey}» у товарі «${товар.name}»`);
  }

  return { ключ: знайдений.key };
}

const getPromMapping = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const [товари, збірки] = await Promise.all([
    Product.find({}).sort({ codeOfGood: 1 }).lean(),
    ProductZbirky.find({}).sort({ codeOfGood: 1 }).lean(),
  ]);

  const рядки = [
    ...товари.flatMap(т => рядкиТовару(т, 'product')),
    ...збірки.flatMap(т => рядкиТовару(т, 'zbirky')),
  ];

  res.status(200).json({
    result: рядки,
    counts: {
      total: рядки.length,
      mapped: рядки.filter(р => р.promProductId).length,
    },
  });
};

// Збереження мапи й залишків.
//
// ⚠️ Одна ручка на двоє, бо менеджер робить це одним рухом: зіставив
// позицію — тут же вписав, скільки її є. Дві окремі ручки означали б два
// збереження на один рядок і стан, у якому мапа вже є, а залишку ще немає.
//
// ⚠️ `quantity` і `promProductId` НЕОБОВ'ЯЗКОВІ кожен окремо: адмінка шле
// лише те, що менеджер змінив. Відсутнє поле не чіпаємо — інакше збереження
// мапи обнуляло б залишок.
const updatePromMapping = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const рядки = req.body && req.body.rows;

  if (!Array.isArray(рядки) || рядки.length === 0) {
    throw HttpError(400, 'Немає рядків для збереження');
  }

  let збережено = 0;

  for (const рядок of рядки) {
    const Model = КОЛЕКЦІЇ[рядок.collection];

    if (!Model) {
      throw HttpError(400, `Невідома колекція «${рядок.collection}»`);
    }

    const мапаЗадана = Object.prototype.hasOwnProperty.call(рядок, 'promProductId');
    const залишокЗаданий = Object.prototype.hasOwnProperty.call(рядок, 'quantity');

    const кількість = Number(рядок.quantity);

    if (залишокЗаданий && (!Number.isFinite(кількість) || кількість < 0)) {
      throw HttpError(400, 'Залишок має бути числом не меншим за нуль');
    }

    const promId =
      рядок.promProductId === null || рядок.promProductId === ''
        ? null
        : Number(рядок.promProductId);

    if (мапаЗадана && promId !== null && !Number.isFinite(promId)) {
      throw HttpError(400, 'Позиція Prom має бути числовим id');
    }

    const $set = {};

    if (рядок.capacityKey) {
      // ⚠️ Спершу переконуємось, що рядки взагалі Є, і лише потім пишемо.
      //
      // Без цього запис по ємності в товар, якого не торкнулась міграція,
      // ТИХО НЕ РОБИВ НІЧОГО: arrayFilters не знаходив елемента, але
      // matchedCount дорівнював одиниці (документ же знайшовся), помилки не
      // було, і менеджер бачив «збережено» на числах, яких ніхто не записав.
      const набір = await забезпечитиРядки(Model, рядок._id, рядок.capacityKey);

      // ⚠️ arrayFilters, а не крапковий шлях: ключ може бути дробовим
      // («11.6»), і Mongo розібрав би крапку як вкладеність.
      if (залишокЗаданий) $set['capacityStock.$[el].quantity'] = кількість;
      if (мапаЗадана) $set['capacityStock.$[el].promProductId'] = promId;

      if (Object.keys($set).length === 0) continue;

      // Залишок змінився вручну — старе «що прийняв Prom» більше не чинне,
      // тож наступний прохід мусить відправити його заново.
      if (залишокЗаданий) $set['capacityStock.$[el].syncedQuantity'] = null;

      await Model.updateOne(
        { _id: рядок._id },
        { $set },
        { arrayFilters: [{ 'el.key': набір.ключ }] }
      );

      if (залишокЗаданий) {
        await перерахуватиСуму(Model, рядок._id);
      }
    } else {
      if (залишокЗаданий) {
        $set.quantity = кількість;
        $set.syncedQuantity = null;
      }
      if (мапаЗадана) $set.promProductId = promId;

      if (Object.keys($set).length === 0) continue;

      await Model.updateOne({ _id: рядок._id }, { $set });
    }

    збережено += 1;
  }

  res.status(200).json({ result: { saved: збережено } });
};

module.exports = {
  getPromCatalog: ctrlWrapper(getPromCatalog),
  getPromMapping: ctrlWrapper(getPromMapping),
  updatePromMapping: ctrlWrapper(updatePromMapping),
  setPromStatus: ctrlWrapper(setPromStatus),
  cancelPromOrder: ctrlWrapper(cancelPromOrder),
  createPromTtn: ctrlWrapper(createPromTtn),
  resendPromTtn: ctrlWrapper(resendPromTtn),
  PROM_НАКЛАДЕНИЙ,
};
