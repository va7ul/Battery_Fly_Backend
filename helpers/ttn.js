const { npPost, resolveCityRef, resolveWarehouse, NovaPoshtaError } = require('./novaposhta');
const { CASH_ON_DELIVERY } = require('./orderStatus');
// Спільний нормалізатор: той самий, яким CRM шукає клієнта за телефоном.
const { normalizePhone } = require('./phone');

// Дата відправлення у форматі Пошти — дд.мм.рррр.
function todayForNp() {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');

  return `${pad(now.getDate())}.${pad(now.getMonth() + 1)}.${now.getFullYear()}`;
}

// Отримувач як контрагент Нової Пошти.
//
// ⚠️ Ref отримувача НЕ можна вивести з імені: на відміну від міста й
// відділення, це запис у довіднику, якого може ще не існувати. Тому Пошта
// сама створює (або знаходить) приватну особу за іменем і телефоном, і
// повертає пару Ref — контрагента й контактної особи. Повторний виклик із
// тими самими даними дублікату не робить.
async function ensureRecipient({ firstName, lastName, middleName, phone }) {
  const created = await npPost('Counterparty', 'save', {
    FirstName: String(firstName || '').trim(),
    LastName: String(lastName || '').trim(),
    // По батькові Пошта приймає, але не вимагає — у неї воно теж необов'язкове.
    MiddleName: String(middleName || '').trim(),
    Phone: normalizePhone(phone),
    CounterpartyType: 'PrivatePerson',
    CounterpartyProperty: 'Recipient',
  });

  const party = created[0];

  if (!party || !party.Ref) {
    throw new NovaPoshtaError(['Нова Пошта не повернула отримувача']);
  }

  const contact = party.ContactPerson && party.ContactPerson.data && party.ContactPerson.data[0];

  if (!contact || !contact.Ref) {
    throw new NovaPoshtaError(['Нова Пошта не повернула контактну особу отримувача']);
  }

  return { ref: party.Ref, contactRef: contact.Ref };
}

// Тип послуги за категорією відділення.
//
// ⚠️ Жорстко зашитий WarehouseWarehouse зламав би більшість замовлень: у
// списку, який бачить клієнт на checkout, поштомати становлять переважну
// частину адрес (у Львові 2809 із 2967). Поле на checkout так і зветься —
// «Відділення/поштомат».
function serviceTypeFor(warehouse) {
  return warehouse.category === 'Postomat' ? 'WarehousePostomat' : 'WarehouseWarehouse';
}

// Скільки грошей Пошта має зібрати з отримувача.
//
// Тільки для накладеного платежу: решта способів оплати вже оплачені, і
// зворотна доставка грошей там означала б, що з клієнта візьмуть удруге.
function redeliverySum(order) {
  if (order.payment !== CASH_ON_DELIVERY) {
    return null;
  }

  const prepayment = Number(order.prepaymentAmount) || 0;
  const rest = Number(order.together) - prepayment;

  return rest > 0 ? rest : null;
}

// Опис місць відправлення.
//
// ⚠️ Пошта вимагає OptionsSeat навіть для однієї коробки: без нього
// InternetDocument.save відповідає «param OptionsSeat required» (код
// 20000201812). Самих Weight і VolumeGeneral їй не досить.
//
// Габарити — в САНТИМЕТРАХ (так їх і міряють), об'єм місця рахуємо самі в м³.
// Вага розподіляється між місцями порівну, а залишок від округлення додається
// до останнього — щоб сума ваг місць точно збіглася із загальною вагою.
function buildOptionsSeat({ seatsAmount, weight, width, length, height }) {
  const volumePerSeat = (width * length * height) / 1000000;
  const round = value => Math.round(value * 1000000) / 1000000;

  const базоваВага = Math.floor((weight / seatsAmount) * 100) / 100;
  const місця = [];

  for (let i = 0; i < seatsAmount; i += 1) {
    const останнє = i === seatsAmount - 1;
    const вага = останнє
      ? round(weight - базоваВага * (seatsAmount - 1))
      : базоваВага;

    місця.push({
      volumetricVolume: String(round(volumePerSeat)),
      volumetricWidth: String(width),
      volumetricLength: String(length),
      volumetricHeight: String(height),
      weight: String(вага),
    });
  }

  return { optionsSeat: місця, volumeGeneral: round(volumePerSeat * seatsAmount) };
}

