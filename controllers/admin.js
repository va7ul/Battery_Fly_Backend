const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const { SECRET_KEY } = process.env;
const {
  HttpError,
  ctrlWrapper,
  cloudImageProduct,
  resolveProductImages,
  cleanupOrphans,
  ORDER_STATUS,
  isTransitionAllowed,
  calculatePrepayment,
  getSettings: loadSettings,
  toPlainSettings,
  getAllTemplateKeys,
  getTemplateKey,
  renderTemplate,
  getMissingSenderFields,
  CASH_ON_DELIVERY,
  САМОВИВІЗ,
  PAYMENT_METHOD_KEYS,
  getPaymentMethods,
  getEnabledKeys,
} = require('../helpers');
const { npPost, deleteInternetDocument,
  NovaPoshtaError } = require('../helpers/novaposhta');
const {
  resolveCityRef,
  resolveWarehouse,
  redeliverySum,
  explainRedeliveryRefusal,
  створитиНакладнуЗаАдресою,
} = require('../helpers/ttn');
const {
  applyStockChange,
  прибратиПохіднийЗалишок,
  перерахуватиСуму,
  звестиРядки,
  рядкиДляНового,
} = require('../helpers/stock');
const { Contact } = require('../models/contact');
const { normalizePhone, toUaPhone } = require('../helpers/phone');
// Статус накладної потрібен перед скиданням ТТН: тихо скидаємо лише те, що
// напевно мертве (див. resetOrderParcel).
const { getTrackingBatch } = require('../helpers/npTracking');
const { CronLock } = require('../models/cronLock');
const { ЗАМОК: ЗАМОК_ТРЕКІНГУ } = require('../jobs/npTrackingJob');
const { runPromImport, ЗАМОК: ЗАМОК_PROM } = require('../jobs/promImportJob');
const {
  РОЗКЛАД: РОЗКЛАД_ТРЕКІНГУ,
  РОЗКЛАД_PROM,
  ЧАСОВИЙ_ПОЯС: ЧАСОВИЙ_ПОЯС_ТРЕКІНГУ,
} = require('../jobs/scheduler');
const { PROM_SOURCE } = require('../helpers/prom');
const {
  getFulfillment,
  перевіритиПозиції,
  allParcelsDelivered,
  deliveredCount,
} = require('../helpers/parcels');
const { позначитиВідправленим } = require('../helpers/shipping');
const {
  ТИП: ТИП_ПОВІДОМЛЕННЯ,
  надіслати: надіслатиАвтоПовідомлення,
} = require('../helpers/promAutoMessages');

// Підписи типів для журналу — щоб у картці не стояло «requisites».
const ПІДПИС_ПОВІДОМЛЕННЯ = {
  requisites: 'реквізити на оплату',
  confirmation: 'підтвердження замовлення',
  review: 'прохання про відгук',
};
const {
  addActivity,
  addJournalEntry,
  logAuto,
  logJournal,
  АВТО,
} = require('../helpers/activities');
const { Activity } = require('../models/activity');
const { OrderJournal } = require('../models/orderJournal');
const {
  FUNNEL_STAGES,
  FUNNEL_CANDIDATES,
  isInFunnel,
  isSleeping,
  днівВід,
} = require('../helpers/funnel');
const { Admin } = require('../models/admin');
const { CodeOfGoods } = require('../models/codeOdGoods');
const { Product } = require('../models/product');
const { ProductZbirky } = require('../models/products_zbirky');
const { Hero } = require('../models/hero');
const { Order } = require('../models/order');
const { Print3dOrder } = require('../models/print3d');
const { QuickOrder } = require('../models/quickOrder');
const { User } = require('../models/user');
const { PromoCode } = require('../models/promoCode');
const {FeedBack} = require('../models/feedback')
const dashboard = require('../helpers/dashboard');
const { PRODUCT_SCOPES, getNextOrder } = require('../helpers/productScopes');




const login = async (req, res) => {
  const { login, password } = req.body;
  const user = await Admin.findOne({ login });
  if (!user) {
    throw HttpError(401, 'Email or password is wrong');
  }

  const passwordCompare = await bcrypt.compare(password, user.password);
  if (!passwordCompare) {
    throw HttpError(401, 'Email or password is wrong');
  }

  const payload = { id: user._id };
  const token = jwt.sign(payload, SECRET_KEY, { expiresIn: '1y' });
  await Admin.findByIdAndUpdate(user._id, { token });

  res.status(200).json({
      login,
      token,
  });
};

const logout = async (req, res) => {
  const { _id } = req.user;
  await Admin.findByIdAndUpdate(_id, { token: '' });

  res.status(204).end();
};

const getCurrent = async (req, res) => {
  const {
    login,
    token,
  } = req.user;

  res.status(200).json({
      login,
      token,
  });
};


// Фото товару-джерела при копіюванні.
//
// ⚠️ Навіщо окремий крок. resolveProductImages свідомо відкидає будь-який URL,
// якого немає в САМОМУ товарі («URL з тіла запиту не має ставати способом
// приписати товару чуже фото»). Для нового товару наявних фото нуль, тож при
// копіюванні відкидалось би геть усе й створення падало б на «Потрібне
// щонайменше одне фото».
//
// Сторож при цьому лишається: дозволяємо не довільні посилання, а рівно той
// список, який уже належить існуючому товару з переданим артикулом. Саме це
// копіювання й означає.
//
// ⚠️ Файли в Cloudinary НЕ дублюються — копія посилається на ті самі. Наслідок
// відомий і прийнятний для чернетки: видалення спільного фото в одного товару
// прибере його й в іншого, поки менеджер не замінить.
async function фотоДжерела(copyOf) {
  if (!copyOf) {
    return [];
  }

  const code = Number(copyOf);

  if (!Number.isFinite(code)) {
    return [];
  }

  const [товар, збірка] = await Promise.all([
    Product.findOne({ codeOfGood: code }).lean(),
    ProductZbirky.findOne({ codeOfGood: code }).lean(),
  ]);

  const джерело = товар || збірка;

  return Array.isArray(джерело && джерело.image) ? джерело.image : [];
}

// Товар у ПОВНОМУ вигляді — для картки в адмінці.
//
// ⚠️ Навіщо окремо від публічної /products/:id. Відколи публічна ручка зрізає
// внутрішні поля, картка товару в адмінці перестала бачити `promProductId`,
// `syncedQuantity` і `syncError` — тобто саме те, з чого вона малює позначку
// «в Prom / у черзі / помилка» біля кожної ємності. Віддавати ці дані
// публічно лише заради адмінки означало б лишити витік, якого ми щойно
// позбулись; тому дані ті самі, а ручка — під авторизацією.
//
// ⚠️ Шукаємо в обох колекціях, як і публічна: код товару наскрізний, і картка
// не знає заздалегідь, звичайний це товар чи збірка.
const getProductByIdAdm = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { id } = req.params;

  const [товар, збірка] = await Promise.all([
    Product.findOne({ codeOfGood: id }).lean(),
    ProductZbirky.findOne({ codeOfGood: id }).lean(),
  ]);

  const знайдене = товар || збірка;

  if (!знайдене) {
    throw HttpError(404, 'Product not found');
  }

  res.status(200).json({ result: знайдене });
};

const addProduct = async (req, res) => {
  console.log("addProduct")
    
  const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const code = await CodeOfGoods.findOne({})

  const codeOfGood = code.codeCounter += 1;

  const result = await code.save();
  if (!result) {
    throw HttpError(500, 'Internal server eror, write code in DB');
  }
  
  // Для нового товару наявних фото немає — крім копіювання, де дозволеними
  // вважаються фото товару-джерела (див. фотоДжерела).
  const { image } = await resolveProductImages(
    await фотоДжерела(req.body.copyOf),
    req.body,
    req.files
  )

  if (!image || image.length === 0) {
    throw HttpError(400, 'Потрібне щонайменше одне фото товару');
  }

  // Новий товар стає ОСТАННІМ у своєму списку, а не першим-ліпшим: інакше він
  // з'являвся б у випадковому місці вітрини, і власнику довелося б шукати його
  // серед решти, щоб перетягнути.
  const order = await getNextOrder(req.body);

  const addResult = await Product.create({ ...req.body, codeOfGood, image, order })
    
  
  if (!addResult) {
    throw HttpError(500, 'Internal server eror, write code in DB');
  }
  res.status(200).json({ addResult })
};

// Товарне число ємнісного товару — ПОХІДНЕ: сума рядків capacityStock.
//
// ⚠️ Перерахунок БЕЗУМОВНИЙ, а не лише коли змінився набір ємностей.
// Міграція init-capacity-stock свідомо не чіпала `quantity`, тож на більшості
// збірок воно досі зі старих часів: 5000 при сумі рядків нуль. Доки його
// ніхто не перераховує, картка показує одне, склад має інше, а сайт і
// дашборд читають саме це застаріле число.
//
// Повертає перечитаний документ: без цього форма після збереження показала б
// стару суму, і менеджер вирішив би, що число не зберіглось.
async function звестиПохіднийЗалишок(Model, збережене) {
  const рядки = збережене && збережене.capacityStock;

  if (!Array.isArray(рядки) || рядки.length === 0) {
    return збережене;
  }

  await перерахуватиСуму(Model, збережене._id);

  return Model.findById(збережене._id);
}

const editProduct = async (req, res) => {
  console.log("editProduct")
    
  const { token } = req.user;
  const { id } = req.params;
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const current = await Product.findOne({ codeOfGood: id });

  if (!current) {
    throw HttpError(404, 'Product not found');
  }

  // Фінальний склад фото рахуємо ДО запису: keepImages каже, що лишається, у
  // якому порядку, files додає нові.
  const { image, orphans } = await resolveProductImages(current.image, req.body, req.files);

  const updateFields = { ...req.body };
  // keepImages/imageOrder — службові поля контракту, у документі товару їм не
  // місце. Без цього вони осіли б у базі окремими полями.
  delete updateFields.keepImages;
  delete updateFields.imageOrder;

  // ⚠️ У товару з ємностями `quantity` — сума рядків, а не окреме число.
  // Поле «Кількість» із форми тут мусить лишитись без наслідків, інакше
  // введене менеджером зникало б при наступному перерахунку.
  прибратиПохіднийЗалишок(current, updateFields);

  if (image) {
    if (image.length === 0) {
      throw HttpError(400, 'У товарі має лишитись щонайменше одне фото');
    }

    updateFields.image = image;
  }

  // ⚠️ Раніше тут було ДВА res.json підряд: гілка з файлами відповідала й не
  // робила return, тож далі йшов другий запис у базу і другий res.json —
  // Express писав ERR_HTTP_HEADERS_SENT у лог на кожне збереження з фото.
  let editResult = await Product.findOneAndUpdate({ codeOfGood: id }, updateFields, { new: true })

  if (!editResult) {
    throw HttpError(500, 'Internal server eror, write code in DB');
  }

  editResult = await звестиПохіднийЗалишок(Product, editResult);

  // Прибирання хмари — ПІСЛЯ успішного запису: якщо оновлення впаде, фото ще
  // потрібні товару.
  await cleanupOrphans(orphans, [Product, ProductZbirky], editResult._id);

  res.status(200).json({ editResult })
};

const addProductZbirky = async (req, res) => {
    console.log("addProductZbirky")
   
    const {token} = req.user;

    const admin = await Admin.findOne({ token })
    
    if (!admin) {
        throw HttpError(404, 'Not Found');
    }

    const code = await CodeOfGoods.findOne({})
   
    const codeOfGood= code.codeCounter += 1;

    const result = await code.save();
    if (!result) {
        throw HttpError(500, 'Internal server eror, write code in DB');
  }
  const capacity = JSON.parse(req.body.capacity)

  const newCapacity = {};

  for (const cap of capacity) {
    const key = Object.keys(cap)
    
    newCapacity[key[0]] = cap[key[0]]
  }
  

    const { image } = await resolveProductImages(
        await фотоДжерела(req.body.copyOf),
        req.body,
        req.files
    )

    if (!image || image.length === 0) {
        throw HttpError(400, 'Потрібне щонайменше одне фото товару');
    }

    const order = await getNextOrder(req.body);

    // ⚠️ Залишок нової збірки — по рядку на ємність, усі з нулем. Скільки
    // чого є, знає лише власник; вгадати розподіл неможливо, а єдине число на
    // весь товар і було тією проблемою, через яку Prom продавав відсутнє.
    const addResult = await ProductZbirky.create({
        ...req.body,
        codeOfGood,
        image,
        capacity: {...newCapacity},
        capacityStock: рядкиДляНового(Object.keys(newCapacity)),
        order,
    })
    if (!addResult) {
        throw HttpError(500, 'Internal server eror, write code in DB');
    }
  res.status(200).json({addResult})

  
};

const editProductZbirky = async (req, res) => {
  console.log("editProductZbirky")
    
  const { token } = req.user;
  const { id } = req.params;
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const capacity = JSON.parse(req.body.capacity)
  
  let newCapacity = {};

  for (const cap of capacity) {
    const key = Object.keys(cap)
    
    newCapacity[key[0]] = cap[key[0]]
  }

  const current = await ProductZbirky.findOne({ codeOfGood: id });

  if (!current) {
    throw HttpError(404, 'Product not found');
  }

  // Фінальний склад фото рахуємо ДО запису: keepImages каже, що лишається і в
  // якому порядку, files додає нові.
  const { image, orphans } = await resolveProductImages(current.image, req.body, req.files);

  const updateFields = { ...req.body, capacity: {...newCapacity} };
  // Службові поля контракту не мають осідати в документі товару.
  delete updateFields.keepImages;
  delete updateFields.imageOrder;

  прибратиПохіднийЗалишок(current, updateFields);

  // ⚠️ Ємності збірки редагуються саме тут, тож рядки залишку мусять піти за
  // ними: нова ємність отримує рядок із нулем, видалена — втрачає свій разом
  // із зіставленням. Без цього нову ємність не було б як обліковувати, а
  // видалена й далі шле свою кількість у Prom.
  const зведення = звестиРядки(current, Object.keys(newCapacity));

  if (зведення) {
    Object.assign(updateFields, зведення);
  }

  if (image) {
    if (image.length === 0) {
      throw HttpError(400, 'У товарі має лишитись щонайменше одне фото');
    }

    updateFields.image = image;
  }

  // ⚠️ Раніше тут було ДВА res.json підряд: гілка з файлами відповідала й не
  // робила return, тож далі йшов другий запис у базу і другий res.json —
  // Express писав ERR_HTTP_HEADERS_SENT у лог на кожне збереження з фото.
  let editResult = await ProductZbirky.findOneAndUpdate({ codeOfGood: id }, updateFields, { new: true })

  if (!editResult) {
    throw HttpError(500, 'Internal server eror, write code in DB');
  }

  editResult = await звестиПохіднийЗалишок(ProductZbirky, editResult);

  // Прибирання хмари — ПІСЛЯ успішного запису: якщо оновлення впаде, фото ще
  // потрібні товару.
  await cleanupOrphans(orphans, [Product, ProductZbirky], editResult._id);

  res.status(200).json({ editResult })
};

