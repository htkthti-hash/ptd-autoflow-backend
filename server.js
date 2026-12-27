/**
 * server.js — Entry point cho backend PTD AutoFlow trên Render
 * Chạy kèm publishService.js và aiReplyService.js trong cùng thư mục.
 *
 * Tính năng mới: tự động chuyển tiếp (forward) nguyên vẹn webhook Meta
 * sang OmniChat cũ (omnichat-backend-himf.onrender.com/webhook/facebook)
 * để cả 2 hệ thống chạy song song, không mất thông báo cũ.
 */

const express = require('express');
const axios = require('axios');
const { publishApprovedVideo } = require('./publishService');
const { handleMetaWebhookPayload, generateAiReply } = require('./aiReplyService');

const app = express();
// Lưu lại rawBody để khi chuyển tiếp sang OmniChat giữ nguyên 100% chữ ký Meta (x-hub-signature-256)
app.use(express.json({
  limit: '5mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  },
}));

const PORT = process.env.PORT || 3000;
const PUBLISH_WEBHOOK_SECRET = process.env.PUBLISH_WEBHOOK_SECRET || '';
const FB_VERIFY_TOKEN = process.env.FB_VERIFY_TOKEN || '';
const OMNICHAT_FORWARD_URL = String(
  process.env.OMNICHAT_FORWARD_URL ||
    'https://omnichat-backend-himf.onrender.com/webhook/facebook'
).trim();

// Chuyển tiếp nguyên bản webhook Meta sang OmniChat cũ (chạy song song, không chặn luồng AI)
async function forwardToOmniChat(req) {
  if (!OMNICHAT_FORWARD_URL || OMNICHAT_FORWARD_URL.toLowerCase() === 'off') return;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (req.headers['x-hub-signature-256']) {
      headers['x-hub-signature-256'] = req.headers['x-hub-signature-256'];
    }
    if (req.headers['x-hub-signature']) {
      headers['x-hub-signature'] = req.headers['x-hub-signature'];
    }
    const payload = req.rawBody && req.rawBody.length ? req.rawBody : JSON.stringify(req.body || {});
    const res = await axios.post(OMNICHAT_FORWARD_URL, payload, {
      headers,
      timeout: 15000,
      validateStatus: () => true,
    });
    if (res.status < 200 || res.status >= 300) {
      console.warn('OmniChat forward HTTP:', res.status);
    }
  } catch (err) {
    console.error('Lỗi chuyển tiếp sang OmniChat:', err.message);
  }
}

// Route kiểm tra server sống (Render health check)
app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'PTD AutoFlow Backend',
    endpoints: [
      'POST /api/publish-approved',
      'GET/POST /webhook/meta',
      'POST /api/test-ai-reply',
    ],
    omniChatForward: OMNICHAT_FORWARD_URL && OMNICHAT_FORWARD_URL.toLowerCase() !== 'off',
  });
});

// Route nhận webhook từ Google Sheets (Code.gs) khi đổi trạng thái sang "Đã duyệt"
app.post('/api/publish-approved', async (req, res) => {
  const incomingSecret = req.headers['x-webhook-secret'] || '';
  if (!PUBLISH_WEBHOOK_SECRET || incomingSecret !== PUBLISH_WEBHOOK_SECRET) {
    return res.status(401).json({
      ok: false,
      error: 'Sai hoặc thiếu header x-webhook-secret',
    });
  }

  try {
    const result = await publishApprovedVideo(req.body);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err.message || String(err),
    });
  }
});

// Route xác minh Webhook từ Meta Developers (chỉ gọi 1 lần khi cấu hình)
app.get('/webhook/meta', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && FB_VERIFY_TOKEN && token === FB_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// Route nhận tin nhắn Messenger & bình luận Fanpage từ Meta Webhook
app.post('/webhook/meta', (req, res) => {
  console.log('[WEBHOOK] Nhận POST /webhook/meta:', JSON.stringify(req.body || {}).slice(0, 400));
  // Phản hồi 200 ngay cho Meta để tránh Meta tưởng lỗi và gửi lại trùng lặp
  res.status(200).send('EVENT_RECEIVED');

  // 1) Chuyển tiếp song song sang OmniChat cũ
  forwardToOmniChat(req);

  // 2) Chạy AI tự trả lời + báo Telegram khách hỏi trả góp/giá/SĐT/TikTok
  handleMetaWebhookPayload(req.body).catch((err) => {
    console.error('Lỗi xử lý /webhook/meta:', err.message);
  });
});

// Route test nhanh AI trả lời (không gửi lên Facebook thật)
app.post('/api/test-ai-reply', async (req, res) => {
  const incomingSecret = req.headers['x-webhook-secret'] || '';
  if (!PUBLISH_WEBHOOK_SECRET || incomingSecret !== PUBLISH_WEBHOOK_SECRET) {
    return res.status(401).json({
      ok: false,
      error: 'Sai hoặc thiếu header x-webhook-secret',
    });
  }
  try {
    const text = String(req.body?.message || '').trim();
    const sourceType = req.body?.sourceType === 'comment' ? 'comment' : 'messenger';
    if (!text) return res.status(400).json({ ok: false, error: 'Thiếu trường message' });
    const ai = await generateAiReply(text, sourceType);
    return res.json({ ok: true, ...ai });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

app.listen(PORT, () => {
  console.log(`PTD AutoFlow Backend đang chạy tại cổng ${PORT}`);
});