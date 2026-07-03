const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

// 🔒 إعدادات مشاركة الملفات
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const ALLOWED_FILE_TYPES = [
    'image/jpeg', 'image/png', 'image/gif', 'image/webp',
    'application/pdf', 'text/plain',
    'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
];

// إنشاء مجلد التحميلات إذا لم يكن موجوداً
if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOAD_DIR));

// 🔒 دالة للتحقق من نوع الملف
function isFileTypeAllowed(mimetype) {
    return ALLOWED_FILE_TYPES.includes(mimetype);
}

// 🔒 دالة لتنظيف اسم الملف
function sanitizeFileName(filename) {
    return filename.replace(/[^a-zA-Z0-9.\u0600-\u06FF_-]/g, '_');
}

// 🔒 دالة لتوليد اسم فريد للملف
function generateUniqueFileName(originalName) {
    const ext = path.extname(originalName);
    const name = path.basename(originalName, ext);
    const timestamp = Date.now();
    const random = crypto.randomBytes(4).toString('hex');
    return `${sanitizeFileName(name)}_${timestamp}_${random}${ext}`;
}

const users = new Map();
const userMessageCount = new Map();
const MAX_USERS = 100;
const MESSAGE_LIMIT = 60;

// 🔒 معدل تحميل الملفات لكل مستخدم
const userFileUploads = new Map();
const MAX_FILES_PER_HOUR = 10;

function canUploadFile(socketId) {
    const now = Date.now();
    const userStats = userFileUploads.get(socketId) || { count: 0, lastReset: now };
    
    // إعادة التعيين كل ساعة
    if (now - userStats.lastReset > 3600000) {
        userStats.count = 0;
        userStats.lastReset = now;
    }
    
    if (userStats.count >= MAX_FILES_PER_HOUR) {
        return false;
    }
    
    userStats.count++;
    userFileUploads.set(socketId, userStats);
    return true;
}

io.on('connection', (socket) => {
    console.log('👤 مستخدم جديد متصل:', socket.id);

    socket.on('join', (username) => {
        if (users.size >= MAX_USERS) {
            socket.emit('error', '⚠️ الغرفة ممتلئة! حاول مرة أخرى لاحقاً');
            socket.disconnect();
            return;
        }

        const existingUser = Array.from(users.values()).find(user => user.username === username);
        if (existingUser) {
            socket.emit('error', '⚠️ اسم المستخدم مستخدم بالفعل! اختر اسم آخر');
            return;
        }

        users.set(socket.id, {
            username: username,
            joinTime: new Date(),
            id: socket.id
        });

        console.log(`🎉 ${username} انضم إلى الدردشة (${users.size}/${MAX_USERS})`);

        socket.broadcast.emit('user-joined', username);
        io.emit('update-users', Array.from(users.values()).map(user => user.username));
    });

    // 📨 استقبال وإرسال الرسائل النصية
    socket.on('send-message', (data) => {
        const user = users.get(socket.id);
        if (!user) return;

        const messageData = {
            username: user.username,
            message: data.message,
            timestamp: new Date().toLocaleTimeString(),
            type: 'text'
        };

        io.emit('receive-message', messageData);
    });

    // 📁 استقبال وإرسال الملفات
    socket.on('send-file', (fileData) => {
        const user = users.get(socket.id);
        if (!user) {
            socket.emit('error', '❌ يجب الانضمام أولاً قبل مشاركة الملفات');
            return;
        }

        // 🔒 التحقق من معدل تحميل الملفات
        if (!canUploadFile(socket.id)) {
            socket.emit('error', `⚠️ تجاوزت الحد المسموح (${MAX_FILES_PER_HOUR} ملف في الساعة)`);
            return;
        }

        // 🔒 التحقق من حجم الملف
        if (fileData.size > MAX_FILE_SIZE) {
            socket.emit('error', `❌ حجم الملف كبير جداً (الحد الأقصى: ${MAX_FILE_SIZE / 1024 / 1024}MB)`);
            return;
        }

        // 🔒 التحقق من نوع الملف
        if (!isFileTypeAllowed(fileData.mimetype)) {
            socket.emit('error', '❌ نوع الملف غير مسموح به');
            return;
        }

        try {
            // إنشاء اسم فريد للملف
            const uniqueFileName = generateUniqueFileName(fileData.originalName);
            const filePath = path.join(UPLOAD_DIR, uniqueFileName);

            // حفظ الملف (تحويل base64 إلى binary)
            const fileBuffer = Buffer.from(fileData.data, 'base64');
            fs.writeFileSync(filePath, fileBuffer);

            // إعداد بيانات الملف للمشاركة
            const fileMessage = {
                username: user.username,
                type: 'file',
                fileInfo: {
                    originalName: fileData.originalName,
                    savedName: uniqueFileName,
                    size: fileData.size,
                    mimetype: fileData.mimetype,
                    url: `/uploads/${uniqueFileName}`,
                    timestamp: new Date().toLocaleTimeString()
                }
            };

            console.log(`📁 ${user.username} شارك ملف: ${fileData.originalName}`);
            
            // إرسال الملف لجميع المستخدمين
            io.emit('receive-message', fileMessage);

        } catch (error) {
            console.error('❌ خطأ في حفظ الملف:', error);
            socket.emit('error', '❌ فشل في مشاركة الملف');
        }
    });

    socket.on('disconnect', () => {
        const user = users.get(socket.id);
        if (user) {
            console.log(`👋 ${user.username} غادر الدردشة`);
            users.delete(socket.id);
        }
    });
});

// 🔧 تنظيف الملفات القديمة تلقائياً (كل 24 ساعة)
setInterval(() => {
    const now = Date.now();
    const maxAge = 24 * 60 * 60 * 1000; // 24 ساعة

    fs.readdir(UPLOAD_DIR, (err, files) => {
        if (err) return;

        files.forEach(file => {
            const filePath = path.join(UPLOAD_DIR, file);
            fs.stat(filePath, (err, stats) => {
                if (!err && (now - stats.mtime.getTime() > maxAge)) {
                    fs.unlinkSync(filePath);
                    console.log(`🧹 تم حذف الملف القديم: ${file}`);
                }
            });
        });
    });
}, 60 * 60 * 1000); // كل ساعة

const PORT = process.env.PORT || 3000;

server.listen(PORT, '0.0.0.0', () => {
    console.log('🚀 تطبيق الدردشة مع مشاركة الملفات يعمل الآن!');
    console.log('📁 مجلد التحميلات:', UPLOAD_DIR);
    console.log(`💾 الحد الأقصى لحجم الملف: ${MAX_FILE_SIZE / 1024 / 1024}MB`);
    console.log('🔒 الملفات المسموحة:', ALLOWED_FILE_TYPES.join(', '));
});