const changeHeaderInfo = async (req, res) => {

   const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }
  
  const { text } = req.body;
  const { id } = req.params;

  if (!req.file) {
    const hero = await Hero.findByIdAndUpdate({ _id: id }, { text }, { new: true });
    
    if (!hero) {
    throw HttpError(400, 'Wrong id');
  }

    await hero.save()
    
    res.status(200).json({ hero })
    
  };
  const arr = [];
  arr.push(req.file)

  const img = await cloudImageProduct(arr)


  const hero = await Hero.findByIdAndUpdate({ _id: id }, {text, image: img[0]}, {new: true});
  
  if (!hero) {
    throw HttpError(400, 'Wrong id');
  }

  await hero.save()



res.status(200).json({ hero })

}

const addHeaderInfo = async (req, res) => {
  const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }
  
  const { text } = req.body;
  const arr = [];
  arr.push(req.file)

  const img = await cloudImageProduct(arr)


  const hero = await Hero.create({ text, image: img[0]});
  
  if (!hero) {
    throw HttpError(500, 'Internal server error');
  }

  res.status(200).json({ hero })
};

const deleteHeaderInfo = async (req, res) => {
  console.log("deleteHeaderInfo")
  const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { id } = req.params;

  const hero = await Hero.findByIdAndDelete({_id: id});

  if (!hero) {
    throw HttpError(400, 'Wrong id');
  }

  res.status(200).json({ id , message: "Delete successful" })

}

const getOrders = async (req, res) => {
  console.log("getOrders")
  
    const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

        // ⚠️ Сортування за ДАТОЮ, а не за номером. numberOfOrder — рядок, і
        // поки номери були шестизначними, порядок випадково збігався з
        // хронологією. Номер замовлення з Prom — це його власний id на дев'ять
        // цифр, тож при рядковому порівнянні «444225376» більше за будь-яке
        // «100501» назавжди, і весь канал залип би вгорі списку.
        //
        // ⚠️ Другий ключ — щоб порядок був визначений для записів без
        // createdAt (якщо такі є в найстарішій історії): без нього сусідні
        // записи ставали б між собою в довільному порядку від запиту до запиту.
        const orders = await Order.find({}).sort({ createdAt: -1, numberOfOrder: -1 });
        
        const result = orders.map(order => {
        return {
          _id: order._id,
          numberOfOrder: order.numberOfOrder,
          firstName: order.firstName,
          lastName: order.lastName,
          email: order.email,
          comment: order.comment,
          tel: order.tel,
          total: order.total,
          promoCode: order.promoCode,
          promoCodeDiscount: order.promoCodeDiscount,
          discountValue: order.discountValue,
          // Ручна знижка — щоб список і картка не розходились: зі списку теж
          // можна зробити крок статусу, і він шле замовлення назад цілком.
          personalDiscountRate: order.personalDiscountRate,
          personalDiscountValue: order.personalDiscountValue,
          together: order.together,
          cartItems: order.cartItems,
          deliveryType: order.deliveryType,
          city: order.city,
          warehouse: order.warehouse,
          // prepaymentAmount свідомо в списку, а не лише в get-order: адмінка
          // шле весь об'єкт замовлення назад в update, і поля, яких у списку
          // немає, доводиться доклеювати руками в кожному обробнику.
          prepaymentAmount: order.prepaymentAmount,
          // ⚠️ Посилки цілком. З них адмінка сама рахує і номери, і
          // узагальнений статус замовлення, і «не всі товари відправлені» — усе
          // те, заради чого тут раніше лежали окремі поля ttn/npStatus*.
          parcels: order.parcels,
          payment: order.payment,
          payParts: order.payParts,
          monopayState: order.monopayState,
          monopaySubState: order.monopaySubState,
          monopayOrderId: order.monopayOrderId,
          acquiringInvoiceId: order.acquiringInvoiceId,
          acquiringStatus: order.acquiringStatus,
          acquiringPageUrl: order.acquiringPageUrl,
          acquiringFailureReason: order.acquiringFailureReason,
          acquiringModifiedDate: order.acquiringModifiedDate,
          createdAt: order.createdAt,
          status: order.status,
          isViewed: order.isViewed,
          // ─── Prom.ua ───
          //
          // ⚠️ source віддаємо ЗАВЖДИ, і для сайтових теж: адмінка фільтрує
          // список у себе, і без цього поля гілка «Сайт / Prom» не має за що
          // зачепитись. Для старих записів поле відсутнє — хай приїде 'site',
          // щоб фронт не розбирався з undefined окремо.
          source: order.source || 'site',
          promOrderId: order.promOrderId,
          promStatus: order.promStatus,
          promPaymentStatus: order.promPaymentStatus,
          promPaymentName: order.promPaymentName,
          promCommission: order.promCommission,
          promCommissionRefunded: order.promCommissionRefunded,
          // ⚠️ Позиції Prom — у списку, а не лише в картці: рядок списку
          // показує назву першого товару й кількість, і для Prom брати їх
          // більше нізвідки (cartItems у таких замовлень порожній).
          promProducts: order.promProducts,
          // ⚠️ Отримувач потрібен саме в СПИСКУ: з нього малюється бірка
          // «Інший отримувач», і сенс бірки в тому, щоб менеджер побачив це
          // ще в переліку — до того, як відкрив картку й натиснув «Створити
          // ТТН».
          promRecipient: order.promRecipient,
          promDeclarationNumber: order.promDeclarationNumber,
          promTtnSource: order.promTtnSource,
          promTtnAccepted: order.promTtnAccepted,
          // ⚠️ promUnifiedStatus потрібен саме в СПИСКУ: з нього адмінка
          // рахує «не забрав» у статистиці клієнта, проходячи по всіх його
          // замовленнях. Брати його з promRaw не вийде — сире замовлення в
          // список свідомо не їде.
          promUnifiedStatus: order.promUnifiedStatus,
          promFreeDelivery: order.promFreeDelivery,
          promNpStatusCode: order.promNpStatusCode,
          promNpStatusText: order.promNpStatusText,
          promNpStatusUpdatedAt: order.promNpStatusUpdatedAt,
          // promRaw свідомо НЕ віддаємо: це сире замовлення Prom цілком, воно
          // нікому не потрібне в списку й роздуло б відповідь у кілька разів.
        };
        })
        
        res.status(200).json({
        result
      });
        
    
}

const getOrderById = async (req, res) => {
  console.log("getOrderById")
  const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }
  
    const order = await Order.findOne({numberOfOrder: req.params.id});

    res.status(200).json({
        result: order
      });
}

const get3dPrintOrders = async (req, res) => {
  console.log("get3dPrintOrders")
  const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }
  
  const orders = await Print3dOrder.find({}).sort({ numberOfOrder: -1 });

  res.status(200).json({
    result: orders
  });
};

const get3dPrintOrderById = async (req, res) => {
  console.log("get3dPrintOrderById")
  const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }
  
  const order = await Print3dOrder.findOne({ numberOfOrder: req.params.id });

  res.status(200).json({
    result: order
  });
};

const getQuickOrders = async (req, res) => {
  console.log("getQuickOrders")
  const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }
  
    const orders = await QuickOrder.find({}).sort({ numberOfOrder: -1 });

    res.status(200).json({
        result: orders
      });
}

const getQuickOrderById = async (req, res) => {
  console.log("getQuickOrderById")
  const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }
  
  const order = await QuickOrder.findOne({ numberOfOrder: req.params.id });

  res.status(200).json({
    result: order
  });
};

const getUsers = async (req, res) => {
  console.log("getUsers")
  const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }
  
  const users = await User.find(
    {},
    { password: 0, verificationToken: 0, token: 0 }
  ).sort({ createdAt: -1 });

  // _id: user._id,
  //   firstName: user.firstName,
  //   lastName: user.lastName,
  //   patronymic: user.patronymic,
  //   tel: user.tel,
  //   email: user.email,
  //   orders: user.orders,
  //   delivery: user.delivery,
  //   verifiedEmail: user.verifiedEmail,
  //   favorites: user.favorites,
  //   promoCodes: user.promoCodes
  
  res.status(200).json({
    users
  });
}

const getUserById = async (req, res) => {
  console.log("getUserById")
  const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const {id} = req.params
  
  const user = await User.findOne({_id: id}, {"password": 0,"verificationToken": 0, "token": 0});

  // _id: user._id,
  //   firstName: user.firstName,
  //   lastName: user.lastName,
  //   patronymic: user.patronymic,
  //   tel: user.tel,
  //   email: user.email,
  //   orders: user.orders,
  //   delivery: user.delivery,
  //   verifiedEmail: user.verifiedEmail,
  //   favorites: user.favorites,
  //   promoCodes: user.promoCodes
  
  res.status(200).json({
    user
  });
}

const getPromocode = async (req, res) => {
  console.log("getPromocode")

   const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const promo = await PromoCode.find({}).sort({ createdAt: -1 });
  

  if (!promo) {
    throw HttpError(500, 'Internal server eror, write code in DB');
  }

  res.status(200).json({
    promo
  });
}

const addPromocode = async (req, res) => {
  console.log("addPromocode")

   const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { name } = req.body;

  const oldCode = await PromoCode.findOne({ name })
  
  if (oldCode) {
    throw HttpError(409, 'Promocode with the same name already exists');
  }

  const promo = await PromoCode.create({...req.body});

  if (!promo) {
    throw HttpError(500, 'Internal server eror, write code in DB');
  }

  res.status(200).json({
    promo
  });
}

const updatePromocode = async (req, res) => {
  console.log("updatePromocode")

  const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { id } = req.params;

  const promo = await PromoCode.findByIdAndUpdate({ _id: id }, { ...req.body }, { new: true });

  if (!promo) {
    throw HttpError(500, 'Internal server eror, write code in DB');
  }

  res.status(200).json({
    promo
  });
};

const deletePromocode = async (req, res) => {
  console.log("deletePromocode")

   const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { id } = req.params;

  // Раніше тут стояла заборона видаляти код, який уже є в user.promoCodes.
  // Вона робила промокод невидаляним НАЗАВЖДИ після першого ж використання:
  // з трьох кодів у базі два не можна було прибрати взагалі.
  //
  // user.promoCodes — це історія використаних кодів, потрібна рівно для
  // одного: не дати клієнту застосувати той самий код двічі (див.
  // getPromoCode в controllers/orders.js). Видалення коду цю історію не
  // ламає — назва просто лишається в списку, а знижку за нею все одно вже
  // ніхто не отримає, бо самого коду більше немає.
  const promoDelete = await PromoCode.findByIdAndDelete({_id: id});

  if (!promoDelete) {
    throw HttpError(500, 'Internal server eror, write code in DB');
  }

  res.status(200).json({ id, message: "Delete successful" })

}

const deleteProduct = async (req, res) => {
  console.log("deleteProduct")

   const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { id } = req.params;

  const product = await Product.findOneAndDelete({codeOfGood: id});

  if (!product) {
    throw HttpError(500, 'Internal server eror, write code in DB');
  }

  res.status(200).json({ id, message: "Delete successful" })

}

const deleteZbirka = async (req, res) => {
  console.log("deleteProduct")

   const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { id } = req.params;

  const product = await ProductZbirky.findOneAndDelete({codeOfGood: id});

  if (!product) {
    throw HttpError(500, 'Internal server eror, write code in DB');
  }

  res.status(200).json({ id, message: "Delete successful" })

}

const getFeedback = async (req, res) => {
  console.log("getFeedback")

   const { token } = req.user;
  
  const admin = await Admin.findOne({ token })
    
  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const feedback = await FeedBack.find({}).sort({ createdAt: -1 })
  
  const result = feedback.map(i => {
    return {
      _id: i._id,
      numberOfApplication: i.numberOfOrder,
      name: i.name,
      tel: i.tel,
      comment: i.comment,
      createdAt: i.createdAt,
      updatedAt: i.updatedAt,
      isViewed: i.isViewed
    }
  })

  if (!feedback) {
    throw HttpError(500, 'Internal server eror, write code in DB');
  }

  res.status(200).json({
         result  
  });
}


