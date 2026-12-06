const Joi = require('joi');
const { Schema, model } = require('mongoose');

const schemas = {

}

const productSchema = new Schema(
    {
        codeOfGood: {
            type: String,
            unique: true,
        },
        name: {
            type: String,
            required: [true, 'Name is required']
        },
        description: {
            type: String,
            required: [true, 'Description is required']
        },
        image: {
            type: Array,
            required: [true, 'Image is required']
        },
        price: {
            type: String,
            required: [true, 'Price is required']
        },
        quantity: {
            type: Number,
            required: [true, 'Quantity is required']
        },
        sale: {
            type: Boolean,
            required: [true, 'Sale is required'],
            default: false
        },
        discount: {
            type: Number,
            required: [true, 'Sale price is required']
        },
        popular: {
            type: Boolean,
            required: [true, 'Popular is required'],
            default: false
        },
        category: {
            type: String,
            required: [true, 'Category is required']
        },
        capacity: {
            type: Object,
            
            any: {
                type: Object,
                description: {
                    type: String,
                },
                price: {
                    type: Number
                },
                holder: {
                    type: Number,
                    default: 0
                },
            },
            required: [true, 'capacity is required']
        },
        holder: {
            type: Boolean,
        },
        information: {
            type: String,
            required: [true, 'Information is required']
        },
        // ─── ЗАЛИШОК ПО ЄМНОСТЯХ ────────────────────────────────────────
        //
        // ⚠️ МАСИВ, а не поле всередині `capacity`. Ключ ємності тут —
        // ЗНАЧЕННЯ, а не ім'я поля, і це не стиль, а необхідність: реальні
        // ключі бувають дробовими («11.6»), а Mongo читає крапку в шляху як
        // вкладеність. `$inc` по `capacity.11.6.quantity` НЕ чіпає ємність
        // «11.6» — він створює поруч фантомну гілку `{"11": {"6": {…}}}` і
        // звітує modifiedCount: 1. Перевірено запитом.
        //
        // Масив дає ще дві речі, неможливі в об'єкті: атомарний $inc по
        // конкретній ємності (arrayFilters) і захист від мінуса одним
        // запитом ($elemMatch у фільтрі).
        //
        // Порожній масив означає «товар без ємностей» — у таких залишок
        // лишається на рівні товару, у полі `quantity`.
        capacityStock: {
            type: [
                new Schema(
                    {
                        _id: false,
                        // Рівно той самий ключ, що й у `capacity`.
                        key: { type: String, required: true },
                        quantity: { type: Number, default: 0 },
                        // Позиція в каталозі Prom, з якою зіставлена ця
                        // ємність. null — не зіставлено, і тоді ми в Prom по
                        // ній не пишемо НІЧОГО.
                        promProductId: { type: Number, default: null },
                        // Кількість, яку Prom востаннє ПРИЙНЯВ.
                        //
                        // ⚠️ Саме звідси береться «що змінилось»: шлемо лише
                        // рядки, де quantity !== syncedQuantity. Окремий
                        // прапорець «брудно» губився б при падінні проходу,
                        // а порівняння переживає і падіння, і перезапуск.
                        syncedQuantity: { type: Number, default: null },
                        // Причина останньої невдачі від Prom — щоб менеджер
                        // бачив її в адмінці, а не шукав у логах.
                        syncError: { type: String, default: null },
                    },
                    { _id: false }
                ),
            ],
            default: [],
        },
        // Зіставлення й стан синхронізації для товарів БЕЗ ємностей.
        // У ємнісних ці ж дані лежать усередині capacityStock, по рядку на
        // ємність.
        promProductId: {
            type: Number,
            default: null,
        },
        syncedQuantity: {
            type: Number,
            default: null,
        },
        syncError: {
            type: String,
            default: null,
        },
        // Позиція товару в СВОЄМУ списку (див. helpers/productScopes.js).
        // Менший order — вище. null означає «порядок ще не заданий»: такі
        // товари сортуються після впорядкованих.
        order: {
            type: Number,
            default: null,
        },
        },
    
    { versionKey: false, timestamps: true }
);

const ProductZbirky = model('products_zbirkies', productSchema);

module.exports = {
  schemas,
  ProductZbirky,
};
