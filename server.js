/**
 * server.js — Entry point cho backend PTD AutoFlow trên Render
 * Chạy kèm publishService.js và aiReplyService.js trong cùng thư mục.
 */

const express = require('express');
const { publishApprovedVideo } = require('./publishService');
const { handleMetaWebhookPayload, generateAiReply } = require('./aiReplyService');

const app = express();
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 3000;
const PUBLISH_WEBHOOK_SECRET = process.env.PUBLISH_WEBHOOK_SECRET || '';
const FB_VERIFY_TOKEN = process.env.FB_VERIFY_TOKEN || '';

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
  // Phản hồi 200 ngay cho Meta để tránh Meta tưởng lỗi và gửi lại trùng lặp
  res.status(200).send('EVENT_RECEIVED');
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