// Зміна замовлення з адмінки: статус, ТТН, ручна знижка, склад кошика.
//
// Статуси йдуть суворим конвеєром, і він РІЗНИЙ залежно від способу оплати
// (див. helpers/orderStatus.js). Валідація стоїть тут, а не лише в UI:
// адмінка на Netlify може відстати від бека на Render, а перестрибнутий
// статус зіпсує і залишки на складі, і звітність дашборду.
const updateOrderById = async (req, res) => {

  const { token } = req.user;

  const admin = await Admin.findOne({ token })

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  // Поточний стан потрібен ДО оновлення: за ним перевіряємо дозволеність
  // переходу і вирішуємо, чи вже списаний товар.
  const current = await Order.findOne({ _id: req.params.id });

  if (!current) {
    throw HttpError(404, 'Order not found');
  }

  // ⚠️ Замовлення з Prom у Фазі 1 — ДЗЕРКАЛО, і редагувати його тут нема сенсу
  // навіть технічно: наступний прохід імпорту (кожні десять хвилин) затер би
  // правку назад значенням із Prom. Тобто менеджер побачив би, що зміна
  // «не зберігається», і шукав би баг там, де його немає.
  //
  // ⚠️ Перевірка на БЕКУ, а не лише ховання кнопок в адмінці: адмінка на
  // Netlify викладається руками й може відстати від бека, а список замовлень
  // шле назад увесь об'єкт — крок статусу зі списку пройшов би й без кнопок у
  // картці. Зміна статусів у Prom — окрема фаза.
  if (current.source === 'prom') {
    throw HttpError(409, 'Замовлення з Prom — лише для перегляду');
  }

  const { status, cartItems } = req.body;

  if (status && status !== current.status
      && !isTransitionAllowed(current.status, status, current.payment)) {
    throw HttpError(409, `Перехід «${current.status}» → «${status}» не дозволений`);
  }

  // deliveredAt і stockDeducted проставляє ВИКЛЮЧНО сервер. Значення з тіла
  // прибираємо: адмінка шле назад увесь об'єкт замовлення, отриманий з GET, і
  // без цих рядків клієнт міг би перезаписати дату доставки або збити
  // прапорець списання, а разом з ним і залишки на складі.
  const updateFields = { ...req.body };
  delete updateFields.deliveredAt;
  delete updateFields.stockDeducted;
  // ⚠️ Внутрішню примітку міняє ТІЛЬКИ окрема ручка (setOrderNote). Адмінка шле
  // сюди весь об'єкт замовлення, тож без цього рядка кожна зміна статусу
  // переписувала б примітку тим, що лежало в сторі, — зокрема стирала б щойно
  // збережену.
  delete updateFields.internalNote;
  // ⚠️ Те саме і для статусу посилки: його пише ВИКЛЮЧНО фоновий трекінг
  // (jobs/npTrackingJob.js). Відколи ці поля з'явились у списку замовлень,
  // адмінка шле їх назад при кожній зміні статусу — і без цих рядків крок
  // «Відправлено → Доставлено» зі списку затирав би те, що Пошта прислала
  // хвилину тому.
  // ⚠️ І посилки теж: ними керують власні ручки. Відколи вони з'явились у
  // списку замовлень, адмінка шле їх назад при кожній зміні статусу — без
  // цього рядка крок «Відправлено → Доставлено» зі списку затер би посилку,
  // створену хвилину тому в іншій вкладці.
  delete updateFields.parcels;

  // Передоплата перераховується, коли змінилась САМА СУМА замовлення.
  //
  // prepaymentAmount рахувався один раз — при створенні замовлення. Менеджер
  // же вносить ручну знижку вже в картці, і після неї передоплата лишалась від
  // старої суми: замовлення на 12 645 ₴ зі знижкою до 10 000 ₴ показувало
  // «передоплата 2 529 ₴ (20% від суми)», хоча 20% — це 2 000 ₴. Ця ж цифра
  // їхала клієнту в готовому тексті повідомлення.
  //
  // ⚠️ Перераховуємо ТІЛЬКИ при зміні `together` і тільки поки замовлення ще
  // не оплачене. Робити це на кожне збереження не можна: prepaymentAmount
  // навмисно заморожений (див. models/order.js), щоб пізніша зміна відсотка в
  // налаштуваннях не рухала суму в уже виставлених замовленнях. Тут сума
  // змінилась — тож і передоплата від неї має змінитись.
  const nextTogether = Number(updateFields.together);
  const togetherChanged =
    Number.isFinite(nextTogether) && nextTogether !== Number(current.together);
  const stillEditable =
    current.status === ORDER_STATUS.NEW ||
    current.status === ORDER_STATUS.AWAITING_PAYMENT;

  // Фактично внесена сума — ЄДИНИЙ випадок, коли передоплату диктує тіло
  // запиту.
  //
  // До цього моменту prepaymentAmount був прогнозом: відсоток від суми. У
  // момент підтвердження оплати він перестає бути прогнозом — клієнт міг
  // внести не ту суму, яку йому виставили (переказав рівну тисячу замість
  // 2 529 ₴), і далі все рахується від ФАКТУ: і решта накладеним у картці, і
  // {codAmount} у тексті для клієнта, і сума накладеного платежу в ТТН.
  //
  // ⚠️ Двері вузькі навмисно: лише накладений платіж, лише перехід в
  // «Оплачено» і лише з іншого статусу. Приймати це поле будь-коли не можна —
  // адмінка шле назад увесь об'єкт замовлення, і кожне збереження переписувало б
  // передоплату тим, що випадково лежало в сторі.
  const paidAmount = Number(updateFields.prepaymentAmount);
  const acceptsPaidAmount =
    current.payment === CASH_ON_DELIVERY &&
    status === ORDER_STATUS.PAID &&
    current.status !== ORDER_STATUS.PAID &&
    Number.isFinite(paidAmount) &&
    paidAmount >= 0;

  if (acceptsPaidAmount) {
    updateFields.prepaymentAmount = Math.round(paidAmount);
  } else if (togetherChanged && stillEditable) {
    const shopSettings = await loadSettings();

    updateFields.prepaymentAmount = calculatePrepayment(
      current.payment,
      nextTogether,
      shopSettings.prepaymentPercent
    );
  } else {
    // Поза цими двома випадками значення з тіла запиту не приймаємо взагалі:
    // зайвий шлях, яким клієнт міг би переписати суму передоплати, тут не
    // потрібен.
    delete updateFields.prepaymentAmount;
  }

  // ⚠️ Вимоги нижче стосуються перевізника, а не самовивозу: накладної, яку
  // можна відстежити, у самовивозі немає в принципі, і спільна вимога посилки
  // замикала такі замовлення в «Оплачено» назавжди — створити посилку нікуди, а
  // без неї крок уперед не пускав.
  //
  // ⚠️ Питаємо «чи це САМОВИВІЗ», а не «чи це Нова пошта». У базі лежать
  // замовлення зі старими написаннями типу доставки («НП» тощо), і звіряння з
  // однією каноничною назвою тихо зняло б вимогу ТТН з усіх них — найгірший
  // різновид помилки: нічого не ламається, просто перевірки більше немає.
  // Невідомий тип доставки лишається суворим; вільним стає лише той, що
  // самовивозом назвався прямо.
  const черезПошту = current.deliveryType !== САМОВИВІЗ;

  // У «Відправлено» пускаємо лише спаковане замовлення. Раніше тут вимагався
  // номер ТТН; тепер номери живуть у посилках, і питання стало прямішим: чи є
  // що відправляти. Пакують посилки в картці замовлення — секція доступна вже
  // з «Оплачено».
  const єПосилки = (current.parcels || []).some(parcel => parcel.ttn);

  if (status === ORDER_STATUS.SHIPPED && черезПошту && !єПосилки) {
    throw HttpError(
      400,
      'Для статусу «Відправлено» потрібна хоча б одна посилка з номером ТТН'
    );
  }

  // ⚠️ «Доставлено» РУКАМИ — лише коли Пошта підтвердила ВСІ посилки.
  //
  // Цей шлях проходить менеджер; автоматичний перехід живе в крон-джобі
  // (jobs/npTrackingJob.js), пише статус напряму через order.save() і сюди не
  // заходить — тобто ця перевірка його не стосується.
  //
  // Сенс: доставлене замовлення — кінцевий стан, з нього немає дороги назад
  // (isTransitionAllowed), і воно ж закриває статистику. Поставити його
  // наперед, «бо клієнту вже подзвонили», означає втратити і повернення, і
  // справжню дату вручення.
  //
  // ⚠️ Замовлення БЕЗ посилок не блокуємо: такі лишились з часів до посилок,
  // і перевіряти в них нема чого — інакше вони не закрились би ніколи.
  if (
    status === ORDER_STATUS.DELIVERED &&
    current.status !== ORDER_STATUS.DELIVERED &&
    черезПошту &&
    (current.parcels || []).length > 0 &&
    !allParcelsDelivered(current)
  ) {
    const усього = current.parcels.length;
    const отримано = deliveredCount(current);

    throw HttpError(
      400,
      усього > 1
        ? `Нова Пошта підтвердила отримання ${отримано} з ${усього} посилок. ` +
            'Статус «Доставлено» проставиться сам, коли приїдуть усі'
        : 'Нова Пошта ще не підтвердила отримання. ' +
            'Статус «Доставлено» проставиться сам, щойно клієнт забере посилку'
    );
  }

  // Списання складу перенесене з «В роботі» на «Оплачено»: гроші отримані —
  // товар закріплений за клієнтом. Прапорець не дає списати двічі, якщо
  // картку збережуть ще раз уже в тому самому статусі.
  if (status === ORDER_STATUS.PAID && !current.stockDeducted) {
    await applyStockChange(cartItems, -1, { orderId: current._id });
    updateFields.stockDeducted = true;
  }

  // Повернення на залишки — за ФАКТОМ списання, а не за статусом: скасувати
  // можуть і з «Оплачено», і з «Відправлено».
  if (status === ORDER_STATUS.CANCELLED && current.stockDeducted) {
    await applyStockChange(cartItems, 1, { orderId: current._id });
    updateFields.stockDeducted = false;
  }

  // Пишеться один раз — при першому переході в "Доставлено". Повторні
  // збереження вже доставленого замовлення дату не зсувають, інакше середній
  // час обробки поплив би від будь-якого редагування.
  if (status === ORDER_STATUS.DELIVERED && !current.deliveredAt) {
    updateFields.deliveredAt = new Date();
  }

  const order = await Order.findOneAndUpdate({ _id: req.params.id }, updateFields, { new: true });

  if (!order) {
    throw HttpError(500, 'Internal server eror, write code in DB');
  }

  // Журнал замовлення. Тільки ЗАПИС — нічого вище не чіпаємо.
  //
  // ⚠️ Місце обране навмисно: після того, як збереження вдалося, і ДО відповіді.
  // Раніше — писали б про зміну, якої могло не статись; пізніше, після
  // res.json, — робота після відповіді, а саме такі «хвости» в цьому контролері
  // вже коштували помилок. Обидва виклики ковтають збій (див. helpers/activities),
  // тож рядок у журналі не здатен зірвати збереження замовлення.
  //
  // ⚠️ Порівнюємо зі станом ДО оновлення (`current`), а не з тілом запиту:
  // адмінка шле назад увесь об'єкт замовлення, і `status` у ньому приходить
  // навіть тоді, коли менеджер правив зовсім інше поле.
  if (current.status !== order.status) {
    await logJournal(order._id, 'status', АВТО.status(current.status, order.status));
  }


  res.status(200).json({
    result: order
  });
};