// Чому Пошта відхилила накладений платіж.
//
// ⚠️ Відмова тут — це НЕ про payload, а про договір. Звичайна накладна з тими
// самими даними створюється; ламається лише накладений платіж. І «Післяплата»,
// і «Контроль оплати» — окремі послуги, які вмикає менеджер Нової Пошти, а для
// Контролю оплати потрібен ще договір із NovaPay.
//
// Питаємо в Пошти прямо, чи підключена послуга, щоб не радити менеджеру
// «зверніться до НП», коли річ насправді в іншому. Перевірка НЕ обов'язкова:
// якщо вона сама впаде, повідомлення просто лишиться загальнішим.
async function explainRedeliveryRefusal(counterpartyRef) {
  const загальне =
    'Нова Пошта відхилила накладений платіж: послуга «Контроль оплати» недоступна. ' +
    'Її підключає менеджер Нової Пошти, і потрібен ще окремий договір із NovaPay — ' +
    'саме на той рахунок надходять гроші. ' +
    'Поки її немає — створіть накладну без накладеного платежу (вкажіть у полі 0) ' +
    'і візьміть оплату іншим способом.';

  try {
    const options = await npPost('Counterparty', 'getCounterpartyOptions', {
      Ref: counterpartyRef,
    });
    const доступна = options[0] && options[0].CanAfterpaymentOnGoodsCost;

    if (доступна === false) {
      return (
        'Послуга «Контроль оплати» не підключена для вашого контрагента в Новій Пошті ' +
        '(CanAfterpaymentOnGoodsCost = false). Її вмикає менеджер НП, і потрібен ще ' +
        'договір із NovaPay. Поки її немає — створіть накладну без накладеного платежу ' +
        '(вкажіть у полі 0).'
      );
    }
  } catch (error) {
    console.error('[ttn] не вдалося перевірити опції контрагента:', error.message);
  }

  return загальне;
}

// methodProperties для InternetDocument.save.
//
// Зібрано в окремій функції, щоб payload було видно одним шматком: саме його
// доводиться звіряти з відповіддю Пошти, коли вона щось відхиляє.
function buildTtnPayload({
  order,
  sender,
  senderCity,
  senderWarehouse,
  recipient,
  city,
  warehouse,
  manual,
  recipientPhone,
}) {
  const { optionsSeat, volumeGeneral } = buildOptionsSeat({
    seatsAmount: manual.seatsAmount,
    weight: manual.weight,
    width: manual.width,
    length: manual.length,
    height: manual.height,
  });

  const payload = {
    // Платить отримувач — рішення власника. Готівкою на відділенні.
    PayerType: 'Recipient',
    PaymentMethod: 'Cash',
    DateTime: todayForNp(),
    CargoType: 'Parcel',
    ServiceType: serviceTypeFor(warehouse),

    Weight: String(manual.weight),
    VolumeGeneral: String(volumeGeneral),
    SeatsAmount: String(manual.seatsAmount),
    OptionsSeat: optionsSeat,
    Description: manual.description,
    Cost: String(manual.cost),

    CitySender: senderCity.ref,
    Sender: sender.counterpartyRef,
    SenderAddress: senderWarehouse.ref,
    ContactSender: sender.contactRef,
    SendersPhone: normalizePhone(sender.phone),

    CityRecipient: city.ref,
    Recipient: recipient.ref,
    RecipientAddress: warehouse.ref,
    ContactRecipient: recipient.contactRef,
    // ⚠️ Телефон приходить аргументом, бо посилка може їхати НЕ клієнтові:
    // «батарею мені, зарядку — на роботу». Без нього Пошта дзвонила б
    // замовникові про коробку, яку той не чекає. Замовчування — телефон
    // замовлення, як було до появи посилок.
    RecipientsPhone: normalizePhone(recipientPhone || order.tel),
  };

  if (manual.codAmount) {
    // ⚠️ Контроль оплати, а НЕ післяплата. Це дві різні послуги Пошти з
    // різними полями й різним рухом грошей:
    //
    //   Післяплата      → BackwardDeliveryData[{CargoType:'Money'}]
    //                     переказ, який відправник забирає у відділенні;
    //   Контроль оплати → AfterpaymentOnGoodsCost
    //                     гроші йдуть на банківський рахунок магазину.
    //
    // Власник підключає саме Контроль оплати — для магазину гроші на рахунку
    // краще за готівку у відділенні. Обидва поля разом НЕ шлемо.
    payload.AfterpaymentOnGoodsCost = manual.codAmount;
  }

  return payload;
}

