
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// ─────────────────────────────
// Telegram Configuration (from Environment Secrets)
// ─────────────────────────────
const TELEGRAM_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
const ENV_PARTICIPANT_IDS = String(
  process.env.TELEGRAM_CHAT_IDS ||
  process.env.TELEGRAM_PARTICIPANT_IDS ||
  process.env.TELEGRAM_CHAT_ID ||
  ''
)
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);

const FALLBACK_CHAT_IDS = [...new Set(ENV_PARTICIPANT_IDS)];

// In-RAM store for participants who started the bot: Map<chatId, { id, name, username, startedAt, source }>
const telegramParticipants = new Map();
let telegramUpdateOffset = 0;
let telegramPollingActive = false;

const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs.json');
const MAX_LOGS = 500;
const VALID_STATUSES = ['Pending', 'Confirmed', 'Completed', 'Rescheduled', 'Cancelled'];

app.use(cors());
app.use(express.json({ limit: '25mb' }));

// Serve frontend files (index.html, manifest.json, sw.js, icons) from the project root
app.use(express.static(__dirname));

// ─────────────────────────────
// JSON File Storage Helpers
// ─────────────────────────────
function ensureStorage() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(ORDERS_FILE)) {
    fs.writeFileSync(ORDERS_FILE, '[]', 'utf8');
  }
  if (!fs.existsSync(LOGS_FILE)) {
    fs.writeFileSync(LOGS_FILE, '[]', 'utf8');
  }
}

function readJson(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return [];
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function addLog(level, action, message, meta = null) {
  const logs = readJson(LOGS_FILE);
  const entry = {
    id: `LOG-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    timestamp: new Date().toISOString(),
    level,
    action,
    message,
    meta
  };
  logs.unshift(entry);
  if (logs.length > MAX_LOGS) {
    logs.length = MAX_LOGS;
  }
  writeJson(LOGS_FILE, logs);
  console.log(`[${entry.timestamp}] [${level}] ${action}: ${message}`);
  return entry;
}

ensureStorage();

// ─────────────────────────────
// Telegram Bot Helpers
// ─────────────────────────────
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getEffectiveParticipants() {
  if (telegramParticipants.size > 0) {
    return {
      source: 'ram',
      participants: Array.from(telegramParticipants.values())
    };
  }

  if (FALLBACK_CHAT_IDS.length > 0) {
    return {
      source: 'env',
      participants: FALLBACK_CHAT_IDS.map((id) => ({
        id,
        name: 'Environment Secret',
        username: '',
        startedAt: null,
        source: 'env'
      }))
    };
  }

  return {
    source: 'none',
    participants: []
  };
}

async function telegramApi(method, payload = null) {
  if (!TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  }
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`;
  const options = payload
    ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }
    : { method: 'GET' };

  const res = await fetch(url, options);
  const data = await res.json();
  if (!data.ok) {
    throw new Error(data.description || `Telegram API error on ${method}`);
  }
  return data.result;
}

async function sendTelegramMessage(chatId, htmlText) {
  return telegramApi('sendMessage', {
    chat_id: chatId,
    text: htmlText,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  });
}

async function sendTelegramPhoto(chatId, photo, caption) {
  if (!TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  }
  const dataUrl = String(photo?.dataUrl || '');
  const match = dataUrl.match(/^data:([^;,]+)(;charset=[^;,]+)?(;base64)?,(.*)$/s);
  if (!match) {
    throw new Error('Invalid image data URL.');
  }
  const mimeType = match[1] || 'image/jpeg';
  const isBase64 = Boolean(match[3]);
  const rawPayload = match[4] || '';
  const buffer = isBase64
    ? Buffer.from(rawPayload, 'base64')
    : Buffer.from(decodeURIComponent(rawPayload), 'utf8');

  const filename = String(photo?.name || 'upload.jpg').replace(/[^a-zA-Z0-9._-]/g, '_');
  const form = new FormData();
  form.append('chat_id', chatId);
  if (caption) form.append('caption', caption);

  // Telegram sendPhoto rejects SVG; send SVG as document, PNG/JPG/WEBP as photo
  const isSvg = mimeType.includes('svg');
  const endpoint = isSvg ? 'sendDocument' : 'sendPhoto';
  const fieldName = isSvg ? 'document' : 'photo';
  form.append(fieldName, new Blob([buffer], { type: mimeType }), filename);

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${endpoint}`, {
    method: 'POST',
    body: form
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(data.description || `Telegram API error on ${endpoint}`);
  }
  return data.result;
}

function formatOrderTelegramMessage(order) {
  const addons = [];
  if (order.xerox?.spiral) addons.push('Spiral Binding');
  if (order.xerox?.lamination) addons.push('Lamination');
  if (order.xerox?.staple) addons.push('Corner Stapling');

  const productList = Array.isArray(order.products) && order.products.length > 0
    ? order.products.map((p) => `${p.name} x${p.qty || 1}`).join(', ')
    : 'None';

  const timeText = new Date(order.createdAt).toLocaleString('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata'
  });

  const lines = [
    `<b>🖨️ New Xerox Order — Apex Xerox &amp; Print</b>`,
    ``,
    `<b>Order ID:</b> #${escapeHtml(order.orderId)}`,
    `<b>Status:</b> ${escapeHtml(order.status)}`,
    ``,
    `<b>Customer:</b> ${escapeHtml(order.customer?.name)}`,
    `<b>Phone:</b> ${escapeHtml(order.customer?.phone)}`,
    `<b>Fulfillment:</b> ${order.customer?.fulfillment === 'delivery' ? 'Home Delivery' : 'Store Pickup'}`,
    `<b>Time Slot:</b> ${escapeHtml(order.customer?.slot || 'Standard')}`
  ];

  if (order.customer?.email) lines.push(`<b>Email:</b> ${escapeHtml(order.customer.email)}`);
  if (order.customer?.address) lines.push(`<b>Address:</b> ${escapeHtml(order.customer.address)}`);

  lines.push(
    ``,
    `<b>Products:</b> ${escapeHtml(productList)}`,
    `<b>Xerox Job:</b> ${Number(order.xerox?.pages || 0)} pg × ${Number(order.xerox?.copies || 1)} copy (${escapeHtml(String(order.xerox?.color || 'bw').toUpperCase())}, ${escapeHtml(order.xerox?.sides || 'single')}, ${escapeHtml(order.xerox?.paperSize || 'A4')})`,
    `<b>Uploaded Photos:</b> ${Number(order.photosCount || 0)}`
  );

  if (addons.length > 0) lines.push(`<b>Finishing:</b> ${escapeHtml(addons.join(', '))}`);
  if (order.xerox?.notes) lines.push(`<b>Notes:</b> ${escapeHtml(order.xerox.notes)}`);

  lines.push(
    ``,
    `<b>Payment Mode:</b> ${escapeHtml(order.payment?.method || 'UPI')}`,
    `<b>Total Amount:</b> ₹${Number(order.fees?.total || 0).toLocaleString('en-IN')}`,
    `<b>Ordered At:</b> ${escapeHtml(timeText)}`
  );

  return lines.join('\n');
}