// GET /api/adm/dashboard?period=month — усе для головної сторінки адмінки
// одним запитом. Кожен блок рахує MongoDB; сюди приїжджають готові числа та
// короткі списки, сирих замовлень у Node немає.
const getDashboard = async (req, res) => {
  const { token } = req.user;

  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { period = 'month', from, to, month } = req.query;
  const range = dashboard.resolvePeriod(period, from, to, month);

  if (!range) {
    throw HttpError(400, 'Invalid period range');
  }

  // Блоки незалежні один від одного — рахуємо паралельно, щоб дашборд
  // відкривався за один похід у базу по часу, а не за суму всіх агрегацій.
  const [
    totals,
    prevTotals,
    processing,
    prevProcessing,
    stuckOrders,
    promStuck,
    unpaidOnline,
    lowStock,
    ordersInWork,
    wholesaleCustomers,
    newVsReturning,
    revenueByCategory,
    paymentMethods,
    revenueByDay,
    promChannel,
    prevPromChannel,
  ] = await Promise.all([
    dashboard.aggregateTotals(Order, range.from, range.to),
    dashboard.aggregateTotals(Order, range.previous.from, range.previous.to),
    dashboard.aggregateProcessingTime(Order, range.from, range.to),
    dashboard.aggregateProcessingTime(Order, range.previous.from, range.previous.to),
    dashboard.aggregateStuckOrders(Order),
    dashboard.aggregatePromStuck(Order),
    dashboard.aggregateUnpaidOnline(Order),
    dashboard.aggregateLowStock(Product, ProductZbirky),
    dashboard.aggregateOrdersInWork(Order),
    dashboard.aggregateWholesaleCustomers(Order, range.from, range.to),
    dashboard.aggregateNewVsReturning(Order, range.from, range.to),
    dashboard.aggregateRevenueByCategory(Order, range.from, range.to),
    dashboard.aggregatePaymentMethods(Order, range.from, range.to),
    dashboard.aggregateRevenueByDay(Order, range.from, range.to),
    dashboard.aggregatePromChannel(Order, range.from, range.to),
    dashboard.aggregatePromChannel(Order, range.previous.from, range.previous.to),
  ]);

  // ⚠️ Пульс — ПО ВСІХ ПЛОЩАДКАХ разом (сайт + Prom). Доти верхні
  // картки показували лише сайт, хоча нижче, у картках каналів, поруч стояв
  // виторг Prom: «Виторг 17 000» над «Prom.ua 18 200» читалось як помилка
  // підрахунку, а не як «це різні зрізи».
  //
  // Розбивка по каналах нижче лишається незмінною — вона й далі бере ті самі
  // `totals` і `promChannel`.
  const pulseTotals = dashboard.sumChannels(totals, promChannel);
  const prevPulseTotals = dashboard.sumChannels(prevTotals, prevPromChannel);

  // Оптовість — статус клієнта, а не властивість періоду, тож один і той
  // самий список годує і бейдж «опт» у топі, і секцію зниклих.
  const wholesaleKeys = new Set(wholesaleCustomers.map(customer => customer._id));
  const inactiveCustomers = dashboard.selectInactiveWholesale(wholesaleCustomers);

  const topCustomers = await dashboard.aggregateTopCustomers(
    Order,
    range.from,
    range.to,
    wholesaleKeys
  );

  res.status(200).json({
    result: {
      period: {
        type: period,
        from: range.from,
        to: range.to,
        previousFrom: range.previous.from,
        previousTo: range.previous.to,
      },
      pulse: {
        // ⚠️ `count` — скільки замовлень дало цей виторг (те саме поле, що
        // й у часу обробки: «на скількох це пораховано»). Воно МЕНШЕ за
        // ordersCount, бо гроші рахуються з підтверджених оплат, а замовлення
        // — з усіх незаскасованих. Без цього числа середній чек читався б як
        // помилка: ділити показаний виторг на показану кількість замовлень
        // більше не можна.
        revenue: {
          value: pulseTotals.revenue,
          count: pulseTotals.paidOrdersCount,
          change: dashboard.percentChange(pulseTotals.revenue, prevPulseTotals.revenue),
        },
        ordersCount: {
          value: pulseTotals.ordersCount,
          change: dashboard.percentChange(
            pulseTotals.ordersCount,
            prevPulseTotals.ordersCount
          ),
        },
        avgCheck: {
          value: pulseTotals.avgCheck,
          count: pulseTotals.paidOrdersCount,
          change: dashboard.percentChange(pulseTotals.avgCheck, prevPulseTotals.avgCheck),
        },
        // hours === null означає "даних ще нема" (жодного замовлення з
        // deliveredAt у періоді), а не нуль годин.
        avgProcessingTime: {
          value: processing.hours,
          count: processing.count,
          change: dashboard.percentChange(processing.hours, prevProcessing.hours),
        },
      },
      // Канали продажу. ⚠️ Сайтові числа беруться з ТИХ САМИХ totals, що й
      // картки пульсу вище, а не рахуються вдруге: два запити на одне число
      // рано чи пізно розійшлись би, і власник побачив би в пульсі одне, а в
      // розбивці каналів інше — без жодного способу зрозуміти, яке правильне.
      //
      // ⚠️ У Prom є комісія й чистий дохід, у сайту їх немає — це не
      // забутий нуль, а різна природа каналу: платформа бере свій відсоток,
      // власний сайт — ні.
      channels: {
        site: {
          revenue: totals.revenue,
          ordersCount: totals.ordersCount,
          paidOrdersCount: totals.paidOrdersCount,
          avgCheck: totals.avgCheck,
          revenueChange: dashboard.percentChange(totals.revenue, prevTotals.revenue),
          ordersChange: dashboard.percentChange(totals.ordersCount, prevTotals.ordersCount),
        },
        prom: {
          revenue: promChannel.revenue,
          ordersCount: promChannel.ordersCount,
          paidOrdersCount: promChannel.paidOrdersCount,
          avgCheck: promChannel.avgCheck,
          commission: promChannel.commission,
          netRevenue: promChannel.netRevenue,
          revenueChange: dashboard.percentChange(
            promChannel.revenue,
            prevPromChannel.revenue
          ),
          ordersChange: dashboard.percentChange(
            promChannel.ordersCount,
            prevPromChannel.ordersCount
          ),
        },
      },
      alerts: {
        unpaidOnline,
        stuckOrders,
        // Застрягле в Prom — окремий список, а не домішка до stuckOrders:
        // станів там два своїх, і порада менеджеру інша (рушити статус у
        // Prom, а не подзвонити клієнту).
        promStuck,
        lowStock,
      },
      ordersInWork,
      topCustomers,
      inactiveCustomers,
      revenueByCategory,
      paymentMethods,
      customersNewVsReturning: newVsReturning,
      revenueByDay,
    },
  });
};





// Готовий текст повідомлення для клієнта: шаблон із налаштувань + підставлені
// дані замовлення.
//
// Окремий endpoint, а не поле у відповіді на зміну статусу: той самий текст
// потрібно показати ще й повторно, кнопкою в картці замовлення, без жодної
// зміни статусу. Один маршрут обслуговує обидва випадки.
//
// Статус приходить ПАРАМЕТРОМ, а не читається з бази: адмінка запитує текст
// одразу після збереження нового статусу, і покладатись на те, що запис уже
// видно наступному читанню, — це гонка.
const getOrderMessage = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const order = await Order.findOne({ numberOfOrder: req.params.numberOfOrder });

  if (!order) {
    throw HttpError(404, 'Order not found');
  }

  const status = req.query.status || order.status;
  const templateKey = getTemplateKey(order.payment, status);

  // Для «Нове» шаблону не існує — це не помилка, а нормальний стан: щойно
  // створеному замовленню клієнту ще нічого повідомляти.
  if (!templateKey) {
    return res.status(200).json({ result: { message: null, status, templateKey: null } });
  }

  const settings = toPlainSettings(await loadSettings());
  const template = settings.messageTemplates[templateKey];

  if (!template) {
    return res.status(200).json({ result: { message: null, status, templateKey } });
  }

  const message = renderTemplate(template, order, settings);

  res.status(200).json({
    result: { message: message || null, status, templateKey },
  });
};

// Налаштування магазину. Документ один на всю базу; якщо його ще немає —
// хелпер створює з дефолтами, тож розділ ніколи не відкривається порожнім.
const getShopSettings = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const settings = await loadSettings();

  res.status(200).json({ result: toPlainSettings(settings) });
};

const updateShopSettings = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const settings = await loadSettings();
  const {
    prepaymentPercent,
    requisites,
    messageTemplates,
    npSender,
    npDefaults,
    paymentMethods,
    chatTelegramEnabled,
    promAutoMessages,
  } = req.body;

  // ⚠️ Магазин без жодного способу оплати не може прийняти замовлення взагалі.
  // Перевірка тут, а не лише в адмінці: вона на Netlify й може відстати від
  // бека, а ціна помилки — сайт, який мовчки перестав продавати.
  if (paymentMethods !== undefined) {
    if (typeof paymentMethods !== 'object' || paymentMethods === null) {
      throw HttpError(400, 'paymentMethods має бути обʼєктом');
    }

    // Рахуємо від ПОТОЧНОГО стану з накладеною правкою: адмінка може надіслати
    // лише змінений перемикач, і судити про «лишився хоч один» за самим тілом
    // запиту означало б заборонити нормальні часткові збереження.
    const наступні = { ...getPaymentMethods(settings) };

    PAYMENT_METHOD_KEYS.forEach(key => {
      if (paymentMethods[key] !== undefined) {
        if (typeof paymentMethods[key] !== 'boolean') {
          throw HttpError(400, `paymentMethods.${key} має бути true або false`);
        }

        наступні[key] = paymentMethods[key];
      }
    });

    if (getEnabledKeys(наступні).length === 0) {
      throw HttpError(400, 'Має лишитись хоча б один спосіб оплати');
    }

    PAYMENT_METHOD_KEYS.forEach(key => {
      settings.paymentMethods[key] = наступні[key];
    });
  }

  // Сповіщення чату — простий прапорець: вимикає розсилку, не чіпаючи
  // дзеркало й бейдж в адмінці.
  if (chatTelegramEnabled !== undefined) {
    if (typeof chatTelegramEnabled !== 'boolean') {
      throw HttpError(400, 'chatTelegramEnabled має бути true або false');
    }

    settings.chatTelegramEnabled = chatTelegramEnabled;
  }

  // Автоповідомлення в чат Prom: три перемикачі й два строки.
  //
  // ⚠️ Числа перевіряються тут, а не лише в адмінці, з тієї самої причини, що
  // й відсоток передоплати: нуль робочих днів у підтвердженні — це обіцянка
  // клієнту, яку магазин точно не виконає, а нуль днів до прохання про відгук
  // означав би лист у ту ж хвилину, коли людина забрала коробку.
  if (promAutoMessages !== undefined) {
    if (typeof promAutoMessages !== 'object' || promAutoMessages === null) {
      throw HttpError(400, 'promAutoMessages має бути обʼєктом');
    }

    ['requisites', 'confirmation', 'review'].forEach(key => {
      if (promAutoMessages[key] === undefined) {
        return;
      }

      if (typeof promAutoMessages[key] !== 'boolean') {
        throw HttpError(400, `promAutoMessages.${key} має бути true або false`);
      }

      settings.promAutoMessages[key] = promAutoMessages[key];
    });

    [
      ['shippingDays', 1, 30, 'строк відправлення'],
      ['reviewDelayDays', 1, 60, 'затримка прохання про відгук'],
    ].forEach(([key, min, max, підпис]) => {
      if (promAutoMessages[key] === undefined) {
        return;
      }

      const значення = Number(promAutoMessages[key]);

      if (!Number.isInteger(значення) || значення < min || значення > max) {
        throw HttpError(400, `${підпис}: ціле число від ${min} до ${max}`);
      }

      settings.promAutoMessages[key] = значення;
    });
  }

  if (prepaymentPercent !== undefined) {
    const percent = Number(prepaymentPercent);

    // Відсоток бере участь у розрахунку грошей, тож перевіряємо тут, а не
    // покладаємось на UI: адмінка на Netlify може відстати від бека.
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      throw HttpError(400, 'prepaymentPercent має бути числом від 0 до 100');
    }

    settings.prepaymentPercent = percent;
  }

  if (requisites !== undefined) {
    if (typeof requisites !== 'string') {
      throw HttpError(400, 'requisites має бути рядком');
    }

    settings.requisites = requisites;
  }

  if (messageTemplates !== undefined) {
    if (typeof messageTemplates !== 'object' || messageTemplates === null) {
      throw HttpError(400, 'messageTemplates має бути обʼєктом');
    }

    // Записуємо ЛИШЕ відомі ключі: інакше будь-яка помилка в адмінці засмічує
    // документ полями, які ніхто ніколи не прочитає.
    const allowed = new Set(getAllTemplateKeys());

    Object.entries(messageTemplates).forEach(([key, value]) => {
      if (allowed.has(key) && typeof value === 'string') {
        settings.messageTemplates.set(key, value);
      }
    });
  }

  if (npSender !== undefined) {
    if (typeof npSender !== 'object' || npSender === null) {
      throw HttpError(400, 'npSender має бути обʼєктом');
    }

    // Білий список: усе інше з тіла ігнорується. Адмінка шле назад увесь
    // об'єкт налаштувань, і без цього в документ потрапляли б випадкові поля.
    const SENDER_KEYS = [
      'counterpartyRef',
      'counterpartyName',
      'contactRef',
      'contactName',
      'phone',
      'cityName',
      'warehouseName',
    ];

    SENDER_KEYS.forEach(key => {
      if (npSender[key] !== undefined) {
        if (typeof npSender[key] !== 'string') {
          throw HttpError(400, `npSender.${key} має бути рядком`);
        }

        settings.npSender[key] = npSender[key].trim();
      }
    });
  }

  if (npDefaults !== undefined) {
    if (typeof npDefaults !== 'object' || npDefaults === null) {
      throw HttpError(400, 'npDefaults має бути обʼєктом');
    }

    // Вага й обʼєм їдуть у Пошту як є, тож нуль або відʼємне число там
    // перетворилось би на її ж малозрозумілу відмову.
    ['weight', 'width', 'length', 'height'].forEach(key => {
      if (npDefaults[key] !== undefined) {
        const value = Number(npDefaults[key]);

        if (!Number.isFinite(value) || value <= 0) {
          throw HttpError(400, `npDefaults.${key} має бути додатним числом`);
        }

        settings.npDefaults[key] = value;
      }
    });

    if (npDefaults.description !== undefined) {
      if (typeof npDefaults.description !== 'string') {
        throw HttpError(400, 'npDefaults.description має бути рядком');
      }

      settings.npDefaults.description = npDefaults.description.trim();
    }
  }

  await settings.save();

  res.status(200).json({ result: toPlainSettings(settings) });
};

// ─── Клієнти CRM ────────────────────────────────────────────────────────────
//
// ⚠️ Це НЕ те саме, що getUsers нижче. Той віддає акаунти на сайті (`User`) —
// їх мають лише зареєстровані. Contact охоплює всіх, хто замовляв, і доданих
// руками. В адмінці вони живуть двома вкладками одного розділу.

// Скільки замовлень і на яку суму — щоб у списку було видно цінність клієнта.
//
// ⚠️ Шукаємо і за contactId, І за телефоном. Замовлення до появи CRM
// contactId не мають, і без другої умови картка клієнта показувала б порожню
// історію в того, хто замовляв роками.
async function loadContactOrders(contact) {
  const digits = contact.phones.map(phone => phone.digits).filter(Boolean);
  const умови = [{ contactId: contact._id }];

  if (digits.length > 0) {
    // Телефон у замовленні зберігається як введений, тож нормалізуємо на льоту
    // регуляркою по цифрах — індексу тут немає, але й замовлень на клієнта
    // одиниці.
    умови.push({ tel: { $in: digits.flatMap(вибірДляТелефону) } });
  }

  return Order.find({ $or: умови }).sort({ createdAt: -1 });
}

// Варіанти написання того самого номера, які трапляються в замовленнях.
function вибірДляТелефону(digits) {
  const без380 = digits.replace(/^380/, '');

  return [
    digits,
    `+${digits}`,
    `0${без380}`,
    new RegExp(`${без380}$`),
  ];
}

