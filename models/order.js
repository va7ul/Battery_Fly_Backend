const Joi = require('joi');
const { Schema, model } = require('mongoose');

const emailRegexp = /^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+$/;


const addOrder = Joi.object({
    userData: Joi.object({
        firstName: Joi.string().required(),
        lastName: Joi.string().required(),
        email: Joi.string().pattern(emailRegexp).required(),
        text: Joi.string().allow(""),
        tel: Joi.string().required(),}).required(),
    total: Joi.number(),
    promoCode: Joi.string().allow(""),
    promoCodeDiscount: Joi.number().required(),
    discountValue: Joi.number().required(),
    together: Joi.number().required(),
    cartItems: Joi.array().required(),
    deliveryType: Joi.string().required(),
    city: Joi.string().required(),
    warehouse: Joi.string().required(),
    payment: Joi.string().required(),
  });

// monobank "Покупка частинами": без payment (проставляється контролером) + payParts
const createMonopayOrder = Joi.object({
    userData: Joi.object({
        firstName: Joi.string().required(),
        lastName: Joi.string().required(),
        email: Joi.string().pattern(emailRegexp).required(),
        text: Joi.string().allow(""),
        tel: Joi.string().pattern(/^\+380\d{9}$/).required(),}).required(),
    total: Joi.number(),
    promoCode: Joi.string().allow(""),
    promoCodeDiscount: Joi.number().required(),
    discountValue: Joi.number().required(),
    together: Joi.number().required(),
    cartItems: Joi.array().required(),
    deliveryType: Joi.string().required(),
    city: Joi.string().required(),
    warehouse: Joi.string().required(),
    payParts: Joi.number().integer().min(3).max(25).required(),
  });

// monobank онлайн-еквайринг: та сама форма, що addOrder, але без payment
// (контролер проставляє 'card_online'). Телефон — як в addOrder, без строгого
// патерну з monopay: карткова оплата client_phone у monobank не використовує.
const createAcquiring = Joi.object({
    userData: Joi.object({
        firstName: Joi.string().required(),
        lastName: Joi.string().required(),
        email: Joi.string().pattern(emailRegexp).required(),
        text: Joi.string().allow(""),
        tel: Joi.string().required(),}).required(),
    total: Joi.number(),
    promoCode: Joi.string().allow(""),
    promoCodeDiscount: Joi.number().required(),
    discountValue: Joi.number().required(),
    together: Joi.number().required(),
    cartItems: Joi.array().required(),
    deliveryType: Joi.string().required(),
    city: Joi.string().required(),
    warehouse: Joi.string().required(),
  });

// Публічний (без авторизації) запит статусу оплати зі сторінки /payment/result.
// Приймає АБО ref (випадковий токен з redirectUrl), АБО invoiceId — обидва
// невгадувані, тож перебором чужий статус не дістати. numberOfOrder свідомо
// НЕ приймається: він послідовний (100201, 100202…) і перебирається тривіально.
const publicAcquiringStatus = Joi.object({
    ref: Joi.string().hex().length(32),
    invoiceId: Joi.string().max(200),
  }).or('ref', 'invoiceId');

const schemas = {
    addOrder,
    createMonopayOrder,
    createAcquiring,
    publicAcquiringStatus,
}

// Одне автоповідомлення в чат Prom: його стан, готовий текст і слід у чаті.
//
// ⚠️ `text` зберігається ЗАВЖДИ, і після надсилання теж. Шаблон у
// налаштуваннях власник правитиме, реквізити змінюються при зміні банку — і
// перемальований «з шаблону» текст уже не був би тим, що справді прочитав
// покупець. У картці має стояти надіслане, а не його сьогоднішня версія.
//
// ⚠️ `messageId` — id повідомлення з Prom. Потрібен не для краси: саме він
// доводить, що надсилання справді дійшло, і дає чим звірятись, якщо покупець
// каже, що нічого не отримував.
const автоПовідомлення = new Schema(
    {
        // none — ще не готували; pending — чернетка чекає менеджера;
        // sent — пішло в чат.
        status: {
            type: String,
            enum: ['none', 'pending', 'sent'],
            default: 'none',
        },
        text: { type: String, default: '' },
        // Чи правив текст менеджер. Якщо правив — крон його більше не чіпає
        // навіть тоді, коли шаблон у налаштуваннях змінився.
        edited: { type: Boolean, default: false },
        preparedAt: { type: Date, default: null },
        sentAt: { type: Date, default: null },
        messageId: { type: Number, default: null },
        // Кімната, у яку пішло. Корисно, коли діалог довелось відкривати
        // через send_order_context: далі писати треба вже в неї.
        roomIdent: { type: String, default: '' },
    },
    { _id: false }
);