async function notifyAllParticipantsOfOrder(order, photos = []) {
  if (!TELEGRAM_BOT_TOKEN) {
    addLog('WARN', 'TELEGRAM_SKIPPED', `Skipped Telegram alert for #${order.orderId}: TELEGRAM_BOT_TOKEN is not set.`);
    return;
  }

  const { source, participants } = getEffectiveParticipants();
  if (participants.length === 0) {
    addLog('WARN', 'TELEGRAM_NO_RECIPIENTS', `Skipped Telegram alert for #${order.orderId}: no participants in RAM and no TELEGRAM_CHAT_IDS secret set.`);
    return;
  }

  const message = formatOrderTelegramMessage(order);
  const results = await Promise.allSettled(
    participants.map(async (p) => {
      await sendTelegramMessage(p.id, message);
      if (Array.isArray(photos) && photos.length > 0) {
        for (let i = 0; i < photos.length; i++) {
          const ph = photos[i];
          const caption = `Order #${order.orderId} — Image ${i + 1}/${photos.length} (${ph.name || 'photo'})`;
          await sendTelegramPhoto(p.id, ph, caption);
        }
      }
    })
  );

  let sentCount = 0;
  let failedCount = 0;
  results.forEach((result, idx) => {
    if (result.status === 'fulfilled') {
      sentCount += 1;
    } else {
      failedCount += 1;
      addLog(
        'ERROR',
        'TELEGRAM_SEND_FAILED',
        `Failed to send #${order.orderId} to chat ID ${participants[idx].id}: ${result.reason?.message || result.reason}`
      );
    }
  });

  addLog(
    failedCount === 0 ? 'INFO' : 'WARN',
    'TELEGRAM_ORDER_SENT',
    `Order #${order.orderId} alert sent to ${sentCount}/${participants.length} recipient(s) (source: ${source}).`
  );
}