// Замовлення ВСІХ клієнтів воронки — одним запитом замість запиту на клієнта.
//
// getContacts дозволяє собі N запитів свідомо: там сторінка на 50. Дошка ж
// показує воронку цілком і не гортається — сотня оптовиків перетворилась би на
// сотню запитів при кожному відкритті вкладки.
async function loadOrdersTotals(contacts) {
  const заТелефоном = new Map();
  const варіантиТелефонів = [];
  const ids = contacts.map(contact => contact._id);
  const наші = new Set(ids.map(String));

  contacts.forEach(contact => {
    contact.phones.forEach(phone => {
      if (!phone.digits) {
        return;
      }

      заТелефоном.set(phone.digits, String(contact._id));
      варіантиТелефонів.push(...вибірДляТелефону(phone.digits));
    });
  });

  const orders = await Order.find({
    $or: [
      { contactId: { $in: ids } },
      ...(варіантиТелефонів.length > 0
        ? [{ tel: { $in: варіантиТелефонів } }]
        : []),
    ],
  }).select('contactId tel together createdAt');

  const підсумки = new Map();

  orders.forEach(order => {
    // ⚠️ Спершу пряма прив'язка, і лише потім телефон. Замовлення, що підходить
    // під обидві умови, інакше порахувалося б двічі. А прив'язка може вести й
    // до клієнта ПОЗА воронкою (спільний номер) — тоді падаємо назад на телефон.
    const прямо = order.contactId ? String(order.contactId) : null;
    const id =
      прямо && наші.has(прямо)
        ? прямо
        : заТелефоном.get(normalizePhone(order.tel));

    if (!id || !наші.has(id)) {
      return;
    }

    const поточне = підсумки.get(id) || {
      ordersCount: 0,
      ordersTotal: 0,
      lastOrderAt: null,
    };

    поточне.ordersCount += 1;
    поточне.ordersTotal += Number(order.together) || 0;

    // Дата найсвіжішого замовлення — за нею рахується «замовк» для Реанімації.
    if (!поточне.lastOrderAt || order.createdAt > поточне.lastOrderAt) {
      поточне.lastOrderAt = order.createdAt;
    }

    підсумки.set(id, поточне);
  });

  return підсумки;
}

// Порожні підсумки. Клієнт без жодного замовлення в мапі відсутній, і кожне
// місце інакше писало б свій власний `|| { ordersCount: 0, ... }`.
const БЕЗ_ЗАМОВЛЕНЬ = { ordersCount: 0, ordersTotal: 0, lastOrderAt: null };

// Підсумки одного клієнта — там, де дошка не потрібна (картка, зміна стадії).
async function загальнеПоЗамовленнях(contact) {
  const orders = await loadContactOrders(contact);

  return {
    ordersCount: orders.length,
    ordersTotal: orders.reduce((sum, order) => sum + (Number(order.together) || 0), 0),
    // loadContactOrders сортує від найновішого.
    lastOrderAt: orders.length > 0 ? orders[0].createdAt : null,
  };
}

const getContacts = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { search = '', type, kind, page = 1, limit = 50 } = req.query;

  // ⚠️ Фільтр БЕЗ типу. Саме з нього рахуються лічильники вкладок: питання на
  // них — «скільки з САЙТУ серед того, що я зараз шукаю», і домішувати туди
  // вибрану вкладку не можна. Тип додається лише до вибірки списку нижче.
  const filter = {};

  if (kind) filter.kind = kind;

  const query = String(search).trim();

  if (query) {
    // Пошук за номером має працювати в БУДЬ-ЯКОМУ написанні, тому цифри
    // шукаємо окремо від тексту.
    const digits = normalizePhone(query);
    const текст = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

    filter.$or = [
      { name: текст },
      { company: текст },
      { email: текст },
      ...(digits ? [{ 'phones.digits': digits }] : []),
    ];
  }

  const перPage = Math.min(Number(limit) || 50, 200);
  const пропустити = (Math.max(Number(page) || 1, 1) - 1) * перPage;

  const списковий = type ? { ...filter, type } : filter;

  // ⚠️ Лічильники рахує БАЗА, а не адмінка по отриманій сторінці. Рахунок по
  // сторінці був подвійно неправдивий: по-перше, він мінявся від вибраної
  // вкладки (на «Із сайту» вкладка «Додані вручну» показувала 0, бо в вибірці
  // ручних не було); по-друге, сторінка — це щонайбільше 50 записів, тож на
  // більшій базі цифри були б стелею, а не кількістю.
  const [contacts, total, all, site, manual, prom] = await Promise.all([
    Contact.find(списковий).sort({ updatedAt: -1 }).skip(пропустити).limit(перPage),
    Contact.countDocuments(списковий),
    Contact.countDocuments(filter),
    Contact.countDocuments({ ...filter, type: 'site' }),
    Contact.countDocuments({ ...filter, type: 'manual' }),
    // ⚠️ Покупці, уперше побачені в імпорті з Prom. Без власного лічильника
    // вони потрапляли б у «Усі», але в жодну вкладку — і сума вкладок не
    // сходилась би з «Усі» без жодного пояснення.
    Contact.countDocuments({ ...filter, type: PROM_SOURCE }),
  ]);

  // Підсумки по замовленнях — по одному запиту на клієнта сторінки. Сторінка
  // невелика, а зводити це в агрегацію довелось би через два різні способи
  // зв'язку (contactId і телефон), що читалось би гірше за користь.
  const result = await Promise.all(
    contacts.map(async contact => {
      const orders = await loadContactOrders(contact);

      return {
        ...contact.toObject(),
        primaryPhone: contact.primaryPhone(),
        ordersCount: orders.length,
        ordersTotal: orders.reduce((sum, order) => sum + (Number(order.together) || 0), 0),
      };
    })
  );

  res.status(200).json({ result, total, counts: { all, site, manual, prom } });
};

const getContactById = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const contact = await Contact.findById(req.params.id);

  if (!contact) {
    throw HttpError(404, 'Клієнта не знайдено');
  }

  const orders = await loadContactOrders(contact);

  res.status(200).json({
    result: {
      ...contact.toObject(),
      primaryPhone: contact.primaryPhone(),
      orders: orders.map(order => ({
        _id: order._id,
        numberOfOrder: order.numberOfOrder,
        createdAt: order.createdAt,
        status: order.status,
        payment: order.payment,
        together: order.together,
        // Прив'язане явно чи знайдене за телефоном — менеджеру варто бачити
        // різницю: друге можна закріпити ручною прив'язкою.
        linked: String(order.contactId || '') === String(contact._id),
      })),
      ordersCount: orders.length,
      ordersTotal: orders.reduce((sum, order) => sum + (Number(order.together) || 0), 0),
      // ⚠️ Рахує БЕК, а не адмінка. Участь у воронці залежить від дат замовлень
      // (сплячий оптовик), і другий розрахунок у браузері розійшовся б із
      // дошкою: клієнт був би на ній, а картка не показувала б стадію.
      inFunnel: isInFunnel(contact, {
        ordersCount: orders.length,
        lastOrderAt: orders.length > 0 ? orders[0].createdAt : null,
      }),
    },
  });
};

// Поля, які адмінка має право записати. Усе інше з тіла ігнорується: форма
// шле назад увесь об'єкт, і без білого списку в документ потрапляло б сміття.
function pickContactFields(body) {
  const fields = {};

  ['name', 'email', 'company', 'note', 'type', 'kind'].forEach(key => {
    if (body[key] !== undefined) {
      if (typeof body[key] !== 'string') {
        throw HttpError(400, `${key} має бути рядком`);
      }

      fields[key] = body[key].trim();
    }
  });

  if (fields.type && !['site', 'manual'].includes(fields.type)) {
    throw HttpError(400, 'type має бути site або manual');
  }

  if (fields.kind && !['retail', 'wholesale'].includes(fields.kind)) {
    throw HttpError(400, 'kind має бути retail або wholesale');
  }

  if (body.phones !== undefined) {
    if (!Array.isArray(body.phones)) {
      throw HttpError(400, 'phones має бути масивом');
    }

    fields.phones = body.phones
      .map(phone => ({
        number: String(phone && phone.number ? phone.number : '').trim(),
        isPrimary: Boolean(phone && phone.isPrimary),
      }))
      .filter(phone => phone.number);
  }

  return fields;
}

const createContact = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const fields = pickContactFields(req.body);

  if (!fields.name) {
    throw HttpError(400, 'Вкажіть імʼя клієнта');
  }

  // Створений руками — за замовчуванням саме такий тип, якщо не сказано інше.
  const contact = await Contact.create({ type: 'manual', ...fields });

  // ⚠️ Стартову стадію більше не рахуємо. Раніше клієнт із наявними покупками
  // одразу ставав «Співпрацюємо»; тепер такий у воронку просто НЕ потрапляє —
  // вона лише для тих, хто ще нічого не купив. Усі, хто на дошку заходить,
  // заходять у «Новий лід» — це значення поля за замовчуванням.
  const totals = await загальнеПоЗамовленнях(contact);

  res
    .status(201)
    .json({ result: { ...contact.toObject(), inFunnel: isInFunnel(contact, totals) } });
};

const updateContact = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const contact = await Contact.findById(req.params.id);

  if (!contact) {
    throw HttpError(404, 'Клієнта не знайдено');
  }

  Object.assign(contact, pickContactFields(req.body));

  // ⚠️ Стадію при зміні типу/виду більше не чіпаємо. Раніше клієнт, якого
  // позначали оптовиком, отримував стартову стадію за наявністю покупок; тепер
  // покупки просто тримають його поза воронкою, і рахувати нічого.
  //
  // save(), а не findByIdAndUpdate: нормалізація телефонів живе в pre-validate
  // моделі, і оновлення повз документ її оминуло б.
  await contact.save();

  res.status(200).json({ result: contact });
};

const deleteContact = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const contact = await Contact.findById(req.params.id);

  if (!contact) {
    throw HttpError(404, 'Клієнта не знайдено');
  }

  // ⚠️ Замовлення НЕ видаляємо — лише відв'язуємо. Видалення картки клієнта не
  // має знищувати історію продажів.
  await Order.updateMany({ contactId: contact._id }, { $set: { contactId: null } });
  await contact.deleteOne();

  res.status(200).json({ result: { _id: contact._id } });
};

// Початок сьогоднішнього дня. Нагадування порівнюються з «<= зараз», тож час у
// даті лише заважав би: виставлене о 14:00 «на сьогодні» до обіду не спрацювало б.
const початокДня = () => {
  const дата = new Date();

  дата.setHours(0, 0, 0, 0);

  return дата;
};

// Вхід оптовика в Реанімацію — рівно один раз за епізод мовчання.
//
// ⚠️ Це ЗАПИС під час читання дошки, і зроблено так свідомо. «Замовк» — не
// подія, а її відсутність: жоден виклик у системі не настає в момент, коли
// клієнт перестав замовляти, тож зафіксувати це можна лише тоді, коли хтось
// дивиться. Cron у проєкті немає.
//
// ⚠️ `reactivationSince` — сторож одноразовості, а не ознака належності до
// колонки (та рахується на льоту). Без нього кожне відкриття дошки
// перезаписувало б `nextContactDate` на сьогодні й затирало дату, яку менеджер
// виставив руками.
async function позначитиРеанімацію(contact, днів) {
  if (contact.reactivationSince) {
    return;
  }

  contact.reactivationSince = new Date();

  // Дату менеджера не чіпаємо: якщо він уже домовився передзвонити в п'ятницю,
  // «сьогодні» з автомата зіпсувало б домовленість.
  if (!contact.nextContactDate) {
    contact.nextContactDate = початокДня();
  }

  await contact.save();
  await logAuto(contact._id, АВТО.reactivation(днів));
}

// Вихід із Реанімації: клієнт або знову замовив, або мовчить понад 60 днів.
//
// ⚠️ Нагадування знімаємо разом із позначкою. Воно належало саме цьому епізоду
// мовчання: людина купила — дзвонити «ви давно не замовляли» вже безглуздо, а
// висіти в блоці «сьогодні звʼязатися» воно буде доти, доки хтось не прибере.
async function зняти3Реанімації(contact) {
  if (!contact.reactivationSince) {
    return;
  }

  contact.reactivationSince = null;
  contact.nextContactDate = null;

  await contact.save();
}

// Дошка воронки: потенційні клієнти + сплячі оптовики, згруповані за стадією.
//
// ⚠️ Воронка — про шлях ДО першої покупки. Хто купив, з дошки виходить і живе у
// списку клієнтів; інакше дошка з часом перетворилась би на другий, гірший
// список усієї бази. Єдиний виняток — оптовик, який замовк: він повертається
// окремим входом «Реанімація».
//
// Повертаємо ВСІ стадії, зокрема порожні: колонка без клієнтів — теж
// інформація («пропозицій ніхто не чекає»), а дошка, у якої колонки то
// з'являються, то зникають, читається як зламана.
const getFunnel = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const кандидати = await Contact.find(FUNNEL_CANDIDATES).sort({ updatedAt: -1 });
  const підсумки = await loadOrdersTotals(кандидати);

  const board = Object.fromEntries(FUNNEL_STAGES.map(stage => [stage, []]));

  for (const contact of кандидати) {
    const totals = підсумки.get(String(contact._id)) || БЕЗ_ЗАМОВЛЕНЬ;
    const спить = isSleeping(contact, totals.lastOrderAt);

    // Епізод мовчання скінчився — прибираємо позначку, навіть якщо клієнт
    // взагалі виходить із воронки: інакше при наступному засинанні він уже
    // вважався б позначеним і не отримав би нагадування.
    if (!спить && contact.reactivationSince) {
      await зняти3Реанімації(contact);
    }

    if (!isInFunnel(contact, totals)) {
      continue;
    }

    // ⚠️ Сплячий іде в «Реанімацію» НЕЗАЛЕЖНО від збереженої стадії. Стадія в
    // нього лишилась із часів, коли він був лідом, і показувати оптовика з
    // трьома покупками в «Новий лід» означало б брехати про те, де він у
    // стосунках із магазином.
    const stage = спить
      ? 'reactivation'
      : FUNNEL_STAGES.includes(contact.funnelStage)
      ? contact.funnelStage
      : FUNNEL_STAGES[0];

    if (спить) {
      await позначитиРеанімацію(contact, днівВід(totals.lastOrderAt));
    }

    board[stage].push({
      _id: contact._id,
      name: contact.name,
      company: contact.company,
      type: contact.type,
      kind: contact.kind,
      funnelStage: stage,
      primaryPhone: contact.primaryPhone(),
      nextContactDate: contact.nextContactDate,
      lostReason: contact.lostReason,
      // Скільки днів мовчить — головне число картки в «Реанімації».
      silentDays: спить ? днівВід(totals.lastOrderAt) : null,
      ...totals,
    });
  }

  res.status(200).json({ result: board, reminders: await зібратиНагадування() });
};