const orderSchema = new Schema(
    {   
        status: {
            type: String,
            default: 'Нове'
        },
        numberOfOrder: {
            type: String,
            unique: true,
        },
        firstName: {
            type: String,
            required: [true, 'FirstName is required']
        },
        lastName: {
            type: String,
            required: [true, 'LastName is required']
        },
        // ⚠️ Обов'язковий лише для САЙТОВИХ замовлень. У checkout це поле
        // валідує Joi, тож там воно є завжди; у Prom пошта необов'язкова —
        // її немає у 170 замовленнях із 200. Вимагати її від Prom означало б
        // або не імпортувати 85% каналу, або підставляти вигадану адресу, яка
        // поїхала б у CRM і могла склеїти клієнта з чужим акаунтом.
        //
        // ⚠️ Функція, а не true: для записів без поля `source` (усе, що
        // створене до появи Prom) this.source дає 'site' або undefined —
        // обидва не 'prom', тож для них умова лишається незмінною.
        email: {
            type: String,
            required: [
                function () {
                    return this.source !== 'prom';
                },
                'Email is required',
            ],
        },
        // Коментар КЛІЄНТА з оформлення («подзвоніть перед відправкою»).
        // ⚠️ Не плутати з internalNote нижче: цей текст написав покупець, він
        // його бачить у своєму кабінеті, і менеджер його не переписує.
        comment: {
            type: String,
            default: ""
        },
        // Внутрішня примітка менеджера. Клієнту НЕ видно ніколи.
        //
        // ⚠️ Одне поточне значення, а не історія: журнал замовлення зберігає
        // кожну збережену примітку окремим записом, тож історія вже є там. Тут
        // лежить те, що менеджер бачить у картці зараз, — і саме тому примітку
        // можна стерти, хоча запис у журналі про неї лишається.
        internalNote: {
            type: String,
            default: "",
            trim: true,
        },
        tel: {
            type: String,
            required: [true, 'Tel is required']
        },
        total: {
            type: Number,
            required: [true, 'Total is required']
        },
        promoCode: {
            type: String, 
        },
        promoCodeDiscount: {
            type: Number,
            required: [true, 'promoCodeDiscount is required']  
        },
        discountValue: {
            type: Number,
            required: [true, 'discountValue is required']  
        },
        together: {
            type: Number,
            required: [true, 'together is required']  
        },
        cartItems: {
            type: Array,
            required: [true, 'CartItems is required']
        },
        deliveryType: {
            type: String,
            required: [true, 'DeliveryType is required']
        },
        city: {
            type: String,
            required: [true, 'City is required']
        },
        warehouse: {
            type: String,
            required: [true, 'Warehouse is required'],
        },
        payment: {
            type: String,
            required: [true, 'Payment price is required']
        },
        monopayOrderId: {
            type: String,
            default: null,
            index: true,
        },
        monopayState: {
            type: String,
            default: null,
        },
        monopaySubState: {
            type: String,
            default: null,
        },
        payParts: {
            type: Number,
            default: null,
        },
        isTest: {
            type: Boolean,
            default: false,
        },
        monopayReturnedSum: {
            type: Number,
            default: 0,
        },
        monopayReturns: {
            type: [{
                store_return_id: String,
                sum: Number,
                date: Date,
                return_money_to_card: Boolean,
            }],
            default: [],
        },
        acquiringInvoiceId: {
            type: String,
            default: null,
            index: true,
        },
        // Випадковий 32-hex токен, який їде в redirectUrl (?ref=…) і за яким
        // клієнтська сторінка результату питає статус оплати.
        // Чому не invoiceId, як планувалось: redirectUrl передається ВСЕРЕДИНІ
        // запиту invoice/create, а invoiceId приходить лише у ВІДПОВІДІ на
        // нього — підставити його в URL фізично неможливо, а своїх параметрів
        // monobank до redirectUrl не додає. Токен дає ту саму невгадуваність.
        // Належить ЗАМОВЛЕННЮ, не інвойсу: при повторній оплаті (resend)
        // створюється новий invoiceId, а ref лишається той самий, тож старе
        // посилання на /payment/result продовжує працювати.
        acquiringPublicRef: {
            type: String,
            default: null,
            index: true,
        },
        acquiringStatus: {
            type: String,
            default: null,
        },
        acquiringPageUrl: {
            type: String,
            default: null,
        },
        acquiringFailureReason: {
            type: String,
            default: null,
        },
        acquiringModifiedDate: {
            type: String,
            default: null,
        },
        // Коли створено ПОТОЧНИЙ рахунок. Не дублює createdAt замовлення:
        // після повторної оплати (resend) рахунок новий, а замовлення те саме,
        // і 24-годинне вікно життя посилання треба рахувати від рахунку.
        acquiringInvoiceCreatedAt: {
            type: Date,
            default: null,
        },
        // Коли замовлення вперше перейшло в "Доставлено". Потрібне лише для
        // середнього часу обробки на дашборді, тому це НЕ повний трек статусів,
        // а одна дата. Пишеться виключно на сервері (controllers/admin.js →
        // updateOrderById) і лише один раз: значення з тіла запиту свідомо
        // ігнорується, бо адмінка шле назад увесь об'єкт замовлення.
        // Замовлення, доставлені ДО впровадження поля, лишаються null і в
        // середній час не потрапляють.
        deliveredAt: {
            type: Date,
            default: null,
        },
        // Клієнт CRM, до якого належить це замовлення.
        //
        // ⚠️ Поле ДОДАНЕ, нічого не замінює. Контактні дані самого замовлення
        // (firstName, lastName, tel, email) лишаються як є — їх показує кабінет
        // клієнта, і вони мають зберігати те, що людина ввела при замовленні.
        // contactId — внутрішній шар для менеджера.
        //
        // null означає «не прив'язано»: замовлення без телефону, збій при
        // створенні клієнта або старий запис до появи CRM. Полагодити можна
        // ручною прив'язкою або скриптом scripts/init-contacts.js.
        contactId: {
            type: Schema.Types.ObjectId,
            ref: 'contact',
            default: null,
            index: true,
        },
        // ─── PROM.UA ────────────────────────────────────────────────────
        //
        // Канал, з якого прийшло замовлення. Поля АДИТИВНІ: сайтові замовлення
        // не знають про них нічого, і жодне наявне поле не змінило значення.
        //
        // ⚠️ Записи, створені до появи каналу, поля `source` не мають узагалі.
        // Тому будь-який запит «лише сайтові» мусить бути
        // `{ source: { $ne: 'prom' } }`, а не `{ source: 'site' }` — друга
        // форма втратила б усю історію магазину.
        source: {
            type: String,
            default: 'site',
            index: true,
        },
        // Ідентифікатор замовлення в Prom — він же гарантія ідемпотентності.
        //
        // ⚠️ БЕЗ `default: null`, і це НЕ стиль, а вже зламаний прод.
        // Попередня версія мала `default: null` разом з unique+sparse. Sparse
        // виключає з індексу лише документи, де поля НЕМАЄ ВЗАГАЛІ; значення
        // null — це наявне поле, і воно індексується. Тож кожне сайтове
        // замовлення записувало promOrderId: null, перше з них займало єдине
        // дозволене місце під null, а ДРУГЕ падало з
        // «E11000 dup key: { promOrderId: null }» — магазин переставав
        // приймати замовлення взагалі.
        //
        // ⚠️ Індекс ЧАСТКОВИЙ, а не sparse: до нього входять лише документи,
        // де promOrderId справді число. Це робить його стійким до обох форм
        // запису — і до відсутнього поля, і до null, який уже встиг
        // потрапити в базу за час життя поламаної версії.
        //
        // ⚠️ Стару версію індексу Mongoose САМ не перебудує: побачивши
        // promOrderId_1 з іншими опціями, він лише помилку в лог напише.
        // Прод лікує scripts/fix-prom-order-index.js — його треба прогнати.
        promOrderId: {
            type: Number,
            index: {
                unique: true,
                partialFilterExpression: { promOrderId: { $type: 'number' } },
            },
        },
        // Сирий ключ статусу Prom ('delivered', 'canceled', …). Робочий
        // `status` вище — це вже НАШ підпис із мапи; тримаємо обидва, бо
        // зіставляти з кабінетом Prom треба за його власним значенням.
        promStatus: {
            type: String,
            default: null,
        },
        // Стан ОПЛАТИ в Prom: 'paid_out' | 'unpaid' | 'refunded' | null.
        //
        // ⚠️ Окрема вісь від статусу — точно як у нас acquiringStatus окремо
        // від status, і розходяться вони так само. У живих даних є замовлення
        // 'delivered' зі станом 'unpaid': статус веде менеджер Prom, а стан
        // оплати — платіжка. Саме по цьому полю рахується виторг каналу, а не
        // по статусу (helpers/prom.js → isPromPaymentConfirmed).
        //
        // null — НОРМА, а не пропуск: для «Оплата на счет» і «Наложенный
        // платеж» гроші йдуть поза Prom, і стану в нього взятись нізвідки.
        promPaymentStatus: {
            type: String,
            default: null,
        },
        // Назва способу оплати, як її показує Prom. Для показу в картці;
        // рішення про виторг ухвалюється НЕ по ній.
        promPaymentName: {
            type: String,
            default: null,
        },
        // Спосіб оплати Prom ЧИСЛОМ (payment_option.id).
        //
        // ⚠️ Саме за ним вибирається автоповідомлення, а не за promPaymentName.
        // Назви Prom віддає російською ('Оплата на счет', 'Пром-оплата'), і
        // вони належать не нам: зміна формулювання чи локалізації в кабінеті
        // тихо зламала б умову, а помітили б ми це лише тоді, коли клієнтам
        // перестали б іти реквізити. Перевірено на 350 замовленнях за рік:
        // пара id↔назва стабільна, значень рівно чотири, замовлень без
        // payment_option немає жодного.
        promPaymentOptionId: {
            type: Number,
            default: null,
        },
        // Покупець у Prom (client_id замовлення).
        //
        // ⚠️ Це ключ до чату: client_id замовлення дорівнює buyer_client_id
        // кімнати (перевірено на 350 замовленнях проти 188 кімнат). Фільтра за
        // покупцем у /chat/rooms немає, тож кімнату шукаємо у ВЛАСНОМУ дзеркалі
        // ChatRoom саме за цим числом.
        //
        // ⚠️ Не плутати з user_id із room_ident ('12479032_4153366_buyer'): це
        // інший простір ідентифікаторів, і в замовленні його немає взагалі.
        promClientId: {
            type: Number,
            default: null,
        },
        // Комісія Prom за це замовлення (cpa_commission.amount). Приходить
        // рядком, зберігаємо числом. null — «не знаємо», і це не те саме, що 0.
        promCommission: {
            type: Number,
            default: null,
        },
        // Комісію повернено. У вибірці is_refunded === true рівно у
        // скасованих (91 із 91), тож у чистий дохід така комісія не входить.
        promCommissionRefunded: {
            type: Boolean,
            default: false,
        },
        // Позиції замовлення Prom «ЯК Є».
        //
        // ⚠️ Окреме поле, а НЕ cartItems. cartItems — строгий контракт картки
        // й складу (codeOfGood, capacityKey, герметизація, холдер,
        // quantityOrdered), і нічого з цього Prom не дає: external_id
        // порожній у 200 замовленнях із 200, а sku збігається з нашим
        // codeOfGood 1 раз із 39. Будь-яка спроба вгадати зламала б і адмінку,
        // і залишки. Прив'язка до каталогу — окрема фаза.
        promProducts: {
            type: Array,
            default: [],
        },
        // ОТРИМУВАЧ посилки, якщо покупець указав іншу людину.
        //
        // ⚠️ Навіщо окремо від firstName/lastName/tel. У Prom це три РІЗНІ
        // набори даних: `client` — власник акаунта (він і є покупець),
        // верхній рівень (client_first_name/phone) і `delivery_recipient` —
        // той, хто забирає посилку. У 13 замовленнях із 340 вони не
        // збігаються, і доти ми зберігали суміш: ім'я з акаунта, телефон з
        // верхнього рівня. Накладна через це виписувалась на ім'я однієї
        // людини з телефоном іншої.
        //
        // ⚠️ null, а не об'єкт із порожніми полями. «Отримувач не заданий» і
        // «отримувач — це покупець» для нас одне й те саме: ТТН у такому разі
        // падає на покупця. Порожній об'єкт довелось би щоразу перевіряти по
        // полях, і перша ж забута перевірка дала б накладну на порожнє ім'я.
        //
        // ⚠️ ПІБ трьома полями — Пошта хоче їх окремо. Та сама причина, що й
        // у parcels.recipient: один рядок, поділений по пробілу, робив із
        // «Іван Петренко» прізвище Іван.
        promRecipient: {
            type: new Schema(
                {
                    lastName: { type: String, default: '' },
                    firstName: { type: String, default: '' },
                    middleName: { type: String, default: '' },
                    // Зібраний ПІБ — для показу в картці й списку. Пише бек,
                    // щоб не було двох правд про одне ім'я.
                    name: { type: String, default: '' },
                    phone: { type: String, default: '' },
                },
                { _id: false }
            ),
            default: null,
        },
        // Номер накладної Нової Пошти для цього замовлення.
        //
        // ⚠️ Свідомо ОКРЕМЕ поле, а не елемент parcels — і в Фазі 2, коли
        // накладну вже виписуємо ми, це рішення лишається. parcels зав'язані
        // на `перевіритиПозиції`, яка розподіляє cartItems по коробках, а в
        // Prom-замовлень кошик порожній: ані кодів товару, ані ємностей у
        // Prom немає. Окреме поле означає, що весь сайтовий код посилок і
        // картка OrderParcelsCard не змінюються взагалі.
        promDeclarationNumber: {
            type: String,
            default: null,
        },
        // Ref накладної — потрібен, щоб її видалити. Є лише в тих, які
        // виписали МИ: для накладної з кабінету Prom він нам недоступний.
        promTtnRef: {
            type: String,
            default: null,
        },
        // Хто виписав накладну: 'prom' (у кабінеті) чи 'ours' (наша адмінка).
        // Від цього залежить, чи можемо ми її скасувати в Пошті.
        promTtnSource: {
            type: String,
            default: null,
        },
        // Чи ПРИЙНЯВ Prom номер нашої накладної.
        //
        // ⚠️ Поле існує заради одного сценарію, який інакше губиться:
        // накладна в Пошті створена й оплачена, а save_declaration_id упав.
        // Номер у нас є, у Prom його немає — і за Пром-оплатою це означає
        // гроші, які не доїдуть до власника. Без збереженого прапорця цей
        // факт жив би лише у відповіді на запит і зникав би на першому
        // перезавантаженні сторінки.
        //
        // null — накладної ще немає або її виписали в кабінеті Prom (тоді він
        // про неї знає й так).
        promTtnAccepted: {
            type: Boolean,
            default: null,
        },
        // Стан доставки очима Prom: 'delivered' | 'rejected' | null.
        //
        // ⚠️ Не плутати з promStatus. Вони РОЗХОДЯТЬСЯ: у живих даних є
        // замовлення, де Пошта вручила (`delivered`), а статус у Prom лишився
        // `received` — Prom доводить до «Виконано» лише там, де сам тримає
        // гроші. Звідси ж рахується «не забрав» (`rejected`) у статистиці
        // клієнта.
        promUnifiedStatus: {
            type: String,
            default: null,
        },
        // Акція дешевої доставки Prom.
        //
        // ⚠️ Поле Prom зветься has_order_promo_free_delivery, але сама акція —
        // «Дешевая доставка»: частину вартості платить продавець, решту Prom.
        // Підпис у картці має казати саме це, інакше обіцяємо безкоштовність,
        // якої немає.
        promFreeDelivery: {
            type: Boolean,
            default: false,
        },
        // Умови акції текстом, як їх прислав Prom: {name, conditions[], extra}.
        // Зберігаємо як є — вони різні в різних замовленнях.
        promPromotion: {
            type: Schema.Types.Mixed,
            default: null,
        },
        // ─── Статус накладної Prom-замовлення в Пошті ───
        //
        // ⚠️ Дзеркалять npStatus* у посилці, але живуть на замовленні, бо
        // посилки в Prom-замовлень немає. Пише їх виключно фоновий трекінг
        // (jobs/npTrackingJob.js), і саме за ними вмикається авто-«Виконано».
        promNpStatusCode: {
            type: String,
            default: null,
        },
        promNpStatusText: {
            type: String,
            default: null,
        },
        promNpStatusUpdatedAt: {
            type: Date,
            default: null,
        },
        // Позиції цього замовлення не зіставлені з нашим каталогом, тож
        // залишок по ньому НЕ списувався.
        //
        // ⚠️ Видима позначка, а не мовчазний пропуск: на старті таких
        // замовлень буде багато, і розбіжність складу інакше з'ясувалася б
        // під час інвентаризації, а не в картці.
        promStockSkipped: {
            type: Boolean,
            default: false,
        },
        // Назви позицій, яких ми не впізнали — щоб менеджер одразу бачив,
        // що саме треба зіставити.
        promStockSkippedItems: {
            type: [String],
            default: [],
        },
        // Сире замовлення Prom цілком. Тримаємо, бо API недокументований:
        // причина скасування, utm-мітки, комісія prosale і те, що Prom додасть
        // завтра, уже будуть у базі, коли знадобляться. Розбирати наперед усе
        // це в окремі поля не варто, а втратити — шкода.
        promRaw: {
            type: Schema.Types.Mixed,
            default: null,
        },

        // ─── АВТОПОВІДОМЛЕННЯ В ЧАТ PROM ────────────────────────────────
        //
        // Три типи, кожен максимум ОДИН раз на замовлення: реквізити на
        // оплату, підтвердження замовлення, прохання про відгук.
        //
        // ⚠️ Піддокумент на тип, а не пара прапорців `...Pending`/`...Sent`.
        // Прапорці відповідають тільки на «чи надіслано», а менеджеру потрібен
        // сам ТЕКСТ: чернетку показують у картці, її можна відредагувати перед
        // надсиланням, і відредагована версія мусить дожити до натискання
        // кнопки. Двома булевими полями це не описати, а третє поле з текстом
        // поруч із ними — це вже той самий піддокумент, тільки розсипаний.
        //
        // ⚠️ Стан один на тип і рухається в один бік: none → pending → sent.
        // Повернення назад немає навмисно — «надіслане» в чаті вже прочитав
        // покупець, і зробити його ненадісланим неможливо.
        autoMessages: {
            type: new Schema(
                {
                    // Реквізити — лише для «Оплата на счет» (11201728).
                    requisites: { type: автоПовідомлення, default: () => ({}) },
                    // Підтвердження — для решти способів оплати.
                    confirmation: { type: автоПовідомлення, default: () => ({}) },
                    // Відгук — усім, через 7 днів після вручення. Без підтвердження.
                    review: { type: автоПовідомлення, default: () => ({}) },
                },
                { _id: false }
            ),
            default: () => ({}),
        },

        // ─── ПОСИЛКИ ────────────────────────────────────────────────────
        //
        // Замовлення може їхати кількома коробками: частина товару зі складу,
        // частина під замовлення, щось — на іншу адресу («надішліть батарею
        // мені, а зарядку — на роботу»). Одна ТТН на замовлення цього не
        // описує взагалі.
        //
        // ⚠️ Позиція посилки посилається на РЯДОК кошика (lineIndex), а не лише
        // на codeOfGood. Той самий код трапляється в кошику двічі з різними
        // capacityKey / герметизацією / холдером — це РІЗНІ товари з різною
        // ціною, і адмінка розрізняє їх саме за цими чотирма полями. Розподіл
        // за одним кодом злив би їх в одну позицію й порахував би неправильно.
        //
        // ⚠️ Кошик на цей момент уже заморожений: редагувати його можна лише в
        // «Нове»/«Очікує оплати» (isOrderEditable), а посилки з'являються з
        // «Відправлено». Тож індекс рядка не поїде. codeOfGood зберігаємо
        // поруч як контроль: якщо вони розійдуться, це видно одразу.
        parcels: {
            type: [
                new Schema(
                    {
                        // ⚠️ trim на рівні схеми: номер із пробілом Пошта
                        // опитує (там ми його обрізаємо), але зіставити
                        // відповідь назад із таким записом уже не виходило, і
                        // посилка мовчки лишалась без статусу назавжди.
                        ttn: { type: String, default: null, trim: true },
                        // Ref накладної — потрібен, щоб її видалити.
                        ttnRef: { type: String, default: null },
                        // Згенерована через API чи вписана менеджером руками.
                        method: {
                            type: String,
                            enum: ['auto', 'manual'],
                            default: 'auto',
                        },
                        items: [
                            {
                                _id: false,
                                lineIndex: { type: Number, required: true },
                                codeOfGood: { type: String, default: '' },
                                name: { type: String, default: '' },
                                quantity: { type: Number, required: true, min: 1 },
                            },
                        ],
                        recipient: {
                            // За замовчуванням — адреса із замовлення. Інша
                            // потрібна рідко, але коли потрібна, іншого способу
                            // її вказати немає.
                            useClientAddress: { type: Boolean, default: true },
                            // ⚠️ ПІБ окремими полями, бо Пошта хоче їх окремо.
                            // Раніше приходив один рядок, який ділився по
                            // пробілу «прізвище — решта», і «Іван Петренко»
                            // ставало прізвищем Іван: накладна виписувалась на
                            // неіснуючу людину, а помітно це вже у відділенні.
                            lastName: { type: String, default: '' },
                            firstName: { type: String, default: '' },
                            middleName: { type: String, default: '' },
                            // Зібраний ПІБ — для показу в картці. Пишеться
                            // беком із трьох полів вище, щоб не було двох
                            // правд про одне ім'я.
                            name: { type: String, default: '' },
                            phone: { type: String, default: '' },
                            cityName: { type: String, default: '' },
                            warehouseName: { type: String, default: '' },
                        },
                        // Накладений платіж ЦІЄЇ посилки. null — без нього.
                        codAmount: { type: Number, default: null },
                        // Статус саме цієї посилки. Заповнює трекінг — ЕТАП 2;
                        // у Етапі 1 поля існують, але крон їх ще не читає.
                        npStatusCode: { type: String, default: null },
                        npStatusText: { type: String, default: null },
                        npStatusUpdatedAt: { type: Date, default: null },
                    },
                    { timestamps: true }
                ),
            ],
            default: [],
        },
        // Сума передоплати для накладеного платежу. Рахується при створенні
        // замовлення (20% від together) і зберігається, щоб картка й майбутні
        // повідомлення показували те саме число, навіть якщо відсоток згодом
        // зміниться в налаштуваннях. Перераховується лише при зміні суми
        // замовлення, поки гроші ще не взяті.
        //
        // ⚠️ У момент переходу в «Оплачено» сюди лягає ФАКТИЧНО внесена сума,
        // яку менеджер вводить у картці: клієнти нерідко переказують не те, що
        // їм виставили. Від цього числа рахується решта накладеним — і в
        // картці, і в тексті для клієнта, і в самій накладній. Тобто до оплати
        // поле — прогноз, після оплати — факт (див. updateOrderById).
        prepaymentAmount: {
            type: Number,
            default: null,
        },
        // Чи вже списано товар із залишків по цьому замовленню.
        //
        // Прив'язувати повернення залишків до СТАТУСУ (як було: повертаємо,
        // якщо поточний "В роботі") небезпечно — щойно ланцюжок статусів
        // змінюється, залишки тихо пливуть. Прапорець каже факт, а не здогад:
        // списали при "Оплачено" → повернемо при скасуванні, і рівно один раз.
        stockDeducted: {
            type: Boolean,
            default: false,
        },
        // Ручна знижка, яку менеджер вносить у картці замовлення.
        //
        // ⚠️ Ці два поля адмінка надсилала З САМОГО ПОЧАТКУ, а схема їх не мала —
        // тож Mongoose їх мовчки викидав. Наслідок був не косметичний: після
        // збереження знижка не поверталась у відповіді, usePromoCode рахував її
        // заново як нуль і переписував `together` назад на суму без знижки. На
        // НАСТУПНІЙ зміні статусу ця сума їхала в базу — клієнту вже назвали
        // 10 000 ₴, а замовлення тихо ставало на 12 645 ₴.
        //
        // Тип вільний (число або рядок): порожнє поле адмінка шле як ''.
        personalDiscountRate: {
            type: Schema.Types.Mixed,
            default: '',
        },
        personalDiscountValue: {
            type: Schema.Types.Mixed,
            default: '',
        },
        // Чи бачив менеджер цей запис. Живе на СЕРВЕРІ, а не в браузері:
        // попереднє рішення тримало "побачено" в localStorage, тож рефреш,
        // інший пристрій чи другий менеджер бачили різне.
        //
        // Раз true — назавжди true: нове надходження — це НОВИЙ запис із
        // default false, наявний ніхто не «розпереглядає».
        isViewed: {
            type: Boolean,
            default: false,
        },

    },
    { versionKey: false, timestamps: true }
);

const Order = model('order', orderSchema);

module.exports = {
  schemas,
  Order,
};