// Створення накладної, коли місто й відділення ВЖЕ знайдені.
//
// ⚠️ Винесено сюди, бо шляхів до накладної тепер два, і вони відрізняються
// РІВНО одним — тим, як знайти адресу:
//
//   сайтове замовлення → назвами (місто й відділення зберігає checkout);
//   замовлення з Prom  → кодами (Prom дає Ref-и Пошти, а його людський рядок
//                        адреси з довідником не зіставляється).
//
// Усе інше — ліміт ваги відділення, контрагент-отримувач, збирання payload,
// виклик Пошти — однакове, і копіювати його вдруге означало б, що наступна
// правка дійде лише до одного з двох каналів.
async function створитиНакладнуЗаАдресою({ order, settings, manual, city, warehouse, отримувач }) {
  const senderCity = await resolveCityRef(settings.npSender.cityName);
  const senderWarehouse = await resolveWarehouse(
    settings.npSender.cityName,
    settings.npSender.warehouseName
  );

  // ⚠️ Перевіряємо ліміт САМІ, до звернення до Пошти: її власна відмова
  // звучить як внутрішній код помилки, і менеджер із неї не зрозуміє, що
  // треба просто зменшити вагу або змінити відділення.
  if (warehouse.maxWeight && manual.weight > warehouse.maxWeight) {
    throw new NovaPoshtaError([
      `Вага ${manual.weight} кг перевищує ліміт цього відділення (${warehouse.maxWeight} кг). ` +
        `Це ${warehouse.category === 'Postomat' ? 'поштомат' : 'відділення'}, ` +
        'оберіть меншу вагу або домовтесь про іншу адресу.',
    ]);
  }

  const recipient = await ensureRecipient({
    firstName: отримувач.firstName,
    lastName: отримувач.lastName,
    middleName: отримувач.middleName,
    phone: отримувач.phone,
  });

  const payload = buildTtnPayload({
    order,
    sender: settings.npSender,
    senderCity,
    senderWarehouse,
    recipient,
    city,
    warehouse,
    manual,
    recipientPhone: отримувач.phone,
  });

  const created = await npPost('InternetDocument', 'save', payload);
  const document = created[0];

  if (!document || !document.IntDocNumber) {
    throw new NovaPoshtaError(['Нова Пошта не повернула номер ТТН']);
  }

  return {
    ttn: document.IntDocNumber,
    ttnRef: document.Ref || null,
    cost: document.CostOnSite,
    estimatedDeliveryDate: document.EstimatedDeliveryDate,
    serviceType: payload.ServiceType,
    warehouseCategory: warehouse.category,
  };
}

module.exports = {
  створитиНакладнуЗаАдресою,
  explainRedeliveryRefusal,
  buildOptionsSeat,
  normalizePhone,
  todayForNp,
  ensureRecipient,
  serviceTypeFor,
  redeliverySum,
  buildTtnPayload,
  resolveCityRef,
  resolveWarehouse,
};