// Кого час набрати: дата настала або вже минула.
//
// ⚠️ Їде разом із дошкою, а не окремим запитом. Блок нагадувань живе вгорі тієї
// самої сторінки, і другий круговий запит заради списку з трьох рядків дав би
// видиме мигтіння там, де все могло приїхати одразу.
//
// ⚠️ Беремо ВСІХ, у кого настала дата, — навіть тих, кого на дошці немає. Клієнт
// міг купити й вийти з воронки, поки домовленість передзвонити лишалась; забути
// про неї через те, що картка зникла, — саме те, чого нагадування й мають не
// допустити.
async function зібратиНагадування() {
  const clients = await Contact.find({
    nextContactDate: { $ne: null, $lte: new Date() },
  })
    .sort({ nextContactDate: 1 })
    .limit(50);

  return clients.map(contact => ({
    _id: contact._id,
    name: contact.name,
    company: contact.company,
    primaryPhone: contact.primaryPhone(),
    nextContactDate: contact.nextContactDate,
    // Звідки взялось нагадування — щоб менеджер знав, з чим дзвонить.
    reason: contact.reactivationSince
      ? 'reactivation'
      : contact.funnelStage === 'lost'
      ? 'lost'
      : 'manual',
    lostReason: contact.lostReason,
  }));
}

// Зміна стадії — і з дошки, і з картки клієнта.
const setContactStage = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { funnelStage, nextContactDate, lostReason } = req.body;

  if (!FUNNEL_STAGES.includes(funnelStage)) {
    throw HttpError(400, 'Невідома стадія воронки');
  }

  const contact = await Contact.findById(req.params.id);

  if (!contact) {
    throw HttpError(404, 'Клієнта не знайдено');
  }

  // ⚠️ Стадію отримують лише учасники воронки. Інакше клієнт, який давно купує,
  // тихо отримав би стадію, якої ніде не видно, — і ніхто б не зрозумів,
  // звідки вона взялась, якби він колись повернувся на дошку.
  const totals = await загальнеПоЗамовленнях(contact);

  if (!isInFunnel(contact, totals)) {
    throw HttpError(
      400,
      'У воронці лише потенційні клієнти (ще без замовлень) і сплячі оптовики'
    );
  }

  const попередня = contact.funnelStage;

  contact.funnelStage = funnelStage;

  // ⚠️ Причина відмови й дата повернення живуть РІВНО поки клієнт у «Відмові».
  // Повернули в роботу — обидва поля чистяться: «відмовив, бо дорого» біля
  // клієнта, з яким знову ведуть перемовини, дезінформує, а нагадування
  // передзвонити стосувалось саме тієї відмови.
  if (funnelStage === 'lost') {
    contact.lostReason =
      typeof lostReason === 'string' && lostReason.trim()
        ? lostReason.trim()
        : null;

    if (nextContactDate) {
      const дата = new Date(nextContactDate);

      if (Number.isNaN(дата.getTime())) {
        throw HttpError(400, 'Некоректна дата повторного контакту');
      }

      contact.nextContactDate = дата;
    } else {
      contact.nextContactDate = null;
    }
  } else {
    contact.lostReason = null;
    contact.nextContactDate = null;
  }

  await contact.save();

  if (попередня !== funnelStage) {
    await logAuto(contact._id, АВТО.stage(попередня, funnelStage));
  }

  res.status(200).json({ result: contact });
};

// Створення накладної в Пошті для ОДНІЄЇ посилки.
//
// ⚠️ Винесено окремо, бо цим користуються дві ручки: нова (посилки) і стара
// (create-ttn), яку лишили робочою заради сумісності з ще не оновленою
// адмінкою. Дві копії цієї логіки розійшлися б на першій же правці payload.
//
// Повертає { ttn, ttnRef, ... } або кидає NovaPoshtaError / HttpError.
async function створитиНакладну({ order, settings, manual, адреса, отримувач }) {
  // Адреса отримувача відновлюється з ТЕКСТУ: Ref у сайтовому замовленні не
  // зберігався, а назви Пошти однозначні.
  //
  // ⚠️ Для замовлень з Prom цей шлях не годиться: там адреса приходить у
  // власному форматі, який із довідником Пошти не зіставляється, зате є
  // готові Ref-и. Тому все, що йде ПІСЛЯ пошуку адреси, винесено спільним у
  // helpers/ttn.js, а тут лишилось рівно «знайти за назвою».
  const city = await resolveCityRef(адреса.cityName);
  const warehouse = await resolveWarehouse(адреса.cityName, адреса.warehouseName);

  return створитиНакладнуЗаАдресою({ order, settings, manual, city, warehouse, отримувач });
}

// Куди і кому їде ця посилка.
//
// ⚠️ Клієнтська адреса — за замовчуванням, і саме вона потрібна в дев'яти
// випадках із десяти. «Інша» вимагає повного набору: місто, відділення, ім'я й
// телефон.半-заповнена адреса гірша за жодної: Пошта створить накладну на
// когось не того, і це коштує грошей.
function розібратиОтримувача(order, recipient = {}) {
  const своя = recipient.useClientAddress === false;

  if (!своя) {
    return {
      recipient: { useClientAddress: true },
      адреса: { cityName: order.city, warehouseName: order.warehouse },
      отримувач: {
        firstName: order.firstName,
        lastName: order.lastName,
        phone: order.tel,
      },
    };
  }

  const cityName = String(recipient.cityName || '').trim();
  const warehouseName = String(recipient.warehouseName || '').trim();

  // ⚠️ ПІБ приходить ТРЬОМА полями. Раніше це був один рядок, який ділився по
  // першому пробілу («прізвище — решта»), тож «Іван Петренко» давало прізвище
  // Іван та ім'я Петренко. Накладна виписувалась на неіснуючу людину, і
  // з'ясовувалось це у відділенні, куди клієнт уже приїхав.
  //
  // Старий однорядковий `name` ще приймаємо: адмінка деплоїться окремо, і поки
  // вона стара, посилки мусять створюватись.
  const { lastName, firstName, middleName } = розібратиПІБ(recipient);

  const сирийТелефон = String(recipient.phone || '').trim();

  // ⚠️ Спершу — чи все ЗАПОВНЕНО, одним повідомленням. Півзаповнена адреса
  // гірша за жодну: Пошта створить накладну на когось не того, і це коштує
  // грошей. Скаржитись на поля по черзі означало б водити менеджера по формі
  // кругами.
  if (!lastName || !firstName || !сирийТелефон || !cityName || !warehouseName) {
    throw HttpError(
      400,
      'Для іншої адреси потрібні прізвище, імʼя, телефон, місто й відділення'
    );
  }

  // І лише потім — чи телефон узагалі телефон.
  //
  // ⚠️ Кажемо, ЯКИЙ номер очікуємо. «Невірний телефон» лишає менеджера гадати,
  // чи справа в пробілах, чи в коді країни.
  const phone = toUaPhone(сирийТелефон);

  if (!phone) {
    throw HttpError(
      400,
      'Телефон отримувача має бути українським номером, напр. +380671234567'
    );
  }

  const name = [lastName, firstName, middleName].filter(Boolean).join(' ');

  return {
    recipient: {
      useClientAddress: false,
      lastName,
      firstName,
      middleName,
      name,
      phone,
      cityName,
      warehouseName,
    },
    адреса: { cityName, warehouseName },
    отримувач: { lastName, firstName, middleName, phone },
  };
}

// ПІБ отримувача з тіла запиту.
//
// Нова адмінка шле три поля. Стара шле один рядок `name` — його ділимо як
// раніше, щоб посилки створювались і до її викладки.
function розібратиПІБ(recipient) {
  const поле = ключ => String(recipient[ключ] || '').trim().replace(/\s+/g, ' ');

  const lastName = поле('lastName');
  const firstName = поле('firstName');

  if (lastName || firstName) {
    return { lastName, firstName, middleName: поле('middleName') };
  }

  const частини = поле('name').split(' ').filter(Boolean);

  return {
    lastName: частини[0] || '',
    firstName: частини[1] || частини[0] || '',
    middleName: частини.slice(2).join(' '),
  };
}

// Стан трекінгу Нової Пошти.
//
// ⚠️ Навіщо окрема ручка. Крон живе ВСЕРЕДИНІ веб-процесу: якщо процес спить,
// перезапускається чи впав, щогодинний прохід просто не відбувається — мовчки.
// Зовні це виглядає не як поломка, а як «Пошта не оновлює статуси», і відрізнити
// одне від одного не було жодного способу, крім читання логів Render. Тепер
// видно дату останнього проходу і його підсумок.
const getNpTrackingStatus = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const lock = await CronLock.findById(ЗАМОК_ТРЕКІНГУ).lean();

  // Скільки посилок зараз чекають на статус — щоб було з чим порівняти
  // «перевірено N» з останнього проходу.
  // ⚠️ Той самий набір статусів, що й у вибірці крона (jobs/npTrackingJob.js).
  // Розійдуться — цифра тут почне розповідати не про той прохід.
  const активні = await Order.countDocuments({
    status: {
      $in: [ORDER_STATUS.PAID, ORDER_STATUS.SHIPPED, ORDER_STATUS.DELIVERED],
    },
    parcels: { $elemMatch: { ttn: { $nin: [null, ''] } } },
  });

  res.status(200).json({
    result: {
      schedule: РОЗКЛАД_ТРЕКІНГУ,
      timezone: ЧАСОВИЙ_ПОЯС_ТРЕКІНГУ,
      running: Boolean(lock && lock.running),
      startedAt: (lock && lock.startedAt) || null,
      finishedAt: (lock && lock.finishedAt) || null,
      lastResult: (lock && lock.lastResult) || '',
      activeOrders: активні,
    },
  });
};

// ─── Prom.ua ──────────────────────────────────────────────────────────────

// Запустити імпорт із Prom негайно — кнопка «Оновити з Prom» в адмінці.
//
// ⚠️ Прохід той самий, що в крона, а не його копія. Друга реалізація «як у
// крона, але з ручки» розійшлася б із ним на першій же правці, і кнопка
// почала б робити не те, що відбувається саме по собі.
//
// ⚠️ Замок спільний із кроном (runPromImport бере його сам). Якщо прохід уже
// йде, повертаємо skipped, а не 409: натиснути кнопку в ту саму хвилину, коли
// спрацював крон, — не помилка користувача, і показувати йому помилку не за що.
const syncPromOrders = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const підсумок = await runPromImport();

  if (підсумок.skipped) {
    res.status(200).json({
      result: { skipped: true, message: 'Синхронізація вже йде — зачекайте' },
    });

    return;
  }

  res.status(200).json({
    result: {
      skipped: false,
      created: підсумок.нових,
      updated: підсумок.оновлених,
      skippedDrafts: підсумок.пропущено,
      seen: підсумок.побачено,
      errors: підсумок.помилок,
    },
  });
};

// Коли імпорт проходив востаннє і чим закінчив. Без цього «замовлення з Prom
// не з'являються» і «крон не запускався» виглядають однаково — та сама
// причина, що й у getNpTrackingStatus.
const getPromSyncStatus = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const [lock, settings, замовлень] = await Promise.all([
    CronLock.findById(ЗАМОК_PROM).lean(),
    loadSettings(),
    Order.countDocuments({ source: PROM_SOURCE }),
  ]);

  res.status(200).json({
    result: {
      schedule: РОЗКЛАД_PROM,
      timezone: ЧАСОВИЙ_ПОЯС_ТРЕКІНГУ,
      running: Boolean(lock && lock.running),
      startedAt: (lock && lock.startedAt) || null,
      finishedAt: (lock && lock.finishedAt) || null,
      lastResult: (lock && lock.lastResult) || '',
      lastPromSyncAt: settings.lastPromSyncAt || null,
      promOrders: замовлень,
    },
  });
};

// Додати посилку до замовлення.
const createOrderParcel = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const order = await Order.findOne({ numberOfOrder: req.params.numberOfOrder });

  if (!order) {
    throw HttpError(404, 'Замовлення не знайдено');
  }

  const {
    items,
    recipient: сирийОтримувач,
    weight,
    width,
    length,
    height,
    seatsAmount,
    cost,
    description,
    codAmount,
    method = 'auto',
    ttn: ручнийTtn,
  } = req.body;

  // ⚠️ Обмеження тепер НЕ «чи є ттн», а «чи лишились нерозподілені товари».
  // Саме тому «Відправлено» більше не блокує створення: друга коробка того
  // самого замовлення — це нормальний випадок, а не помилка.
  let позиції;

  try {
    позиції = перевіритиПозиції(order, items);
  } catch (error) {
    throw HttpError(400, error.message);
  }

  const { recipient, адреса, отримувач } = розібратиОтримувача(order, сирийОтримувач);

  const посилка = {
    items: позиції,
    recipient,
    method: method === 'manual' ? 'manual' : 'auto',
    codAmount: null,
  };

  // Наложка — рівно та, яку ввів менеджер. Автоматичної підказки тут немає
  // свідомо: при кількох коробках ділити суму замовлення між ними може лише
  // людина.
  // ⚠️ Накладений платіж має сенс ЛИШЕ для замовлень із таким способом оплати.
  // Решта вже оплачені, і зібрати з клієнта гроші ще раз — це стягнути двічі.
  // Адмінка поля для них навіть не показує; тут — щоб цей шлях не лишався
  // відкритим із будь-якого іншого клієнта.
  const наложка = Number(codAmount);

  if (
    order.payment === CASH_ON_DELIVERY &&
    Number.isFinite(наложка) &&
    наложка > 0
  ) {
    посилка.codAmount = Math.round(наложка);
  }

  if (посилка.method === 'manual') {
    const номер = String(ручнийTtn || '').trim();

    if (!номер) {
      throw HttpError(400, 'Введіть номер ТТН');
    }

    посилка.ttn = номер;
  } else {
    const settings = await loadSettings();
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

    const manual = {
      weight: positive(weight, 'Вага'),
      width: positive(width, 'Ширина'),
      length: positive(length, 'Довжина'),
      height: positive(height, 'Висота'),
      seatsAmount: Math.max(1, Math.trunc(Number(seatsAmount) || 1)),
      cost: Math.max(0, Math.round(Number(cost) || 0)),
      description: String(description || '').trim(),
      codAmount: посилка.codAmount || 0,
    };

    if (!manual.description) {
      throw HttpError(400, 'Опис відправлення обовʼязковий');
    }

    try {
      const створена = await створитиНакладну({
        order,
        settings,
        manual,
        адреса,
        отримувач,
      });

      посилка.ttn = створена.ttn;
      посилка.ttnRef = створена.ttnRef;
    } catch (error) {
      if (error instanceof NovaPoshtaError) {
        throw HttpError(422, error.errors.join('; '));
      }

      throw error;
    }
  }

  order.parcels.push(посилка);
  await order.save();

  const створена = order.parcels[order.parcels.length - 1];

  await logJournal(
    order._id,
    'ttn',
    `Посилка ${order.parcels.length}: ТТН ${створена.ttn}` +
      (посилка.method === 'manual' ? ' (введена вручну)' : '')
  );

  // ⚠️ Статус рухаємо ПІСЛЯ запису про ТТН, щоб у журналі спершу стояла
  // причина, а вже під нею наслідок. Правило живе в helpers/shipping.js —
  // те саме, яким користуються крон і разовий скрипт.
  //
  // ⚠️ Віддаємо статус у відповіді. Адмінка не перечитує замовлення після
  // створення посилки, і без цього менеджер бачив би в шапці старий статус,
  // поки не оновить сторінку, — тобто вирішив би, що автоперехід не працює.
  await позначитиВідправленим(order);

  res.status(201).json({
    result: {
      parcel: створена,
      fulfillment: getFulfillment(order),
      status: order.status,
    },
  });
};

