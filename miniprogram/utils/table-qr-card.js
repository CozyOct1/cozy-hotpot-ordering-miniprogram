const CARD_WIDTH = 900;
const CARD_HEIGHT = 1200;
const LOGO_PATH = '/images/brand-logo.png';

const COLORS = {
    background: '#fff6e9',
    ink: '#2a221e',
    red: '#a83328',
    gold: '#c99555',
    muted: '#7a6252',
    soft: '#f8e6d2',
    white: '#ffffff',
    line: '#e8d3bb',
};

function setFont(ctx, weight, size) {
    ctx.font = weight + ' ' + size + 'px sans-serif';
}

function fitFontSize(ctx, text, maxWidth, start, minimum, weight = 'bold') {
    let size = start;
    setFont(ctx, weight, size);
    while (size > minimum && ctx.measureText(text).width > maxWidth) {
        size -= 8;
        setFont(ctx, weight, size);
    }
    return size;
}

function fitText(ctx, text, maxWidth) {
    const value = String(text || '');
    if (!value || ctx.measureText(value).width <= maxWidth) return value;
    let cut = value;
    while (cut.length > 1 && ctx.measureText(cut + '…').width > maxWidth) cut = cut.slice(0, -1);
    return cut + '…';
}

function roundRect(ctx, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + width - r, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + r);
    ctx.lineTo(x + width, y + height - r);
    ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
    ctx.lineTo(x + r, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
}

function drawCorners(ctx, x, y, width, height, length) {
    ctx.beginPath();
    ctx.moveTo(x, y + length);
    ctx.lineTo(x, y);
    ctx.lineTo(x + length, y);
    ctx.moveTo(x + width - length, y);
    ctx.lineTo(x + width, y);
    ctx.lineTo(x + width, y + length);
    ctx.moveTo(x, y + height - length);
    ctx.lineTo(x, y + height);
    ctx.lineTo(x + length, y + height);
    ctx.moveTo(x + width - length, y + height);
    ctx.lineTo(x + width, y + height);
    ctx.lineTo(x + width, y + height - length);
    ctx.stroke();
}

