require('dotenv').config();
const { Telegraf } = require('telegraf');
const { BedrockRuntimeClient, InvokeModelCommand } = require('@aws-sdk/client-bedrock-runtime');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
// Initialize bot and AWS
const token = process.env.TELEGRAM_TOKEN || '7975660309:AAG58GTSGWjtSnV3YrVMAwGfU5x2syIJuew';
const bot = new Telegraf(token);

console.log('Bot token:', token ? 'set' : 'Missing');
const bedrock = new BedrockRuntimeClient({
    region: 'us-east-1',
});
// Database setup - this creates skye_ai.db automatically
const dbPath = path.join(__dirname, 'skye_ai.db');
const db = new sqlite3.Database(dbPath);
// Create tables
db.serialize(() => {
    // Users table
    db.run(`CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telegram_id TEXT UNIQUE,
        username TEXT,
        join_date DATETIME DEFAULT CURRENT_TIMESTAMP,
        chat_count INTEGER DEFAULT 0,
        image_count INTEGER DEFAULT 0,
        premium_level TEXT DEFAULT 'none',
        plan_type TEXT DEFAULT 'free',
        expiry_date DATETIME,
        last_reset_date DATE DEFAULT CURRENT_DATE
    )`);
    // Chat history for AI memory
    db.run(`CREATE TABLE IF NOT EXISTS chat_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        role TEXT,
        content TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(user_id) REFERENCES users(id)
    )`);
    // Ready-made prompts table
    db.run(`CREATE TABLE IF NOT EXISTS prompts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        question TEXT,
        youtube_link TEXT,
        category TEXT DEFAULT 'general',
        is_active BOOLEAN DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    // Add sample prompts
    db.get("SELECT COUNT(*) as count FROM prompts", (err, row) => {
        if (err) {
            console.error('Error checking prompts:', err);
            return;
        }
       
        if (row.count === 0) {
            const stmt = db.prepare("INSERT INTO prompts (question, youtube_link) VALUES (?, ?)");
            const samplePrompts = [
                ["What can I do to succeed in life?", "https://youtube.com/success-life"],
                ["How can I start a business with no money?", "https://youtube.com/business-no-money"],
                ["Best AI tools for students", "https://youtube.com/ai-tools-students"],
                ["How to learn coding fast", "https://youtube.com/learn-coding-fast"]
            ];
           
            samplePrompts.forEach(prompt => stmt.run(prompt[0], prompt[1]));
            stmt.finalize();
            console.log('✅ Sample prompts added');
        }
    });
});
// User management functions
function getUser(telegramId, username, callback) {
    db.get("SELECT * FROM users WHERE telegram_id = ?", [telegramId], (err, user) => {
        if (err) return callback(err);
       
        if (!user) {
            // Create new user
            db.run("INSERT INTO users (telegram_id, username) VALUES (?, ?)",
                   [telegramId, username], function(err) {
                if (err) return callback(err);
                db.get("SELECT * FROM users WHERE id = ?", [this.lastID], callback);
            });
        } else {
            // Reset daily limits if new day
            const today = new Date().toISOString().split('T')[0];
            if (user.last_reset_date !== today && user.premium_level === 'none') {
                db.run("UPDATE users SET chat_count = 0, image_count = 0, last_reset_date = ? WHERE telegram_id = ?",
                       [today, telegramId]);
                user.chat_count = 0;
                user.image_count = 0;
            }
            callback(null, user);
        }
    });
}
function updateUsage(telegramId, type, callback) {
    const field = type === 'chat' ? 'chat_count' : 'image_count';
    db.run(`UPDATE users SET ${field} = ${field} + 1 WHERE telegram_id = ?`, [telegramId], callback);
}
function canUseFeature(user, type) {
    if (user.premium_level !== 'none') return true;
    const limits = { chat: 15, image: 3 };
    const used = type === 'chat' ? user.chat_count : user.image_count;
    return used < limits[type];
}
// AI Memory System - gets last 20 messages
function getConversationHistory(userId, callback) {
    db.all(`SELECT role, content FROM chat_history
            WHERE user_id = ?
            ORDER BY timestamp DESC LIMIT 20`, [userId], (err, rows) => {
        callback(err, rows ? rows.reverse() : []);
    });
}
function saveToHistory(userId, role, content) {
    db.run("INSERT INTO chat_history (user_id, role, content) VALUES (?, ?, ?)",
           [userId, role, content]);
}
// Start command
bot.start(async (ctx) => {
    const user = await new Promise((resolve) => {
        getUser(ctx.from.id.toString(), ctx.from.username, (err, user) => {
            if (err) {
                console.error('Error getting user:', err);
                // Create a default user object to prevent crashes
                resolve({
                    chat_count: 0,
                    image_count: 0,
                    premium_level: 'none'
                });
            } else {
                resolve(user);
            }
        });
    });
    const welcomeText = `👋 Welcome to Skye AI — your smart AI companion!
Your usage today:
📝 Messages: ${user.chat_count}/15 (free) ${user.premium_level !== 'none' ? '♾️ (premium)' : ''}
🖼️ Images: ${user.image_count}/3 (free) ${user.premium_level !== 'none' ? '♾️ (premium)' : ''}
Choose an option below:`;
    await ctx.reply(welcomeText, {
        reply_markup: {
            keyboard: [
                ['💬 Chat with AI', '🖼️ Generate Image'],
                ['📚 Ready-made Prompts', '💎 Upgrade Plan'],
                ['📊 My Usage', '🔗 Social Media']
            ],
            resize_keyboard: true
        }
    });
});
// Show ready-made prompts
bot.hears('📚 Ready-made Prompts', async (ctx) => {
    db.all("SELECT * FROM prompts WHERE is_active = 1", async (err, prompts) => {
        if (err) {
            console.error('Error fetching prompts:', err);
            await ctx.reply('Error loading prompts. Please try again later.');
            return;
        }
        if (!prompts || prompts.length === 0) {
            await ctx.reply('No prompts available yet. Check back later!');
            return;
        }
        for (const prompt of prompts) {
            await ctx.reply(`💭 ${prompt.question}`, {
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: '⚡ Explore with Skye AI', callback_data: `prompt_ai_${prompt.id}` },
                            { text: '🎥 Watch on YouTube', url: prompt.youtube_link || 'https://youtube.com' }
                        ]
                    ]
                }
            });
        }
    });
});
// Handle prompt button clicks
bot.action(/prompt_ai_(.+)/, async (ctx) => {
    const promptId = ctx.match[1];
   
    db.get("SELECT * FROM prompts WHERE id = ?", [promptId], async (err, prompt) => {
        if (err || !prompt) {
            await ctx.answerCbQuery('Error loading prompt.');
            return;
        }
        const user = await new Promise((resolve) => {
            getUser(ctx.from.id.toString(), ctx.from.username, (err, user) => resolve(user));
        });
        // Check if user can chat
        if (!canUseFeature(user, 'chat')) {
            await ctx.answerCbQuery('Daily limit reached!');
            await showUpgradeOptions(ctx);
            return;
        }
        await ctx.answerCbQuery('Generating AI response...');
        await ctx.sendChatAction('typing');
        try {
            const response = await getAIResponse(user.id, prompt.question);
            await updateUsage(ctx.from.id.toString(), 'chat', () => {});
            await ctx.reply(response);
        } catch (error) {
            console.error('AI Response error:', error);
            await ctx.reply('Sorry, I encountered an error generating the response.');
        }
    });
});
// Admin command to add new prompts
bot.command('addprompt', async (ctx) => {
    // Basic admin check (you can make this more secure)
    const adminIds = [process.env.ADMIN_TELEGRAM_ID || 'YOUR_TELEGRAM_ID_HERE']; // Replace with your actual Telegram ID
   
    if (!adminIds.includes(ctx.from.id.toString())) {
        await ctx.reply('❌ This command is for admins only.');
        return;
    }
    const messageText = ctx.message.text;
   
    // Extract data from: /addprompt Question | YouTube Link
    const parts = messageText.split('|').map(part => part.trim());
   
    if (parts.length < 2) {
        await ctx.reply(`❌ Invalid format! Use:\n/addprompt Question | YouTube Link\n\nExample:\n/addprompt How to stay motivated | https://youtube.com/motivation`);
        return;
    }
    const command = parts[0].replace('/addprompt', '').trim();
    const youtubeLink = parts[1];
   
    if (!command || !youtubeLink) {
        await ctx.reply('❌ Please provide both a question and YouTube link.');
        return;
    }
    // Save to database
    db.run("INSERT INTO prompts (question, youtube_link) VALUES (?, ?)",
           [command, youtubeLink], async function(err) {
        if (err) {
            console.error('Error saving prompt:', err);
            await ctx.reply('❌ Error saving prompt to database.');
            return;
        }
        await ctx.reply(`✅ New prompt added successfully!\n\n💭 "${command}"\n🔗 ${youtubeLink}\n\nThis will now appear in all users' ready-made prompts!`);
       
        console.log(`📝 New prompt added: "${command}"`);
    });
});
// AI Chat Function
async function getAIResponse(userId, userMessage) {
    return new Promise((resolve, reject) => {
        getConversationHistory(userId, async (err, history) => {
            if (err) return reject(err);
            // Build messages array for Claude
            const messages = [
                ...history.map(msg => ({
                    role: msg.role,
                    content: msg.content
                })),
                { role: "user", content: userMessage }
            ];
            try {
                const command = new InvokeModelCommand({
                    modelId: 'anthropic.claude-3-haiku-20240307-v1:0',
                    contentType: 'application/json',
                    body: JSON.stringify({
                        anthropic_version: "bedrock-2023-05-31",
                        max_tokens: 1000,
                        messages: messages,
                        system: "You are Skye AI, a helpful and friendly assistant. Provide concise, useful responses."
                    })
                });
                const response = await bedrock.send(command);
                const result = JSON.parse(Buffer.from(response.body).toString());
                const aiResponse = result.content[0].text;
               
                saveToHistory(userId, "user", userMessage);
                saveToHistory(userId, "assistant", aiResponse);
               
                resolve(aiResponse);
            } catch (error) {
                console.error('AWS Bedrock error:', error);
                reject(error);
            }
        });
    });
}
// Image Generation
async function generateImage(prompt) {
    try {
        // Clean the prompt
        const cleanPrompt = prompt.replace(/generate image|create image|make image|draw|photo|picture/gi, '').trim();
       
        console.log('🖼️ Generating image with prompt:', cleanPrompt);
       
        const command = new InvokeModelCommand({
            modelId: 'stability.stable-diffusion-xl-v1',
            contentType: 'application/json',
            body: JSON.stringify({
                text_prompts: [{ text: cleanPrompt, weight: 1.0 }],
                cfg_scale: 10,
                steps: 30,
                width: 512,
                height: 512,
                seed: 0
            })
        });
        const response = await bedrock.send(command);
        const result = JSON.parse(Buffer.from(response.body).toString());
       
        if (result.artifacts && result.artifacts.length > 0) {
            return Buffer.from(result.artifacts[0].base64, 'base64');
        } else {
            throw new Error('No image artifacts returned from model');
        }
    } catch (error) {
        console.error('❌ Image generation failed:', error);
        throw error;
    }
}
const paymentPlans = {
    'daily': { stars: 5, days: 1 },
    'weekly': { stars: 30, days: 7 },
    'monthly': { stars: 100, days: 30 }
};
// Upgrade plan handler
bot.hears('💎 Upgrade Plan', async (ctx) => {
    await showUpgradeOptions(ctx);
});
// Show upgrade options
async function showUpgradeOptions(ctx) {
    await ctx.reply(`📊 Upgrade Your Plan
Free limits:
📝 15 messages/day
🖼️ 3 images/day
Choose a plan for unlimited access:`, {
        reply_markup: {
            inline_keyboard: [
                [
                    { text: '💫 1-Day (5 Stars)', callback_data: 'upgrade_daily' },
                    { text: '🌙 1-Week (30 Stars)', callback_data: 'upgrade_weekly' }
                ],
                [
                    { text: '🌟 1-Month (100 Stars)', callback_data: 'upgrade_monthly' }
                ]
            ]
        }
    });
}
// Handle upgrade selections
bot.action(/upgrade_(.+)/, async (ctx) => {
    const plan = ctx.match[1];
    const planInfo = paymentPlans[plan];
   
    if (!planInfo) {
        await ctx.answerCbQuery('Invalid plan selected');
        return;
    }
   
    await ctx.answerCbQuery(`Selected ${plan} plan`);
   
    await ctx.reply(`🎉 You selected the ${plan} plan!
💰 Price: ${planInfo.stars} Stars
⏰ Duration: ${planInfo.days} day(s)
✅ Unlimited messages & images
To activate:
1. Send ${planInfo.stars} Stars to this bot
2. Use /confirm after sending
3. Enjoy premium features!`);
});
// Confirm payment command
bot.command('confirm', async (ctx) => {
    await ctx.reply(`✅ Payment Confirmation
To confirm your plan upgrade:
1. Send Stars to this bot
2. Forward the payment receipt here 
3. I'll activate your plan immediately
Available Plans:
💫 Daily - 5 Stars
🌙 Weekly - 30 Stars
🌟 Monthly - 100 Stars
Send Stars now and forward the receipt!`);
});
// Usage stats
bot.hears('📊 My Usage', async (ctx) => {
    const user = await new Promise((resolve) => {
        getUser(ctx.from.id.toString(), ctx.from.username, (err, user) => resolve(user));
    });
    const usageText = `📊 Your Usage Summary:
📝 Messages today: ${user.chat_count}/15 ${user.premium_level !== 'none' ? '♾️' : ''}
🖼️ Images today: ${user.image_count}/3 ${user.premium_level !== 'none' ? '♾️' : ''}
💎 Plan: ${user.premium_level === 'none' ? 'Free' : user.plan_type}
${user.premium_level !== 'none' && user.expiry_date ? `⏰ Expires: ${new Date(user.expiry_date).toLocaleDateString()}` : ''}
${user.premium_level === 'none' ? '💎 Use "Upgrade Plan" to get unlimited access!' : '🚀 Thanks for being a premium user!'}`;
    await ctx.reply(usageText);
});
// Social media
bot.hears('🔗 Social Media', async (ctx) => {
    await ctx.reply('🌐 Connect with us:', {
        reply_markup: {
            inline_keyboard: [[
                { text: '📱 Telegram Channel', url: 'https://t.me/skye_ai_channel' },
                { text: '📘 Facebook', url: 'https://facebook.com/skyeai' }
            ]]
        }
    });
});
// Chat handler - sets mode
let userStates = new Map();
bot.hears('💬 Chat with AI', async (ctx) => {
    userStates.set(ctx.from.id, 'chat');
    await ctx.reply('💬 Chat mode activated! Send me any message and I\'ll respond with AI.\n\nType /stop to exit chat mode.');
});
// Image generation handler - sets mode
bot.hears('🖼️ Generate Image', async (ctx) => {
    const user = await new Promise((resolve) => {
        getUser(ctx.from.id.toString(), ctx.from.username, (err, user) => resolve(user));
    });
    if (!canUseFeature(user, 'image')) {
        return await showUpgradeOptions(ctx);
    }
    userStates.set(ctx.from.id, 'image');
    await ctx.reply('🎨 Image generation mode activated! Send me a description of the image you want to generate!\n\nExample: "a lion with a crown in jungle"\nType /stop to exit image mode.');
});
// Stop command to exit modes
bot.command('stop', async (ctx) => {
    userStates.delete(ctx.from.id);
    await ctx.reply('🚫 Mode exited. Use the menu to choose another action.');
});
// Main message handler for regular chat and image generation
bot.on('text', async (ctx) => {
    // Skip commands and menu buttons
    if (ctx.message.text.startsWith('/')) {
        return;
    }
    const menuButtons = [
        '💬 Chat with AI', '🖼️ Generate Image',
        '📚 Ready-made Prompts', '💎 Upgrade Plan',
        '📊 My Usage', '🔗 Social Media'
    ];
   
    if (menuButtons.includes(ctx.message.text)) {
        return;
    }
    const user = await new Promise((resolve) => {
        getUser(ctx.from.id.toString(), ctx.from.username, (err, user) => resolve(user));
    });
    const userState = userStates.get(ctx.from.id);
    const isImageRequest = userState === 'image' ||
                          ctx.message.text.toLowerCase().includes('generate image') ||
                          ctx.message.text.toLowerCase().includes('create image') ||
                          ctx.message.text.toLowerCase().includes('draw');
    if (isImageRequest) {
        // Handle image generation
        if (!canUseFeature(user, 'image')) {
            userStates.delete(ctx.from.id);
            return await showUpgradeOptions(ctx);
        }
        await ctx.sendChatAction('upload_photo');
        try {
            const imageBuffer = await generateImage(ctx.message.text);
            await ctx.replyWithPhoto({ source: imageBuffer });
            await updateUsage(ctx.from.id.toString(), 'image', () => {});
            // Keep in image mode for next image
        } catch (error) {
            console.error('Image generation error:', error);
            await ctx.reply('Sorry, I encountered an error generating the image. Please try a different description.');
            userStates.delete(ctx.from.id);
        }
    } else {
        // Handle regular chat (default behavior)
        if (!canUseFeature(user, 'chat')) {
            return await showUpgradeOptions(ctx);
        }
        await ctx.sendChatAction('typing');
        try {
            const response = await getAIResponse(user.id, ctx.message.text);
            await updateUsage(ctx.from.id.toString(), 'chat', () => {});
            await ctx.reply(response);
        } catch (error) {
            console.error('Chat error:', error);
            await ctx.reply('Sorry, I encountered an error processing your message. Please try again.');
        }
    }
});
// Error handling
bot.catch((err, ctx) => {
    console.error(`Error for ${ctx.updateType}:`, err);
});
// Start the bot with proper error handling
async function startBot() {
    try {
        // Test connections
        console.log('🔧 Checking configuration...');
        console.log('Telegram Token:', process.env.TELEGRAM_TOKEN ? '✓ Set' : '✗ Missing');
        console.log('AWS Access Key:', process.env.AWS_ACCESS_KEY_ID ? '✓ Set' : '✗ Missing');
       
        // Test database connection
        db.get("SELECT name FROM sqlite_master WHERE type='table'", (err, row) => {
            if (err) {
                console.log('❌ Database error:', err);
            } else {
                console.log('✅ Database: Connected successfully');
            }
        });
        await bot.launch();
        console.log('🚀 Skye AI Bot is running with ALL features!');
        console.log('✅ Database & User Management');
        console.log('✅ AI Chat with Memory (20 messages)');
        console.log('✅ Image Generation');
        console.log('✅ Ready-made Prompts System');
        console.log('✅ Admin /addprompt command');
        console.log('✅ Payment & Upgrade System');
        console.log('✅ Daily Limits (15 chats, 3 images)');
       
        // Enable graceful stop
        process.once('SIGINT', () => bot.stop('SIGINT'));
        process.once('SIGTERM', () => bot.stop('SIGTERM'));
       
    } catch (error) {
        console.error('❌ Failed to start bot:', error);
        process.exit(1);
    }
}
// Start the application
startBot();