// ── Автоповідомлення в чат Prom ────────────────────────────────────────────
//
// Чернетку готує крон (jobs/promAutoMessagesJob), а надсилає людина — ці дві
// ручки і є тією людиною.

// Спільна частина обох ручок: знайти замовлення Prom і перевірити тип.
async function взятиЗамовленняДляПовідомлення(req) {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const order = await Order.findOne({ numberOfOrder: req.params.numberOfOrder });

  if (!order) {
    throw HttpError(404, 'Замовлення не знайдено');
  }

  // ⚠️ Писати ми вміємо лише в чат Prom. Для сайтового замовлення така кнопка
  // не має з'являтись узагалі, але ручка мусить відмовити самостійно: адмінка
  // живе окремим деплоєм і може відставати від бека.
  if (order.source !== PROM_SOURCE) {
    throw HttpError(400, 'Автоповідомлення працюють лише для замовлень із Prom');
  }

  const тип = String(req.body.type || '');

  if (!Object.values(ТИП_ПОВІДОМЛЕННЯ).includes(тип)) {
    throw HttpError(400, 'Невідомий тип повідомлення');
  }

  return { order, тип };
}

// Зберегти відредагований менеджером текст, не надсилаючи.
const saveAutoMessage = async (req, res) => {
  const { order, тип } = await взятиЗамовленняДляПовідомлення(req);
  const стан = (order.autoMessages && order.autoMessages[тип]) || {};

  if (стан.status === 'sent') {
    throw HttpError(400, 'Це повідомлення вже надіслано — змінити його не можна');
  }

  const текст = String(req.body.text || '').trim();

  if (!текст) {
    throw HttpError(400, 'Текст порожній');
  }

  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        [`autoMessages.${тип}.text`]: текст,
        // ⚠️ Прапорець правки потрібен крону: відредаговану чернетку він
        // більше не перемальовує з шаблону, навіть якщо шаблон змінився.
        [`autoMessages.${тип}.edited`]: true,
        [`autoMessages.${тип}.status`]: 'pending',
      },
    }
  );

  const оновлене = await Order.findById(order._id);

  res.status(200).json({ result: { autoMessages: оновлене.autoMessages } });
};

// Надіслати чернетку в чат Prom.
const sendAutoMessage = async (req, res) => {
  const { order, тип } = await взятиЗамовленняДляПовідомлення(req);
  const текст = String(req.body.text || '').trim();

  try {
    const наслідок = await надіслатиАвтоПовідомлення(order, тип, { текст });

    if (наслідок.вже) {
      throw HttpError(400, 'Це повідомлення вже надіслано');
    }
  } catch (error) {
    if (error.status) {
      throw error;
    }

    // ⚠️ Текст від Prom показуємо менеджеру, а не ховаємо за «сталася
    // помилка»: там або «Order not found», або межа довжини — і в обох
    // випадках зрозуміло, що робити далі.
    console.error(
      `[авто-чат] №${order.numberOfOrder}: не надіслано «${тип}»: ${error.message}`
    );
    throw HttpError(502, `Prom не прийняв повідомлення: ${error.message}`);
  }

  const оновлене = await Order.findById(order._id);

  await logJournal(
    order._id,
    'chat',
    `Надіслано в чат Prom: ${ПІДПИС_ПОВІДОМЛЕННЯ[тип] || тип}`
  );

  res.status(200).json({ result: { autoMessages: оновлене.autoMessages } });
};

// Повнота відправлення — скільки товарів розподілено по посилках.
const getOrderFulfillment = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const order = await Order.findOne({ numberOfOrder: req.params.numberOfOrder });

  if (!order) {
    throw HttpError(404, 'Замовлення не знайдено');
  }

  res.status(200).json({ result: getFulfillment(order) });
};

// Скидання ТТН — розблокувати створення нової, коли поточна недійсна.
//
// ⚠️ ГОЛОВНЕ: будь-яка невизначеність веде до ПИТАННЯ менеджеру, а не до тихого
// скидання. Накладна може бути живою й оплаченою; стерти номер у себе — не те
// саме, що скасувати її в Пошті, і різницю між цими двома діями магазин
// відчуває грошима. Тому тихо скидаємо лише те, що напевно мертве.
//
// Порядок:
//   1. Номера немає — нічого робити (ідемпотентність).
//   2. Менеджер уже підтвердив — скидаємо локально, як він і просив.
//   3. Питаємо Пошту про статус:
//      • код 2 або 3 (видалено / не знайдено) — накладна мертва, скидаємо тихо;
//      • жива — пробуємо видалити в Пошті:
//          – вийшло: скидаємо;
//          – відмова: НЕ скидаємо, повертаємо текст Пошти й чекаємо
//            підтвердження;
//      • Пошта не відповіла — теж не скидаємо, питаємо.
const МЕРТВІ_КОДИ = ['2', '3'];

// Прибрати посилку із замовлення.
//
// ⚠️ Посилка ВИДАЛЯЄТЬСЯ, а не спустошується: її товари мусять повернутись у
// нерозподілені, інакше менеджер не зможе покласти їх у нову коробку, і
// замовлення застрягне з «не всі товари відправлені» назавжди.
//
// ⚠️ Статус замовлення, stockDeducted і deliveredAt НЕ чіпаємо. Скидання
// номера — не скасування відправлення: чи повертати замовлення назад, вирішує
// менеджер окремою дією.
async function скинутиПосилку(order, parcel, reason, текстПричини) {
  const попередній = parcel.ttn;
  const номерУСписку = order.parcels.findIndex(p => String(p._id) === String(parcel._id)) + 1;

  // ⚠️ Посилка зникає разом зі своїм статусом — інакше крон порівняв би статус
  // НОВОЇ накладної зі збереженим кодом СТАРОЇ, вирішив «не змінилось» і
  // промовчав назавжди.
  order.parcels.pull({ _id: parcel._id });
  await order.save();

  await logJournal(
    order._id,
    'ttn',
    `Посилка ${номерУСписку}: ТТН ${попередній} скинута (${текстПричини})`
  );

  return {
    reset: true,
    reason,
    previousTtn: попередній,
    fulfillment: getFulfillment(order),
  };
}

// Розумне скидання — спільне для нової ручки (посилка) і старої (перша ТТН).
//
// ⚠️ Тихо скидаємо лише те, що напевно мертве. Накладна може бути живою й
// оплаченою; стерти номер у себе — не те саме, що скасувати її в Пошті, і
// різницю між цими двома діями магазин відчуває грошима.
async function розумнеСкидання(order, parcel, confirmLocalOnly) {
  if (confirmLocalOnly === true) {
    return скинутиПосилку(order, parcel, 'local-only', 'лише в базі, за рішенням менеджера');
  }

  const { statuses, failedBatches } = await getTrackingBatch([parcel.ttn]);
  const tracking = statuses.find(s => String(s.Number) === String(parcel.ttn));

  if (!tracking || failedBatches > 0) {
    return {
      needsConfirm: true,
      npStatus: null,
      message:
        'Нова Пошта не відповіла на запит про статус накладної. Скинути номер лише в нашій базі? Якщо накладна жива й оплачена, гроші за неї не повернуться.',
    };
  }

  const код = String(tracking.StatusCode || '');

  if (МЕРТВІ_КОДИ.includes(код)) {
    return скинутиПосилку(
      order,
      parcel,
      'dead',
      код === '2' ? 'видалена в Новій Пошті' : 'номер не знайдено в Новій Пошті'
    );
  }

  const ref = parcel.ttnRef || tracking.RefEW || null;

  if (!ref) {
    return {
      needsConfirm: true,
      npStatus: tracking.Status || '',
      message: `Накладна активна (${tracking.Status || 'статус невідомий'}), а її ідентифікатора для видалення немає. Скинути номер лише в нашій базі?`,
    };
  }

  try {
    await deleteInternetDocument(ref);
  } catch (error) {
    // ⚠️ Будь-яка відмова — і «вже в дорозі», і невгаданий параметр, і збій
    // мережі — трактується однаково: НЕ видалено, питаємо людину.
    const причина = error instanceof NovaPoshtaError && error.errors.length > 0
      ? error.errors.join('; ')
      : error.message;

    return {
      needsConfirm: true,
      npStatus: tracking.Status || '',
      message: `Нова Пошта не видалила накладну: ${причина}. Статус зараз — «${tracking.Status || 'невідомий'}». Скинути номер лише в нашій базі? Якщо ви за неї платите, гроші не повернуться.`,
    };
  }

  return скинутиПосилку(order, parcel, 'deleted', 'видалена запитом до Нової Пошти');
}

// Скидання ОДНІЄЇ посилки.
const resetOrderParcel = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const order = await Order.findOne({ numberOfOrder: req.params.numberOfOrder });

  if (!order) {
    throw HttpError(404, 'Замовлення не знайдено');
  }

  const parcel = order.parcels.id(req.params.parcelId);

  // Повторний виклик по вже прибраній посилці — не помилка.
  if (!parcel) {
    return res.status(200).json({
      result: { reset: true, reason: 'already-empty', fulfillment: getFulfillment(order) },
    });
  }

  const result = await розумнеСкидання(
    order,
    parcel,
    req.body && req.body.confirmLocalOnly === true
  );

  res.status(200).json({ result });
};

// Журнал замовлення — від найсвіжішого.
//
// ⚠️ Шукається за НОМЕРОМ замовлення (100504), як усі інші ручки замовлень в
// адмінці, а зберігається за _id. Номер — те, чим замовлення називають люди;
// _id — те, чим його називає база, і плутати їх у роутах уже одного разу
// коштувало помилок (див. коментар до put-order).
const getOrderJournal = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const order = await Order.findOne({ numberOfOrder: req.params.numberOfOrder });

  if (!order) {
    throw HttpError(404, 'Замовлення не знайдено');
  }

  const entries = await OrderJournal.find({ orderId: order._id })
    .sort({ date: -1, createdAt: -1 })
    .limit(200);

  res.status(200).json({ result: entries });
};

// Ручна нотатка менеджера.
//
// ⚠️ Тип фіксований — 'note'. Приймати його з тіла не можна: 'status' і 'ttn'
// означають «це записала система», і позначка варта чогось лише доти, доки її
// не може поставити будь-хто.
const createOrderJournalNote = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';

  if (!text) {
    throw HttpError(400, 'Порожню нотатку не зберігаємо');
  }

  const order = await Order.findOne({ numberOfOrder: req.params.numberOfOrder });

  if (!order) {
    throw HttpError(404, 'Замовлення не знайдено');
  }

  const entry = await addJournalEntry({
    orderId: order._id,
    type: 'note',
    text,
    createdBy: admin.login,
  });

  res.status(201).json({ result: entry });
};

// Внутрішня примітка замовлення: зберегти або стерти.
//
// ⚠️ Окрема ручка, а не поле в put-order. Адмінка шле в put-order увесь об'єкт
// замовлення, і примітка переписувалась би тим, що випадково лежало в сторі, на
// кожну зміну статусу. Той самий клас помилки, що вже був із передоплатою.
//
// ⚠️ Збереження непорожньої примітки ДОДАЄ запис у журнал — так історія
// приміток лишається навіть після того, як поточну стерли. Очищення в журнал
// не пише: менеджер прибрав нагадування собі ж, події тут немає.
const setOrderNote = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
  const order = await Order.findOne({ numberOfOrder: req.params.numberOfOrder });

  if (!order) {
    throw HttpError(404, 'Замовлення не знайдено');
  }

  const попередня = order.internalNote || '';

  order.internalNote = text;
  await order.save();

  if (text && text !== попередня) {
    await addJournalEntry({
      orderId: order._id,
      type: 'note',
      text,
      createdBy: admin.login,
    });
  }

  res.status(200).json({ result: { numberOfOrder: order.numberOfOrder, internalNote: order.internalNote } });
};

// Хронологія клієнта — від найсвіжішого.
const getContactActivities = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const activities = await Activity.find({ contactId: req.params.id })
    .sort({ date: -1, createdAt: -1 })
    .limit(200);

  res.status(200).json({ result: activities });
};

