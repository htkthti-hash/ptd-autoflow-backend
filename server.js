/**
 * server.js — Entry point cho backend PTD AutoFlow trên Render
 * Chạy kèm publishService.js và aiReplyService.js trong cùng thư mục.
 *
 * Tính năng:
 *  - POST /api/publish-approved  : đăng Facebook Reels + đẩy nháp TikTok Inbox
 *  - GET/POST /webhook/meta      : AI trả lời tự động + báo Telegram + forward song song sang OmniChat cũ
 *  - POST /api/test-ai-reply     : test nhanh câu trả lời AI (không gửi thật lên FB)
 *  - GET /auth/tiktok            : mở trang cấp quyền TikTok OAuth v2
 *  - GET /auth/tiktok/callback   : đổi code lấy TIKTOK_ACCESS_TOKEN & TIKTOK_REFRESH_TOKEN
 *  - GET /terms, GET /privacy    : trang Điều khoản & Chính sách bảo mật cơ bản cho TikTok app
 */

const crypto = require('crypto');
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

// Cấu hình TikTok OAuth v2 (đọc từ Render Environment Variables — tuyệt đối không hardcode secret)
const TIKTOK_CLIENT_KEY = String(process.env.TIKTOK_CLIENT_KEY || '').trim();
const TIKTOK_CLIENT_SECRET = String(process.env.TIKTOK_CLIENT_SECRET || '').trim();
const TIKTOK_REDIRECT_URI = String(
  process.env.TIKTOK_REDIRECT_URI ||
    'https://ptd-autoflow-backend.onrender.com/auth/tiktok/callback'
).trim();
const TIKTOK_SCOPES = String(process.env.TIKTOK_SCOPES || 'user.info.basic,video.upload,video.publish').trim();

// Lưu tạm state chống CSRF trong 15 phút
const pendingTikTokStates = new Map();

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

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
      'GET /auth/tiktok',
      'GET /auth/tiktok/callback',
      'GET /terms',
      'GET /privacy',
    ],
    tiktokOAuthReady: Boolean(TIKTOK_CLIENT_KEY && TIKTOK_CLIENT_SECRET),
    tiktokPublishMode: String(process.env.TIKTOK_PUBLISH_MODE || 'inbox').trim().toLowerCase(),
    tiktokPrivacyLevel: String(process.env.TIKTOK_PRIVACY_LEVEL || 'SELF_ONLY').trim().toUpperCase(),
    omniChatForward: OMNICHAT_FORWARD_URL && OMNICHAT_FORWARD_URL.toLowerCase() !== 'off',
  });
});

// Hỗ trợ xác minh quyền sở hữu URL trên TikTok Developers (khi gửi duyệt Production)
const TIKTOK_VERIFY_FILE_NAME = String(process.env.TIKTOK_VERIFY_FILE_NAME || '').trim().replace(/^\/+/, '');
const TIKTOK_VERIFY_FILE_CONTENT = String(process.env.TIKTOK_VERIFY_FILE_CONTENT || '').trim();
if (TIKTOK_VERIFY_FILE_NAME && TIKTOK_VERIFY_FILE_CONTENT) {
  app.get(`/${TIKTOK_VERIFY_FILE_NAME}`, (req, res) => {
    res.type('text/plain').send(TIKTOK_VERIFY_FILE_CONTENT);
  });
}

// Trang Điều khoản dịch vụ & Chính sách bảo mật cơ bản cho ứng dụng nội bộ TikTok
app.get('/terms', (req, res) => {
  res.status(200).send(`<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8"><title>Điều khoản dịch vụ — PTD AutoFlow</title></head>
<body style="font-family:sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6;">
  <h1>Điều khoản dịch vụ — PTD AutoFlow</h1>
  <p>PTD AutoFlow là công cụ nội bộ hỗ trợ quản lý và đẩy bản nháp video cho HEAD Xe Máy Phú Tài Đức 3 (190 Lý Tự Trọng, Thạch Hà, Hà Tĩnh).</p>
  <p>Ứng dụng chỉ được sử dụng bởi các tài khoản được ủy quyền trực tiếp từ chủ sở hữu.</p>
  <p>Liên hệ: 0975.417.586</p>
</body></html>`);
});

app.get('/privacy', (req, res) => {
  res.status(200).send(`<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8"><title>Chính sách bảo mật — PTD AutoFlow</title></head>
<body style="font-family:sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6;">
  <h1>Chính sách bảo mật — PTD AutoFlow</h1>
  <p>PTD AutoFlow chỉ sử dụng mã truy cập OAuth do người dùng cấp phép để đẩy video nháp lên hộp thư TikTok (quyền <code>video.upload</code>) và đọc thông tin hồ sơ cơ bản (<code>user.info.basic</code>).</p>
  <p>Chúng tôi không bán, không chia sẻ dữ liệu người dùng cho bên thứ ba.</p>
  <p>Liên hệ: 0975.417.586 — 190 Lý Tự Trọng, Thạch Hà, Hà Tĩnh.</p>
</body></html>`);
});

