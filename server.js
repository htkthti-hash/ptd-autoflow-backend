/**
 * server.js — Entry point cho backend PTD AutoFlow trên Render
 * Chạy kèm file publishService.js trong cùng thư mục.
 */

const express = require('express');
const { publishApprovedVideo } = require('./publishService');

const app = express();
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 3000;
const PUBLISH_WEBHOOK_SECRET = process.env.PUBLISH_WEBHOOK_SECRET || '';

// Route kiểm tra server sống (Render health check)
app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'PTD AutoFlow Backend',
    endpoint: 'POST /api/publish-approved',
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

app.listen(PORT, () => {
  console.log(`PTD AutoFlow Backend đang chạy tại cổng ${PORT}`);
});