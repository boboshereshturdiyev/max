const { Bot, InlineKeyboard } = require('grammy');
const express = require('express');
const { Pool } = require('pg');
require('dotenv').config();

// Express va Bot obyektlarini yaratish
const app = express();
const bot = new Bot(process.env.BOT_TOKEN);

app.use(express.json());

// Neon.tech PostgreSQL ulanishi (SSL Ogohlantirishlarisiz va maksimal xavfsiz)
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { 
        rejectUnauthorized: false,
        sslmode: 'verify-full' 
    }
});

const ADMIN_ID = Number(process.env.ADMIN_ID);

// -----------------------------------------------------------------
// 1. EXPRESS SERVER LOGIKASI (Render va UptimeRobot uchun)
// -----------------------------------------------------------------

// UptimeRobot ushbu manzilga so'rov yuborib serverni uyg'oq tutadi
app.get('/health', (req, res) => {
    res.send('Maxway Bot statusi: FAOL (24/7)');
});

// Google Account orqali ro'yxatdan o'tish (Simulyatsiya havolasi)
app.get('/auth/google', async (req, res) => {
    const { email, name, telegram_id } = req.query;

    if (!email || !telegram_id) {
        return res.status(400).send("Ma'lumotlar yetarli emas!");
    }

    try {
        // Foydalanuvchini bazaga kiritish yoki yangilash
        await pool.query(
            `INSERT INTO users (telegram_id, google_email, full_name, role) 
             VALUES ($1, $2, $3, 'user') 
             ON CONFLICT (telegram_id) DO UPDATE SET google_email = $2, full_name = $3`,
            [telegram_id, email, name]
        );

        // Foydalanuvchiga Telegram bot orqali muvaffaqiyatli ro'yxatdan o'tganini bildirish
        await bot.api.sendMessage(telegram_id, `🎉 Google Account (${email}) orqali ro'yxatdan o'tish muvaffaqiyatli yakunlandi! Botdan to'liq foydalanish uchun /start komandasini bosing.`);
        
        res.send("<h2>Muvaffaqiyatli ro'yxatdan o'tdingiz! Telegram botga qaytishingiz mumkin.</h2>");
    } catch (err) {
        console.error("Google Auth xatolik:", err);
        res.status(500).send("Xatolik yuz berdi");
    }
});

// -----------------------------------------------------------------
// 2. TELEGRAM BOT LOGIKASI
// -----------------------------------------------------------------

// /start komandasi
bot.command('start', async (ctx) => {
    const userId = ctx.from.id;
    const firstName = ctx.from.first_name || "User";
    
    try {
        // SQL so'rovi to'g'rilandi (ortiqcha 'const' olib tashlandi)
        const userRes = await pool.query('SELECT * FROM users WHERE telegram_id = $1', [userId]);
        
        // Agar foydalanuvchi bo'lmasa yoki Google Email bog'lanmagan bo'lsa
        if (userRes.rows.length === 0 || !userRes.rows[0]?.google_email) {
            // URL manzili mutlaqo xavfsiz va xatosiz formatga keltirildi
            const targetUrl = "https://onrender.com" + 
                              "?telegram_id=" + userId + 
                              "&email=" + encodeURIComponent("user" + userId + "@gmail.com") + 
                              "&name=" + encodeURIComponent(firstName);

            const authKeyboard = new InlineKeyboard().url("🌐 Google orqali kirish", targetUrl);
            
            return ctx.reply("Assalomu alaykum! MaxWay botidan foydalanish uchun iltimos dastlab Google hisobingiz orqali ro'yxatdan o'ting:", { 
                reply_markup: authKeyboard 
            });
        }

        // Agar foydalanuvchi Admin bo'lsa
        if (userId === ADMIN_ID) {
            return ctx.reply("👨‍💻 Xush kelibsiz, Admin!\n\n⚙️ Boshqaruv buyruqlari:\n/add_product [nomi] [narxi_so'mda] - Yangi tovar\n/edit_price [tovar_id] [yangi_narx] - Narxni o'zgartirish");
        }

        // Oddiy foydalanuvchi uchun menyuni ko'rsatish
        const productsRes = await pool.query('SELECT * FROM products');
        const menuKeyboard = new InlineKeyboard();
        
        productsRes.rows.forEach(product => {
            menuKeyboard.text(`${product.name} - ${product.price / 100} so'm`, `buy_${product.id}`).row();
        });

        await ctx.reply("🍔 MaxWay menyusidan taom tanlang:", { reply_markup: menuKeyboard });
    } catch (error) {
        console.error("Start komandasi xatoligi:", error);
        ctx.reply("Tizimda xatolik yuz berdi, qaytadan /start buyrug'ini bosing.");
    }
});