function registerParticipantFromMessage(msg) {
  if (!msg || !msg.chat || msg.chat.id === undefined || msg.chat.id === null) return;
  const id = String(msg.chat.id);
  const fullName =
    [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(' ').trim() ||
    msg.chat.title ||
    'Telegram User';
  const username = msg.chat.username ? `@${msg.chat.username}` : '';
  const isNew = !telegramParticipants.has(id);

  telegramParticipants.set(id, {
    id,
    name: fullName,
    username,
    startedAt: telegramParticipants.get(id)?.startedAt || new Date().toISOString(),
    source: 'bot'
  });

  if (isNew) {
    addLog(
      'INFO',
      'TELEGRAM_PARTICIPANT_JOINED',
      `Participant ${fullName}${username ? ` (${username})` : ''} [${id}] started the bot and was saved in RAM.`
    );
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollTelegramUpdates() {
  if (!TELEGRAM_BOT_TOKEN) {
    addLog('WARN', 'TELEGRAM_DISABLED', 'TELEGRAM_BOT_TOKEN not found in environment secrets. Bot polling disabled.');
    return;
  }

  telegramPollingActive = true;
  addLog(
    'INFO',
    'TELEGRAM_POLLING_STARTED',
    `Telegram bot polling started. Fallback env IDs configured: ${FALLBACK_CHAT_IDS.length}.`
  );

  while (telegramPollingActive) {
    try {
      const updates = await telegramApi('getUpdates', {
        offset: telegramUpdateOffset,
        timeout: 25,
        allowed_updates: ['message']
      });

      if (Array.isArray(updates)) {
        for (const update of updates) {
          telegramUpdateOffset = Math.max(telegramUpdateOffset, update.update_id + 1);
          const msg = update.message;
          if (!msg || !msg.text) continue;

          const text = msg.text.trim();
          if (/^\/start(@\w+)?(\s|$)/i.test(text)) {
            registerParticipantFromMessage(msg);
            const chatId = String(msg.chat.id);
            try {
              await sendTelegramMessage(
                chatId,
                `<b>✅ Connected to Apex Xerox &amp; Print Alerts</b>\n\nYour chat ID <code>${escapeHtml(chatId)}</code> has been saved. You will now receive a message for every new Xerox order.`
              );
            } catch (err) {
              addLog('WARN', 'TELEGRAM_WELCOME_FAILED', `Could not reply to /start for ${chatId}: ${err.message}`);
            }
          }
        }
      }
    } catch (err) {
      addLog('ERROR', 'TELEGRAM_POLL_ERROR', `Telegram polling error: ${err.message}`);
      await delay(5000);
    }
  }
}

// ─────────────────────────────
// API Endpoints
// ─────────────────────────────
app.get('/api/health', (req, res) => {
  const { source, participants } = getEffectiveParticipants();
  res.json({
    ok: true,
    service: 'Apex Xerox & Print Solutions Backend',
    timestamp: new Date().toISOString(),
    telegram: {
      configured: Boolean(TELEGRAM_BOT_TOKEN),
      polling: telegramPollingActive,
      source,
      recipientCount: participants.length
    }
  });
});

app.get('/api/telegram/participants', (req, res) => {
  const { source, participants } = getEffectiveParticipants();
  res.json({
    configured: Boolean(TELEGRAM_BOT_TOKEN),
    polling: telegramPollingActive,
    source,
    ramCount: telegramParticipants.size,
    envFallbackCount: FALLBACK_CHAT_IDS.length,
    participants
  });
});

app.post('/api/telegram/test', async (req, res) => {
  if (!TELEGRAM_BOT_TOKEN) {
    return res.status(400).json({ error: 'TELEGRAM_BOT_TOKEN is not set in environment secrets.' });
  }
  const { source, participants } = getEffectiveParticipants();
  if (participants.length === 0) {
    return res.status(400).json({
      error: 'No participants found in RAM or environment secrets (TELEGRAM_CHAT_IDS).'
    });
  }

  const testMsg = `<b>🔔 Apex Xerox Test Alert</b>\nTelegram order notifications are connected!\n<b>Source:</b> ${escapeHtml(source)}`;
  const results = await Promise.allSettled(
    participants.map((p) => sendTelegramMessage(p.id, testMsg))
  );

  const sent = results.filter((r) => r.status === 'fulfilled').length;
  const failed = results.length - sent;

  addLog(
    failed === 0 ? 'INFO' : 'WARN',
    'TELEGRAM_TEST_SENT',
    `Test alert sent to ${sent}/${participants.length} recipient(s) (source: ${source}).`
  );

  res.json({ ok: failed === 0, sent, failed, source });
});

app.get('/api/orders', (req, res) => {
  const orders = readJson(ORDERS_FILE);
  res.json({ orders });
});

app.post('/api/orders', (req, res) => {
  const { orderId, customer, products, xerox, payment, fees, photosCount, photos } = req.body || {};
  const safePhotos = Array.isArray(photos) ? photos.filter((p) => p && typeof p.dataUrl === 'string' && p.dataUrl.startsWith('data:image/')) : [];

  const customerName = customer && typeof customer.name === 'string' ? customer.name.trim() : '';
  const customerPhone = customer && typeof customer.phone === 'string' ? customer.phone.trim() : '';
  const customerEmail = customer && typeof customer.email === 'string' ? customer.email.trim() : '';
  const customerSlot = customer && typeof customer.slot === 'string' ? customer.slot.trim() : 'Morning (9 AM – 12 PM)';
  const customerFulfillment = customer?.fulfillment === 'delivery' ? 'delivery' : 'pickup';
  const customerAddress = customer && typeof customer.address === 'string' ? customer.address.trim() : '';

  if (!customerName || !customerPhone) {
    addLog('WARN', 'ORDER_REJECTED', 'Missing customer name or mobile number.');
    return res.status(400).json({ error: 'Customer name and mobile number are required.' });
  }

  const safeProducts = Array.isArray(products) ? products : [];
  const safeXerox = {
    pages: Number(xerox?.pages) || 0,
    copies: Math.max(1, Number(xerox?.copies) || 1),
    color: xerox?.color === 'color' ? 'color' : 'bw',
    sides: xerox?.sides === 'double' ? 'double' : 'single',
    paperSize: String(xerox?.paperSize || 'A4').trim(),
    spiral: Boolean(xerox?.spiral),
    lamination: Boolean(xerox?.lamination),
    staple: Boolean(xerox?.staple),
    notes: String(xerox?.notes || '').trim()
  };

  if (safeProducts.length === 0 && safeXerox.pages <= 0) {
    addLog('WARN', 'ORDER_REJECTED', `Empty order submitted by customer "${customerName}".`);
    return res.status(400).json({ error: 'At least one product or Xerox print page is required.' });
  }

  const safeFees = {
    productsSub: Number(fees?.productsSub) || 0,
    xeroxTotal: Number(fees?.xeroxTotal) || 0,
    delivery: Number(fees?.delivery) || (customerFulfillment === 'delivery' ? 40 : 0)
  };
  const computedTotal = safeFees.productsSub + safeFees.xeroxTotal + safeFees.delivery;
  safeFees.total = Number.isFinite(Number(fees?.total)) && Number(fees?.total) > 0
    ? Number(fees.total)
    : computedTotal;

  const year = new Date().getFullYear();
  const generatedId = `AX-${year}-${Math.floor(1000 + Math.random() * 9000)}`;

  const newOrder = {
    orderId: typeof orderId === 'string' && orderId.trim() ? orderId.trim().replace(/^#/, '') : generatedId,
    createdAt: new Date().toISOString(),
    status: 'Confirmed',
    customer: {
      name: customerName,
      phone: customerPhone,
      email: customerEmail,
      slot: customerSlot,
      fulfillment: customerFulfillment,
      address: customerAddress
    },
    products: safeProducts,
    xerox: safeXerox,
    photosCount: Number(photosCount) || safePhotos.length,
    payment: {
      method: String(payment?.method || 'UPI').trim(),
      upiRef: String(payment?.upiRef || '').trim(),
      bank: String(payment?.bank || '').trim()
    },
    fees: safeFees
  };

  const orders = readJson(ORDERS_FILE);
  orders.unshift(newOrder);
  writeJson(ORDERS_FILE, orders);

  addLog(
    'INFO',
    'ORDER_PLACED',
    `Order #${newOrder.orderId} placed by ${customerName} (${customerPhone}) for ₹${safeFees.total.toLocaleString('en-IN')}.`,
    { orderId: newOrder.orderId, pages: safeXerox.pages, copies: safeXerox.copies, payment: newOrder.payment.method }
  );

  // Send Telegram alert asynchronously without blocking the frontend response
  notifyAllParticipantsOfOrder(newOrder, safePhotos).catch((err) => {
    addLog('ERROR', 'TELEGRAM_UNEXPECTED_ERROR', `Failed to dispatch alert #${newOrder.orderId}: ${err.message}`);
  });

  return res.status(201).json({ ok: true, order: newOrder });
});

app.patch('/api/orders/:orderId/status', (req, res) => {
  const targetId = String(req.params.orderId || '').trim();
  const nextStatus = req.body && typeof req.body.status === 'string' ? req.body.status.trim() : '';

  if (!VALID_STATUSES.includes(nextStatus)) {
    return res.status(400).json({ error: `Status must be one of: ${VALID_STATUSES.join(', ')}` });
  }

  const orders = readJson(ORDERS_FILE);
  const order = orders.find((o) => o.orderId === targetId);
  if (!order) {
    return res.status(404).json({ error: 'Order not found.' });
  }

  const prevStatus = order.status;
  order.status = nextStatus;
  order.updatedAt = new Date().toISOString();
  writeJson(ORDERS_FILE, orders);

  addLog('INFO', 'STATUS_UPDATED', `Order #${order.orderId} changed from ${prevStatus} to ${nextStatus}.`);
  return res.json({ ok: true, order });
});

app.delete('/api/orders/:orderId', (req, res) => {
  const targetId = String(req.params.orderId || '').trim();
  const orders = readJson(ORDERS_FILE);
  const idx = orders.findIndex((o) => o.orderId === targetId);

  if (idx === -1) {
    return res.status(404).json({ error: 'Order not found.' });
  }

  const [removed] = orders.splice(idx, 1);
  writeJson(ORDERS_FILE, orders);

  addLog('WARN', 'ORDER_DELETED', `Order #${removed.orderId} (${removed.customer?.name || 'Customer'}) was deleted.`);
  return res.json({ ok: true });
});

app.get('/api/logs', (req, res) => {
  const logs = readJson(LOGS_FILE);
  res.json({ logs });
});

app.delete('/api/logs', (req, res) => {
  writeJson(LOGS_FILE, []);
  addLog('INFO', 'LOGS_CLEARED', 'Activity logs were cleared from the admin dashboard.');
  res.json({ ok: true });
});

// ─────────────────────────────
// White & Blue Admin Dashboard (/admin)
// ─────────────────────────────
const ADMIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Apex Xerox &amp; Print — Orders &amp; Logs Dashboard</title>
  <style>
    :root {
      --bg: #f0f7ff;
      --surface: #ffffff;
      --primary: #1d4ed8;
      --accent: #0284c7;
      --navy: #0f172a;
      --muted: #64748b;
      --border: #dbeafe;
      --green: #059669;
      --amber: #d97706;
      --red: #dc2626;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    body { background: var(--bg); color: var(--navy); min-height: 100vh; }
    header {
      background: linear-gradient(135deg, #1e3a8a 0%, #1d4ed8 55%, #0284c7 100%);
      color: #fff;
      padding: 16px 20px;
      box-shadow: 0 4px 18px rgba(29, 78, 216, 0.22);
    }
    .header-inner {
      max-width: 1260px;
      margin: 0 auto;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 10px; }
    .mark {
      width: 40px; height: 40px; border-radius: 12px;
      background: rgba(255, 255, 255, 0.2);
      border: 1px solid rgba(255, 255, 255, 0.35);
      font-weight: 900; font-size: 1.2rem; display: grid; place-items: center;
    }
    h1 { font-size: 1.18rem; font-weight: 800; }
    .sub { font-size: 0.78rem; color: #dbeafe; }
    .actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .btn {
      background: rgba(255, 255, 255, 0.16);
      border: 1px solid rgba(255, 255, 255, 0.35);
      color: #fff;
      padding: 7px 13px;
      border-radius: 10px;
      font-size: 0.8rem;
      font-weight: 700;
      cursor: pointer;
      text-decoration: none;
    }
    .btn:hover { background: rgba(255, 255, 255, 0.26); }
    .btn-primary { background: #1d4ed8; border-color: #1d4ed8; color: #fff; }
    .btn-primary:hover { background: #1e40af; }
    .btn-outline { background: #fff; border: 1px solid #bfdbfe; color: #1d4ed8; }
    .btn-outline:hover { background: #eff6ff; }
    .btn-danger { background: #fef2f2; border: 1px solid #fecaca; color: #dc2626; }
    main { max-width: 1260px; margin: 0 auto; padding: 20px 20px 44px; }
    .kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 12px;
      margin-bottom: 18px;
    }
    .kpi {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 15px 16px;
      box-shadow: 0 2px 10px rgba(29, 78, 216, 0.05);
    }
    .kpi-label { font-size: 0.75rem; color: var(--muted); font-weight: 700; text-transform: uppercase; letter-spacing: 0.3px; }
    .kpi-val { font-size: 1.55rem; font-weight: 900; margin-top: 4px; color: #1e3a8a; }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 16px;
      margin-bottom: 18px;
      box-shadow: 0 2px 12px rgba(29, 78, 216, 0.05);
    }
    .panel-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      margin-bottom: 12px;
      flex-wrap: wrap;
    }
    .panel-head h2 { font-size: 1.02rem; font-weight: 800; color: #1e3a8a; }
    .filters { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    input, select {
      background: #f8fbff;
      border: 1px solid #bfdbfe;
      color: var(--navy);
      padding: 7px 11px;
      border-radius: 9px;
      font-size: 0.82rem;
      outline: none;
    }
    input:focus, select:focus { border-color: var(--primary); }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; min-width: 840px; }
    th, td {
      text-align: left;
      padding: 11px 10px;
      border-bottom: 1px solid #eff6ff;
      font-size: 0.83rem;
      vertical-align: top;
    }
    th { background: #eff6ff; color: #1e40af; font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.4px; font-weight: 800; }
    .muted { color: var(--muted); font-size: 0.76rem; margin-top: 2px; }
    .badge {
      display: inline-block;
      font-size: 0.7rem;
      font-weight: 800;
      padding: 2px 8px;
      border-radius: 999px;
    }
    .INFO, .RAM { background: #dcfce7; color: #166534; }
    .WARN { background: #fef3c7; color: #92400e; }
    .ERROR { background: #fee2e2; color: #991b1b; }
    .ENV { background: #dbeafe; color: #1e40af; }
    .log-list { display: flex; flex-direction: column; gap: 8px; max-height: 360px; overflow-y: auto; }
    .log-row {
      background: #f8fbff;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 9px 12px;
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      font-size: 0.82rem;
    }
    .empty { color: var(--muted); font-size: 0.86rem; padding: 12px 0; }
    .del-btn {
      background: #fff;
      border: 1px solid #fecaca;
      color: #dc2626;
      padding: 4px 9px;
      border-radius: 7px;
      font-size: 0.74rem;
      font-weight: 700;
      cursor: pointer;
    }
    .del-btn:hover { background: #fef2f2; }
    .tg-status { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; font-size: 0.82rem; }
    .tg-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 10px; }
    .tg-card {
      background: #f8fbff;
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
    }
    .tg-note { font-size: 0.78rem; color: var(--muted); margin-top: 8px; }
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <div class="brand">
        <div class="mark">🖨</div>
        <div>
          <h1>Apex Xerox &amp; Print — Orders &amp; Logs Dashboard</h1>
          <div class="sub">Live Xerox orders, Telegram alerts &amp; server activity log</div>
        </div>
      </div>
      <div class="actions">
        <a class="btn" href="/">Open App</a>
        <label style="font-size:0.78rem; display:flex; align-items:center; gap:5px; cursor:pointer;">
          <input id="auto-refresh" type="checkbox" checked /> Auto-refresh (5s)
        </label>
        <button class="btn" type="button" onclick="loadAll()">Refresh</button>
      </div>
    </div>
  </header>

  <main>
    <section class="kpis">
      <div class="kpi"><div class="kpi-label">Total Orders</div><div class="kpi-val" id="kpi-total">0</div></div>
      <div class="kpi"><div class="kpi-label">Confirmed</div><div class="kpi-val" id="kpi-confirmed">0</div></div>
      <div class="kpi"><div class="kpi-label">Completed</div><div class="kpi-val" id="kpi-completed">0</div></div>
      <div class="kpi"><div class="kpi-label">Total Revenue</div><div class="kpi-val" id="kpi-fees">₹0</div></div>
      <div class="kpi"><div class="kpi-label">Telegram Recipients</div><div class="kpi-val" id="kpi-tg">0</div></div>
      <div class="kpi"><div class="kpi-label">Log Events</div><div class="kpi-val" id="kpi-logs">0</div></div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Telegram Bot Participants</h2>
        <div class="filters">
          <button class="btn-outline btn" type="button" onclick="copyAllIds()">Copy All IDs</button>
          <button class="btn-primary btn" type="button" onclick="sendTestAlert()">Send Test Alert</button>
        </div>
      </div>
      <div class="tg-status" id="tg-status"></div>
      <div id="tg-container"></div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Xerox Orders &amp; Customer Details</h2>
        <div class="filters">
          <input id="search-box" type="search" placeholder="Search order ID, customer, phone, product..." oninput="renderOrders()" />
          <select id="status-filter" onchange="renderOrders()">
            <option value="All">All Statuses</option>
            <option value="Pending">Pending</option>
            <option value="Confirmed">Confirmed</option>
            <option value="Completed">Completed</option>
            <option value="Rescheduled">Rescheduled</option>
            <option value="Cancelled">Cancelled</option>
          </select>
        </div>
      </div>
      <div class="table-wrap" id="orders-container"></div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Activity Log</h2>
        <button class="btn btn-danger" type="button" onclick="clearLogs()">Clear Logs</button>
      </div>
      <div class="log-list" id="logs-container"></div>
    </section>
  </main>

  <script>
    const STATUSES = ['Pending', 'Confirmed', 'Completed', 'Rescheduled', 'Cancelled'];
    let allOrders = [];
    let allLogs = [];
    let tgState = { configured: false, source: 'none', participants: [], ramCount: 0, envFallbackCount: 0 };

    function esc(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function fmtTime(iso) {
      if (!iso) return '';
      return new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
    }

    function copyText(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(() => {});
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
    }

    function copyAllIds() {
      const ids = (tgState.participants || []).map((p) => p.id).join(',');
      if (!ids) return alert('No Telegram chat IDs to copy yet.');
      copyText(ids);
      alert('Copied participant IDs: ' + ids);
    }

    async function sendTestAlert() {
      const res = await fetch('/api/telegram/test', { method: 'POST' });
      const data = await res.json();
      alert(!res.ok ? (data.error || 'Failed to send test alert.') : ('Test alert sent to ' + data.sent + ' recipient(s).'));
      loadAll();
    }

    async function loadAll() {
      try {
        const [oRes, lRes, tRes] = await Promise.all([
          fetch('/api/orders'),
          fetch('/api/logs'),
          fetch('/api/telegram/participants')
        ]);
        const oData = await oRes.json();
        const lData = await lRes.json();
        const tData = await tRes.json();
        allOrders = Array.isArray(oData.orders) ? oData.orders : [];
        allLogs = Array.isArray(lData.logs) ? lData.logs : [];
        tgState = tData || tgState;
        renderKpis();
        renderTelegram();
        renderOrders();
        renderLogs();
      } catch (err) {
        console.error('Failed to load dashboard data:', err);
      }
    }

    function renderKpis() {
      const confirmed = allOrders.filter((o) => o.status === 'Confirmed').length;
      const completed = allOrders.filter((o) => o.status === 'Completed').length;
      const totalFees = allOrders
        .filter((o) => o.status !== 'Cancelled')
        .reduce((sum, o) => sum + (Number(o.fees?.total) || 0), 0);
      document.getElementById('kpi-total').textContent = allOrders.length;
      document.getElementById('kpi-confirmed').textContent = confirmed;
      document.getElementById('kpi-completed').textContent = completed;
      document.getElementById('kpi-fees').textContent = '₹' + totalFees.toLocaleString('en-IN');
      document.getElementById('kpi-tg').textContent = (tgState.participants || []).length;
      document.getElementById('kpi-logs').textContent = allLogs.length;
    }

    function renderTelegram() {
      const statusEl = document.getElementById('tg-status');
      const container = document.getElementById('tg-container');
      statusEl.innerHTML =
        (tgState.configured ? '<span class="badge INFO">BOT TOKEN SET</span>' : '<span class="badge ERROR">BOT TOKEN MISSING</span>') +
        (tgState.source === 'ram' ? '<span class="badge RAM">SOURCE: RAM</span>' : tgState.source === 'env' ? '<span class="badge ENV">SOURCE: ENV FALLBACK</span>' : '<span class="badge WARN">NO RECIPIENTS</span>') +
        '<span class="muted">RAM participants: ' + Number(tgState.ramCount || 0) + ' • Env fallback IDs: ' + Number(tgState.envFallbackCount || 0) + '</span>';

      const list = tgState.participants || [];
      if (list.length === 0) {
        container.innerHTML = '<div class="empty">No Telegram recipients yet. Open your bot and tap <strong>/start</strong>, or set <code>TELEGRAM_CHAT_IDS</code> in your environment secrets.</div>';
        return;
      }
      container.innerHTML = '<div class="tg-list">' + list.map((p) =>
        '<div class="tg-card">' +
          '<div><strong>' + esc(p.name) + '</strong> <span class="badge ' + (p.source === 'env' ? 'ENV' : 'RAM') + '">' + (p.source === 'env' ? 'ENV' : 'RAM') + '</span>' +
          '<div class="muted">ID: ' + esc(p.id) + (p.username ? ' • ' + esc(p.username) : '') + '</div></div>' +
          '<button class="btn btn-outline" type="button" onclick="copyText(\\'' + esc(p.id) + '\\')">Copy</button>' +
        '</div>'
      ).join('') + '</div><div class="tg-note">Tip: Save these IDs in <code>TELEGRAM_CHAT_IDS</code> (comma-separated) so alerts persist across restarts.</div>';
    }

    function renderOrders() {
      const q = document.getElementById('search-box').value.trim().toLowerCase();
      const status = document.getElementById('status-filter').value;
      const filtered = allOrders.filter((o) => {
        const statusOk = status === 'All' || o.status === status;
        const prodText = Array.isArray(o.products) ? o.products.map((p) => p.name).join(' ') : '';
        const text = [o.orderId, o.customer?.name, o.customer?.phone, o.payment?.method, prodText].join(' ').toLowerCase();
        return statusOk && text.includes(q);
      });

      const container = document.getElementById('orders-container');
      if (filtered.length === 0) {
        container.innerHTML = '<div class="empty">No Xerox orders placed yet.</div>';
        return;
      }

      const rows = filtered.map((o) => {
        const options = STATUSES.map((s) => '<option value="' + s + '"' + (o.status === s ? ' selected' : '') + '>' + s + '</option>').join('');
        const prodSummary = Array.isArray(o.products) && o.products.length > 0
          ? o.products.map((p) => esc(p.name) + ' ×' + Number(p.qty || 1)).join(', ')
          : 'No store products';
        return '<tr>' +
          '<td><strong>#' + esc(o.orderId) + '</strong><div class="muted">' + esc(fmtTime(o.createdAt)) + '</div></td>' +
          '<td><strong>' + esc(o.customer?.name) + '</strong><div class="muted">' + esc(o.customer?.phone) + '</div>' + (o.customer?.address ? '<div class="muted">' + esc(o.customer.address) + '</div>' : '') + '</td>' +
          '<td><strong>' + prodSummary + '</strong><div class="muted">Photos: ' + Number(o.photosCount || 0) + '</div></td>' +
          '<td><strong>' + Number(o.xerox?.pages || 0) + ' pg × ' + Number(o.xerox?.copies || 1) + '</strong><div class="muted">' + esc(String(o.xerox?.color || 'bw').toUpperCase()) + ' • ' + esc(o.xerox?.sides || 'single') + ' • ' + esc(o.xerox?.paperSize || 'A4') + '</div>' + (o.xerox?.notes ? '<div class="muted">Note: ' + esc(o.xerox.notes) + '</div>' : '') + '</td>' +
          '<td><strong>' + esc(o.customer?.fulfillment === 'delivery' ? 'Delivery' : 'Pickup') + '</strong><div class="muted">' + esc(o.customer?.slot || '') + '</div></td>' +
          '<td><strong>₹' + Number(o.fees?.total || 0).toLocaleString('en-IN') + '</strong><div class="muted">' + esc(o.payment?.method || 'UPI') + '</div></td>' +
          '<td><select onchange="updateStatus(\\'' + esc(o.orderId) + '\\', this.value)">' + options + '</select></td>' +
          '<td><button class="del-btn" type="button" onclick="deleteOrder(\\'' + esc(o.orderId) + '\\')">Delete</button></td>' +
        '</tr>';
      }).join('');

      container.innerHTML = '<table><thead><tr><th>Order</th><th>Customer</th><th>Products</th><th>Xerox Job</th><th>Fulfillment</th><th>Total</th><th>Status</th><th>Action</th></tr></thead><tbody>' + rows + '</tbody></table>';
    }

    function renderLogs() {
      const container = document.getElementById('logs-container');
      if (allLogs.length === 0) {
        container.innerHTML = '<div class="empty">No log events yet.</div>';
        return;
      }
      container.innerHTML = allLogs.map((l) =>
        '<div class="log-row"><div><span class="badge ' + esc(l.level) + '">' + esc(l.level) + '</span> <strong>' + esc(l.action) + '</strong> — ' + esc(l.message) + '</div><div class="muted" style="white-space:nowrap;">' + esc(fmtTime(l.timestamp)) + '</div></div>'
      ).join('');
    }

    async function updateStatus(orderId, status) {
      await fetch('/api/orders/' + encodeURIComponent(orderId) + '/status', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status })
      });
      loadAll();
    }

    async function deleteOrder(orderId) {
      if (!confirm('Delete order #' + orderId + '?')) return;
      await fetch('/api/orders/' + encodeURIComponent(orderId), { method: 'DELETE' });
      loadAll();
    }

    async function clearLogs() {
      if (!confirm('Clear all activity logs?')) return;
      await fetch('/api/logs', { method: 'DELETE' });
      loadAll();
    }

    loadAll();
    setInterval(() => {
      if (document.getElementById('auto-refresh').checked) loadAll();
    }, 5000);
  </script>
</body>
</html>`;

app.get('/admin', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(ADMIN_HTML);
});

app.listen(PORT, '0.0.0.0', () => {
  addLog('INFO', 'SERVER_STARTED', `Apex Xerox & Print backend running on http://localhost:${PORT} (Admin: /admin)`);
  pollTelegramUpdates();
});