function drawTableQrCard(ctx, image, info = {}) {
    if (!ctx) throw new Error('缺少桌码画布');
    const displayCode = String(info.displayCode || info.code || '桌号').trim() || '桌号';
    const shopName = String(info.shopName || '小牛火锅点餐').trim() || '小牛火锅点餐';
    const tableName = String(info.tableName || '').trim();
    const logo = info.logo || null;
    const width = CARD_WIDTH;
    const height = CARD_HEIGHT;

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = COLORS.soft;
    ctx.beginPath();
    ctx.arc(820, 92, 196, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(78, 1130, 156, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = COLORS.line;
    ctx.beginPath();
    ctx.arc(158, 286, 16, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(750, 300, 12, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = COLORS.red;
    ctx.lineWidth = 14;
    roundRect(ctx, 42, 42, width - 84, height - 84, 52);
    ctx.stroke();
    ctx.strokeStyle = COLORS.gold;
    ctx.lineWidth = 4;
    roundRect(ctx, 68, 68, width - 136, height - 136, 36);
    ctx.stroke();

    if (logo) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(114, 128, 44, 0, Math.PI * 2);
        ctx.closePath();
        ctx.clip();
        ctx.drawImage(logo, 70, 84, 88, 88);
        ctx.restore();
        ctx.strokeStyle = COLORS.white;
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.arc(114, 128, 47, 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeStyle = COLORS.red;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(114, 128, 51, 0, Math.PI * 2);
        ctx.stroke();
    } else {
        ctx.fillStyle = COLORS.red;
        ctx.beginPath();
        ctx.arc(112, 126, 42, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = COLORS.white;
        setFont(ctx, 'bold', 46);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('牛', 112, 129);
    }

    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = COLORS.ink;
    fitFontSize(ctx, shopName, 420, 38, 24, 'bold');
    ctx.fillText(fitText(ctx, shopName, 420), 180, 118);
    ctx.fillStyle = COLORS.muted;
    setFont(ctx, 'normal', 23);
    ctx.fillText('扫码点餐 · 同桌一起点', 182, 156);

    ctx.strokeStyle = COLORS.red;
    ctx.lineWidth = 3;
    roundRect(ctx, 730, 94, 98, 48, 24);
    ctx.stroke();
    ctx.fillStyle = COLORS.red;
    setFont(ctx, 'bold', 24);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('桌 码', 779, 119);

    ctx.strokeStyle = COLORS.gold;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(122, 196);
    ctx.lineTo(428, 196);
    ctx.moveTo(472, 196);
    ctx.lineTo(778, 196);
    ctx.stroke();
    ctx.fillStyle = COLORS.red;
    ctx.beginPath();
    ctx.moveTo(450, 187);
    ctx.lineTo(460, 196);
    ctx.lineTo(450, 205);
    ctx.lineTo(440, 196);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = COLORS.red;
    setFont(ctx, 'bold', 28);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('桌  号', 450, 252);

    ctx.fillStyle = COLORS.ink;
    fitFontSize(ctx, displayCode, 690, 168, 64, 'bold');
    ctx.fillText(fitText(ctx, displayCode, 690), 450, 408);

    ctx.fillStyle = COLORS.muted;
    setFont(ctx, 'normal', 28);
    ctx.fillText(fitText(ctx, tableName || '请核对桌号后开始点餐', 640), 450, 462);

    ctx.save();
    ctx.shadowColor = 'rgba(88, 52, 32, 0.16)';
    ctx.shadowBlur = 24;
    ctx.shadowOffsetY = 10;
    ctx.fillStyle = COLORS.white;
    roundRect(ctx, 210, 500, 480, 480, 42);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = COLORS.line;
    ctx.lineWidth = 4;
    roundRect(ctx, 210, 500, 480, 480, 42);
    ctx.stroke();

    ctx.strokeStyle = COLORS.red;
    ctx.lineWidth = 5;
    ctx.lineCap = 'round';
    drawCorners(ctx, 192, 482, 516, 516, 36);

    if (image) ctx.drawImage(image, 250, 540, 400, 400);

    ctx.fillStyle = COLORS.ink;
    setFont(ctx, 'bold', 32);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('扫码开桌 · 点菜 · 加菜', 450, 1058);
    ctx.fillStyle = COLORS.muted;
    setFont(ctx, 'normal', 23);
    ctx.fillText('同桌可同时点餐 · 请核对桌号', 450, 1100);

    ctx.restore();
}

function resolveImagePath(src) {
    return new Promise((resolve) => {
        if (!src) { resolve(''); return; }
        if (typeof wx === 'undefined' || typeof wx.getImageInfo !== 'function') { resolve(src); return; }
        try {
            wx.getImageInfo({
                src,
                success: (info) => resolve((info && info.path) || src),
                fail: () => resolve(src),
            });
        } catch (error) {
            resolve(src);
        }
    });
}

function loadCanvasImage(canvas, src) {
    return new Promise((resolve, reject) => {
        if (!canvas || typeof canvas.createImage !== 'function') {
            reject(new Error('当前画布不支持加载图片'));
            return;
        }
        const image = canvas.createImage();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('桌码图片加载失败'));
        image.src = src;
    });
}

async function loadOptionalImage(canvas, src) {
    if (!src) return null;
    try {
        return await loadCanvasImage(canvas, await resolveImagePath(src));
    } catch (error) {
        try {
            return await loadCanvasImage(canvas, src);
        } catch (retryError) {
            return null;
        }
    }
}

async function renderCard(canvas, qrSrc, info) {
    if (!canvas || typeof canvas.getContext !== 'function') throw new Error('当前环境不支持桌码画布');
    const path = await resolveImagePath(qrSrc);
    let image;
    try {
        image = await loadCanvasImage(canvas, path);
    } catch (error) {
        if (path && path !== qrSrc) image = await loadCanvasImage(canvas, qrSrc);
        else throw error;
    }
    const options = info || {};
    const logo = await loadOptionalImage(canvas, options.logoPath || LOGO_PATH);
    const ctx = canvas.getContext('2d');
    drawTableQrCard(ctx, image, { ...options, logo });
    return ctx;
}

module.exports = {
    CARD_WIDTH,
    CARD_HEIGHT,
    LOGO_PATH,
    drawTableQrCard,
    resolveImagePath,
    loadCanvasImage,
    renderCard,
};