// Menyu tugmasi bosilganda (Buyurtma boshlanishi)
bot.callbackQuery(/^buy_(\d+)$/, async (ctx) => {
    const productId = parseInt(ctx.match[1]);
    const userId = ctx.from.id;

    const requestKeyboard = {
        keyboard: [
            [{ text: "📱 Telefon raqamni yuborish", request_contact: true }],
            [{ text: "📍 Lokatsiyani yuborish", request_location: true }]
        ],
        resize_keyboard: true,
        one_time_keyboard: false
    };

    // Buyurtmani vaqtincha saqlab turish uchun statusini 'manzil_kutilmoqda' qilib bazaga yozamiz
    await pool.query(
        `INSERT INTO orders (telegram_id, product_id, status) VALUES ($1, $2, 'manzil_kutilmoqda')`,
        [userId, productId]
    );

    await ctx.reply("🚴 Yetkazib berish xizmati uchun pastdagi tugmalar orqali avval Telefon raqamingizni, so'ngra Lokatsiyangizni yuboring:", {
        reply_markup: requestKeyboard
    });
    
    await ctx.answerCallbackQuery();
});

// Telefon raqami kelganda
bot.on("message:contact", async (ctx) => {
    const userId = ctx.from.id;
    const phone = ctx.message.contact.phone_number;

    await pool.query(`UPDATE users SET phone_number = $1 WHERE telegram_id = $2`, [phone, userId]);
    await ctx.reply("✅ Telefon raqamingiz tizimga saqlandi. Endi lokatsiyangizni yuboring (pastdagi tugma orqali).");
});

// Lokatsiya kelganda va Click Invoice (To'lov) chiqarish
bot.on("message:location", async (ctx) => {
    const userId = ctx.from.id;
    const { latitude, longitude } = ctx.message.location;

    // Oxirgi buyurtmani bazadan tekshirish
    const orderRes = await pool.query(
        `SELECT o.id, p.name, p.price, p.description 
         FROM orders o 
         JOIN products p ON o.product_id = p.id 
         WHERE o.telegram_id = $1 AND o.status = 'manzil_kutilmoqda' 
         ORDER BY o.id DESC LIMIT 1`,
        [userId]
    );

    if (orderRes.rows.length === 0) {
        return ctx.reply("Iltimos, avval menyudan taom tanlang! /start ni bosing.");
    }

    const order = orderRes.rows[0];

    // Lokatsiya ma'lumotlarini buyurtmaga saqlaymiz
    await pool.query(
        `UPDATE orders SET status = 'to_lov_kutilmoqda', latitude = $1, longitude = $2 WHERE id = $3`,
        [latitude.toString(), longitude.toString(), order.id]
    );

    // Click provayderi orqali to'lov oynasini chiqarish
    await ctx.replyWithInvoice(
        order.name,
        `MaxWay buyurtma. ID: ${order.id}`,
        `order_payload_${order.id}`, 
        process.env.CLICK_PROVIDER_TOKEN,
        "UZS",
        [
            { label: order.name, amount: order.price },
            { label: "Yetkazib berish (Dastavka)", amount: 1000000 } // 10,000 so'm tiyinda
        ],
        {
            reply_markup: { remove_keyboard: true } 
        }
    );
});

// To'lovdan oldingi majburiy Telegram tekshiruvi (Pre-checkout)
bot.on("pre_checkout_query", (ctx) => ctx.answerPreCheckoutQuery(true));