const ТИПИ_АКТИВНОСТІ = ['call', 'meeting', 'message', 'note'];

// Ручний запис у хронологію.
//
// ⚠️ 'system' через цю ручку не приймаємо: позначка «записала система» має
// щось означати, а якщо її може поставити будь-хто, вона не означає нічого.
const createContactActivity = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { type, text, date, nextContactDate } = req.body;

  if (!ТИПИ_АКТИВНОСТІ.includes(type)) {
    throw HttpError(400, 'Невідомий тип активності');
  }

  const contact = await Contact.findById(req.params.id);

  if (!contact) {
    throw HttpError(404, 'Клієнта не знайдено');
  }

  const колиСталось = date ? new Date(date) : new Date();

  if (Number.isNaN(колиСталось.getTime())) {
    throw HttpError(400, 'Некоректна дата активності');
  }

  // ⚠️ Нагадування має ТРИ стани, і розрізняти їх обов'язково:
  //   поля немає  — не чіпати (звичайна нотатка не повинна зносити домовленість);
  //   null        — зняти (кнопка «звʼязався» в блоці нагадувань);
  //   дата        — виставити.
  let дата = null;

  if (nextContactDate !== undefined) {
    if (nextContactDate === null) {
      contact.nextContactDate = null;
    } else {
      дата = new Date(nextContactDate);

      if (Number.isNaN(дата.getTime())) {
        throw HttpError(400, 'Некоректна дата наступного контакту');
      }

      contact.nextContactDate = дата;
    }

    await contact.save();
  }

  const activity = await addActivity({
    contactId: contact._id,
    type,
    text: typeof text === 'string' ? text.trim() : '',
    date: колиСталось,
    createdBy: admin.login,
    nextContactDate: дата,
  });

  res.status(201).json({ result: activity });
};

// Ручна прив'язка замовлення до клієнта — коли авто за телефоном не спрацювала
// (людина замовила з іншого номера) або прив'язалась не до того.
const setOrderContact = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { contactId } = req.body;
  const order = await Order.findOne({ numberOfOrder: req.params.numberOfOrder });

  if (!order) {
    throw HttpError(404, 'Замовлення не знайдено');
  }

  if (contactId) {
    const contact = await Contact.findById(contactId);

    if (!contact) {
      throw HttpError(404, 'Клієнта не знайдено');
    }

    order.contactId = contact._id;
  } else {
    // Порожнє значення = відв'язати.
    order.contactId = null;
  }

  await order.save();

  res.status(200).json({ result: { numberOfOrder: order.numberOfOrder, contactId: order.contactId } });
};

// Довідник відправників для налаштувань адмінки.
//
// Contragent і контактна особа — єдине в усій інтеграції, чого НЕ можна
// вивести з назви: це внутрішні ідентифікатори кабінету Нової Пошти. Тому їх
// не вводять руками, а вибирають зі списку, який Пошта віддає за нашим же
// ключем — переплутати 36 символів тоді просто ніде.
const getNovaPoshtaSenders = async (req, res) => {
  const { token } = req.user;
  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  try {
    const counterparties = await npPost('Counterparty', 'getCounterparties', {
      CounterpartyProperty: 'Sender',
      Page: '1',
    });

    // Контакти запитуються на кожного контрагента окремо — свого «дай усе
    // одразу» метода Пошта не має. Відправників у кабінету одиниці, тож
    // послідовні виклики тут дешевші за складність.
    //
    // ⚠️ Модель саме `Counterparty`, а НЕ `ContactPerson`. Назва методу читається
    // як «контактні особи контрагента», і модель ContactPerson напрошується сама
    // — але там живуть лише save/update/delete. Пошта на помилку відповідає
    // «Method ContactPersonGeneral_getCounterpartyContactPersons not found»:
    // вона складає внутрішню назву як <Модель>General_<метод>, тож у тексті
    // помилки видно, в якій саме моделі шукали.
    const result = [];

    for (const party of counterparties) {
      let contacts = [];

      try {
        contacts = await npPost('Counterparty', 'getCounterpartyContactPersons', {
          Ref: party.Ref,
          Page: '1',
        });
      } catch (contactsError) {
        // Один проблемний контрагент не має ховати решту списку: краще
        // показати його без контактів, ніж лишити налаштування порожніми.
        console.error(
          `[getNovaPoshtaSenders] контакти для ${party.Ref} не отримано:`,
          contactsError.message
        );
      }

      result.push({
        ref: party.Ref,
        name: party.Description,
        contacts: contacts.map(person => ({
          ref: person.Ref,
          name: person.Description,
          phone: person.Phones || '',
        })),
      });
    }

    res.status(200).json({ result });
  } catch (error) {
    if (error instanceof NovaPoshtaError) {
      throw HttpError(502, `Нова Пошта: ${error.message}`);
    }

    console.error('[getNovaPoshtaSenders] помилка:', error.message);
    throw HttpError(502, 'Не вдалося звʼязатися з Новою Поштою');
  }
};


// Лічильники непереглянутого: скільки замовлень, заявок на 3D-друк і заявок
// зі форми зв'язку менеджер ще не відкривав.
//
// Умова — { $ne: true }, а не { isViewed: false }. У MongoDB запис, де поля
// взагалі НЕМАЄ, під `false` не підпадає: старі записи (до появи поля) тихо
// випали б із підрахунку, а в списках адмінки при цьому світились би як нові —
// цифра й екран розійшлись би. `$ne: true` означає буквально «ще не
// переглянуто» і працює однаково до й після разового скрипта.
const UNVIEWED = { isViewed: { $ne: true } };

const getCounters = async (req, res) => {
  const { token } = req.user;

  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const [orders, print3d, feedback, reminders, pendingMessages] = await Promise.all([
    Order.countDocuments(UNVIEWED),
    Print3dOrder.countDocuments(UNVIEWED),
    FeedBack.countDocuments(UNVIEWED),
    // ⚠️ Це НЕ «непереглянуте». Три лічильники вище знімаються кнопкою
    // «переглянуто» й зменшуються в адмінці локально; цей — обчислюваний стан
    // («час дзвонити»), і зникає лише тоді, коли менеджер справді зняв або
    // переніс дату. Тому для нього немає markViewed і його не можна віднімати
    // локально — тільки перечитувати.
    Contact.countDocuments({ nextContactDate: { $ne: null, $lte: new Date() } }),
    // ⚠️ Теж обчислюваний стан, як і нагадування: чернетка зникає з черги
    // лише тоді, коли менеджер її справді надіслав. Віднімати локально в
    // адмінці його не можна — тільки перечитувати.
    //
    // ⚠️ $or по двох типах, а не один запит по 'pending': реквізити й
    // підтвердження — різні поля, і замовлення може мати рівно одне з них.
    Order.countDocuments({
      $or: [
        { 'autoMessages.requisites.status': 'pending' },
        { 'autoMessages.confirmation.status': 'pending' },
      ],
    }),
  ]);

  res.status(200).json({
    result: { orders, print3d, feedback, reminders, pendingMessages },
  });
};

// Позначити переглянутим. Три ручки замість side-effect у GET-контролерах:
// читання не має мовчки писати в базу — інакше будь-який перезапит списку чи
// відкриття картки з іншою метою (лист, перевірка ТТН) знімало б позначку
// «нове», і менеджер втрачав би записи, яких насправді не бачив.
//
// Повертаємо alreadyViewed — стан ДО запису. Клієнт зменшує лічильник на
// одиницю локально, не перезапитуючи /counters, і без цієї відповіді повторний
// виклик по тому самому запису відняв би ще одиницю: у базі нічого не змінилось
// би, а цифра в шапці поїхала. А повторний виклик — не рідкість: подвійний
// клік, дві вкладки, StrictMode у дев-режимі React.
//
// Саме тому findOneAndUpdate БЕЗ { new: true } — так драйвер віддає документ
// у стані до оновлення.
const markViewed = (Model, buildFilter) => async (req, res) => {
  const { token } = req.user;

  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const previous = await Model.findOneAndUpdate(
    buildFilter(req.params),
    { $set: { isViewed: true } }
  );

  if (!previous) {
    throw HttpError(404, 'Not found');
  }

  res.status(200).json({
    result: {
      _id: previous._id,
      isViewed: true,
      alreadyViewed: Boolean(previous.isViewed),
    },
  });
};

// Замовлення адресуються номером — саме він у маршруті адмінки
// (/admin/orders/:orderId) і в get-order/:id.
const markOrderViewed = markViewed(Order, params => ({
  numberOfOrder: params.numberOfOrder,
}));

const markPrint3dViewed = markViewed(Print3dOrder, params => ({
  _id: params.id,
}));

const markFeedbackViewed = markViewed(FeedBack, params => ({
  _id: params.id,
}));


// Зберегти новий порядок товарів у межах одного списку.
//
// Приймає ВЕСЬ список області, а не пару «що куди перемістили»: після
// перетягування адмінка вже знає підсумковий порядок, і надіслати його цілком
// дешевше й надійніше, ніж відтворювати перестановку на сервері. Ідемпотентно:
// повторний той самий запит перезапише ті самі числа.
const reorderProducts = async (req, res) => {
  const { token } = req.user;

  const admin = await Admin.findOne({ token });

  if (!admin) {
    throw HttpError(404, 'Not Found');
  }

  const { scope, orderedIds } = req.body;
  const target = PRODUCT_SCOPES[scope];

  if (!target) {
    throw HttpError(400, `Невідомий список товарів: ${scope}`);
  }

  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    throw HttpError(400, 'orderedIds має бути непорожнім масивом');
  }

  const { model, filter } = target;

  // Перевіряємо, що всі id справді з цього списку. Без перевірки помилка в UI
  // (напр. неочищений стан при переході між категоріями) тихо проставила б
  // чужим товарам порядок сусідньої категорії.
  const existing = await model.find(filter, { _id: 1 }).lean();
  const allowed = new Set(existing.map(item => String(item._id)));
  const unknown = orderedIds.filter(id => !allowed.has(String(id)));

  if (unknown.length > 0) {
    throw HttpError(400, `Товари не належать списку «${scope}»: ${unknown.join(', ')}`);
  }

  await model.bulkWrite(
    orderedIds.map((id, index) => ({
      updateOne: { filter: { _id: id }, update: { $set: { order: index } } },
    }))
  );

  res.status(200).json({
    result: { scope, updated: orderedIds.length },
  });
};

module.exports = {
  getNpTrackingStatus,


  login: ctrlWrapper(login),
  logout: ctrlWrapper(logout),
  getCurrent: ctrlWrapper(getCurrent),
  addProduct: ctrlWrapper(addProduct),
  getProductByIdAdm: ctrlWrapper(getProductByIdAdm),
  addProductZbirky: ctrlWrapper(addProductZbirky),
  changeHeaderInfo: ctrlWrapper(changeHeaderInfo),
  addHeaderInfo: ctrlWrapper(addHeaderInfo),
  deleteHeaderInfo: ctrlWrapper(deleteHeaderInfo),
  getOrders: ctrlWrapper(getOrders),
  getOrderById: ctrlWrapper(getOrderById),
  get3dPrintOrders: ctrlWrapper(get3dPrintOrders),
  get3dPrintOrderById: ctrlWrapper(get3dPrintOrderById),
  getQuickOrders: ctrlWrapper(getQuickOrders),
  getQuickOrderById: ctrlWrapper(getQuickOrderById),
  getUsers: ctrlWrapper(getUsers),
  getUserById: ctrlWrapper(getUserById),
  addPromocode: ctrlWrapper(addPromocode),
  getPromocode: ctrlWrapper(getPromocode),
  updatePromocode: ctrlWrapper(updatePromocode),
  deletePromocode: ctrlWrapper(deletePromocode),
  editProduct: ctrlWrapper(editProduct),
  editProductZbirky: ctrlWrapper(editProductZbirky),
  deleteProduct: ctrlWrapper(deleteProduct),
  deleteZbirka: ctrlWrapper(deleteZbirka),
  getFeedback: ctrlWrapper(getFeedback),
  updateOrderById: ctrlWrapper(updateOrderById),
  getDashboard: ctrlWrapper(getDashboard),
  getOrderMessage: ctrlWrapper(getOrderMessage),
  getShopSettings: ctrlWrapper(getShopSettings),
  updateShopSettings: ctrlWrapper(updateShopSettings),
  getNovaPoshtaSenders: ctrlWrapper(getNovaPoshtaSenders),
  createOrderParcel: ctrlWrapper(createOrderParcel),
  getOrderFulfillment: ctrlWrapper(getOrderFulfillment),
  resetOrderParcel: ctrlWrapper(resetOrderParcel),
  saveAutoMessage: ctrlWrapper(saveAutoMessage),
  sendAutoMessage: ctrlWrapper(sendAutoMessage),
  getContacts: ctrlWrapper(getContacts),
  getContactById: ctrlWrapper(getContactById),
  createContact: ctrlWrapper(createContact),
  updateContact: ctrlWrapper(updateContact),
  deleteContact: ctrlWrapper(deleteContact),
  setOrderContact: ctrlWrapper(setOrderContact),
  getFunnel: ctrlWrapper(getFunnel),
  getContactActivities: ctrlWrapper(getContactActivities),
  getOrderJournal: ctrlWrapper(getOrderJournal),
  setOrderNote: ctrlWrapper(setOrderNote),
  createOrderJournalNote: ctrlWrapper(createOrderJournalNote),
  createContactActivity: ctrlWrapper(createContactActivity),
  setContactStage: ctrlWrapper(setContactStage),
  getCounters: ctrlWrapper(getCounters),
  markOrderViewed: ctrlWrapper(markOrderViewed),
  markPrint3dViewed: ctrlWrapper(markPrint3dViewed),
  markFeedbackViewed: ctrlWrapper(markFeedbackViewed),
  reorderProducts: ctrlWrapper(reorderProducts),
  syncPromOrders: ctrlWrapper(syncPromOrders),
  getPromSyncStatus: ctrlWrapper(getPromSyncStatus),


















};