// Bước 1 TikTok OAuth: Mở trang đăng nhập & cấp quyền trên TikTok
app.get('/auth/tiktok', (req, res) => {
  if (!TIKTOK_CLIENT_KEY || !TIKTOK_CLIENT_SECRET) {
    return res.status(500).send(
      '<h3>Thiếu cấu hình trên Render</h3><p>Hãy thêm <code>TIKTOK_CLIENT_KEY</code> và <code>TIKTOK_CLIENT_SECRET</code> (của <b>PTD Sandbox</b>) vào mục Environment trên Render rồi thử lại.</p>'
    );
  }

  // Dọn các state hết hạn (> 15 phút)
  const now = Date.now();
  for (const [key, exp] of pendingTikTokStates.entries()) {
    if (exp < now) pendingTikTokStates.delete(key);
  }

  const state = crypto.randomBytes(16).toString('hex');
  pendingTikTokStates.set(state, now + 15 * 60 * 1000);

  const authUrl =
    'https://www.tiktok.com/v2/auth/authorize/' +
    `?client_key=${encodeURIComponent(TIKTOK_CLIENT_KEY)}` +
    `&scope=${encodeURIComponent(TIKTOK_SCOPES)}` +
    '&response_type=code' +
    `&redirect_uri=${encodeURIComponent(TIKTOK_REDIRECT_URI)}` +
    `&state=${encodeURIComponent(state)}`;

  return res.redirect(authUrl);
});

// Bước 2 TikTok OAuth: Nhận code từ TikTok và đổi sang access_token / refresh_token
app.get('/auth/tiktok/callback', async (req, res) => {
  const { code, state, error, error_description: errorDesc } = req.query;

  if (error) {
    return res.status(400).send(
      `<h3>TikTok từ chối cấp quyền</h3><p><b>${escapeHtml(error)}</b>: ${escapeHtml(errorDesc || '')}</p>`
    );
  }
  if (!code) {
    return res.status(400).send('<h3>Thiếu mã code từ TikTok.</h3><p>Hãy mở lại <code>/auth/tiktok</code> để bắt đầu.</p>');
  }
  if (!state || !pendingTikTokStates.has(String(state))) {
    return res.status(400).send(
      '<h3>Phiên xác thực không hợp lệ hoặc đã hết hạn.</h3><p>Hãy mở lại <a href="/auth/tiktok">/auth/tiktok</a> để đăng nhập lại.</p>'
    );
  }
  pendingTikTokStates.delete(String(state));

  try {
    const form = new URLSearchParams({
      client_key: TIKTOK_CLIENT_KEY,
      client_secret: TIKTOK_CLIENT_SECRET,
      code: String(code),
      grant_type: 'authorization_code',
      redirect_uri: TIKTOK_REDIRECT_URI,
    });

    const tokenRes = await axios.post('https://open.tiktokapis.com/v2/oauth/token/', form.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 30000,
    });

    const data = tokenRes.data || {};
    if (!data.access_token) {
      return res.status(502).send(
        `<h3>Không nhận được access_token từ TikTok</h3><pre>${escapeHtml(JSON.stringify(data, null, 2))}</pre>`
      );
    }

    const accessToken = escapeHtml(data.access_token);
    const refreshToken = escapeHtml(data.refresh_token || '');
    const openId = escapeHtml(data.open_id || '');
    const scope = escapeHtml(data.scope || '');
    const expiresInHours = Math.round((Number(data.expires_in || 86400) / 3600) * 10) / 10;

    return res.status(200).send(`<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Kết nối TikTok thành công — PTD AutoFlow</title>
  <style>
    body{font-family:sans-serif;max-width:760px;margin:32px auto;padding:0 16px;line-height:1.5;color:#111;}
    textarea{width:100%;height:78px;font-family:monospace;font-size:12px;padding:8px;box-sizing:border-box;border:1px solid #cbd5e1;border-radius:8px;}
    button{margin-top:6px;padding:8px 14px;background:#fe2c55;color:#fff;border:0;border-radius:8px;cursor:pointer;font-weight:600;}
    .box{background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:14px;margin:14px 0;}
    .warn{background:#fff7ed;border:1px solid #fdba74;border-radius:8px;padding:10px 12px;font-size:14px;}
  </style>
</head>
<body>
  <h2>Kết nối TikTok thành công!</h2>
  <p><b>Open ID:</b> ${openId} &nbsp;|&nbsp; <b>Quyền:</b> ${scope} &nbsp;|&nbsp; <b>Hết hạn sau:</b> ~${expiresInHours} giờ</p>
  <div class="warn">Lưu ý bảo mật: <b>Không chụp ảnh màn hình này gửi lên chat.</b> Chỉ copy dán thẳng vào mục <b>Environment</b> trên Render.</div>

  <div class="box">
    <div><b>1. Copy vào biến <code>TIKTOK_ACCESS_TOKEN</code> trên Render:</b></div>
    <textarea id="at" readonly>${accessToken}</textarea>
    <button onclick="copyEl('at', this)">Copy Access Token</button>
  </div>

  <div class="box">
    <div><b>2. Copy vào biến <code>TIKTOK_REFRESH_TOKEN</code> trên Render (để tự làm mới token):</b></div>
    <textarea id="rt" readonly>${refreshToken}</textarea>
    <button onclick="copyEl('rt', this)">Copy Refresh Token</button>
  </div>

  <script>
    function copyEl(id, btn){
      const el = document.getElementById(id);
      el.select();
      navigator.clipboard.writeText(el.value).then(() => {
        const old = btn.textContent;
        btn.textContent = 'Đã copy!';
        setTimeout(() => btn.textContent = old, 1800);
      });
    }
  </script>
</body>
</html>`);
  } catch (err) {
    const detail = err?.response?.data ? JSON.stringify(err.response.data, null, 2) : err.message;
    console.error('[TIKTOK OAUTH] Lỗi đổi token:', detail);
    return res.status(500).send(
      `<h3>Lỗi khi đổi mã TikTok lấy token</h3><pre>${escapeHtml(detail)}</pre>`
    );
  }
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