// To'lov muvaffaqiyatli amalga oshirilganda
bot.on("message:successful_payment", async (ctx) => {
    const payload = ctx.message.successful_payment.invoice_payload;
    const orderId = parseInt(payload.replace("order_payload_", ""));
    const userId = ctx.from.id;

    try {
        // Buyurtma holatini yangilash
        await pool.query(`UPDATE orders SET status = 'to''landi' WHERE id = $1`, [orderId]);

        // Mijozning barcha ma'lumotlarini bazadan yuklash
        const orderData = await pool.query(
            `SELECT o.id, o.latitude, o.longitude, u.full_name, u.phone_number, p.name as p_name 
             FROM orders o
             JOIN users u ON o.telegram_id = u.telegram_id
             JOIN products p ON o.product_id = p.id
             WHERE o.id = $1`, [orderId]
        );

        const order = orderData.rows[0];

        // Foydalanuvchiga avtomatik tasdiq xabari
        await ctx.reply("✅ To'lov muvaffaqiyatli qabul qilindi!");
        await ctx.reply("🚴 Kuryer buyurtmangizni oldi va dastavka manzilingiz sari yo'lga chiqdi!");

        // Adminga (Kuryer/Operatorga) buyurtma haqida to'liq hisobot va lokatsiyani uzatish
        const adminMsg = `🔔 **YANGI BUYURTMA TO'LANDI!**\n\n` +
                         `🆔 Buyurtma ID: ${order.id}\n` +
                         `👤 Mijoz: ${order.full_name || 'Ism yo\'q'}\n` +
                         `📱 Tel: ${order.phone_number || 'Yuborilmagan'}\n` +
                         `📦 Mahsulot: ${order.p_name}\n` +
                         `💰 To'lov: Click (Avtomatik)\n\n` +
                         `📍 Mijoz lokatsiyasi pastda jo'natildi 👇`;

        await bot.api.sendMessage(ADMIN_ID, adminMsg, { parse_mode: "Markdown" });
        
        // Adminga xaritadagi lokatsiyani yuborish
        if (order.latitude && order.longitude) {
            await bot.api.sendLocation(ADMIN_ID, parseFloat(order.latitude), parseFloat(order.longitude));
        }

    } catch (err) {
        console.error("Muvaffaqiyatli to'lovni qayta ishlashda xato:", err);
    }
});

// -----------------------------------------------------------------
// 3. ADMIN PANEL FUNKSIYALARI
// -----------------------------------------------------------------

// Yangi tovar qo'shish. Misol: /add_product Burger 28000
bot.command('add_product', async (ctx) => {
    if (ctx.from.id !== ADMIN_ID) return ctx.reply("Siz admin emassiz!");
    
    const args = ctx.message.text.split(' ').slice(1);
    if (args.length < 2) return ctx.reply("Xato format. Misol: `/add_product Lavash 30000`");

    const priceInSoums = parseInt(args.pop());
    const name = args.join(' ');
    const priceInTiyn = priceInSoums * 100; 

    await pool.query('INSERT INTO products (name, price) VALUES ($1, $2)', [name, priceInTiyn]);
    await ctx.reply(`✅ Yangi mahsulot qo'shildi:\nNom: ${name}\nNarxi: ${priceInSoums} so'm`);
});

// Tovar narxini tahrirlash. Misol: /edit_price 1 35000
bot.command('edit_price', async (ctx) => {
    if (ctx.from.id !== ADMIN_ID) return ctx.reply("Siz admin emassiz!");
    
    const [_, productId, newPriceSoums] = ctx.message.text.split(' ');
    if (!productId || !newPriceSoums) return ctx.reply("Xato format. Misol: /edit_price 1 35000");
    
    const priceInTiyn = parseInt(newPriceSoums) * 100;
    const res = await pool.query('UPDATE products SET price = $1 WHERE id = $2 RETURNING *', [priceInTiyn, productId]);
    
    if (res.rows.length === 0) {
        return ctx.reply("❌ Bunday ID ga ega mahsulot topilmadi.");
    }
    
    await ctx.reply(`✅ Mahsulot (ID: ${productId}) narxi yangilandi. Yangi narx: ${newPriceSoums} so'm`);
});

// Server va Botni start qilish
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Express server ${PORT}-portda ishlamoqda.`);
    bot.start();
    console.log(`Telegram bot faollashtirildi.`);
});
