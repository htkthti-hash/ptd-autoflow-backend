/**
 * server_v1.2.js — Entry point cho backend PTD AutoFlow trên Render
 * Bản v1.2: Khi kết nối TikTok (/auth/tiktok?account_id=...), tự động lưu token thẳng về
 * tab Danh_Sach_Kenh trên Google Sheet thông qua Apps Script Web App.
 */

const crypto = require('crypto');
const express = require('express');
const axios = require('axios');
const { publishApprovedVideo } = require('./publishService');
const { handleMetaWebhookPayload, generateAiReply } = require('./aiReplyService');

const app = express();
app.use(express.json({
  limit: '5mb',
  verify: (req, res, buf) => { req.rawBody = buf; },
}));

const PORT = process.env.PORT || 3000;
const PUBLISH_WEBHOOK_SECRET = process.env.PUBLISH_WEBHOOK_SECRET || '';
const APPS_SCRIPT_URL = String(
  process.env.APPS_SCRIPT_URL ||
    'https://script.google.com/macros/s/AKfycbxcdmdXbFtycDDRcEdPTsv48W7NNbwtyvx6ocTtU7CBW5tGuExG6LevvxHTx1aeFA/exec'
).trim();
const FB_VERIFY_TOKEN = process.env.FB_VERIFY_TOKEN || '';
const OMNICHAT_FORWARD_URL = String(
  process.env.OMNICHAT_FORWARD_URL ||
    'https://omnichat-backend-himf.onrender.com/webhook/facebook'
).trim();

const TIKTOK_CLIENT_KEY = String(process.env.TIKTOK_CLIENT_KEY || '').trim();
const TIKTOK_CLIENT_SECRET = String(process.env.TIKTOK_CLIENT_SECRET || '').trim();
const TIKTOK_REDIRECT_URI = String(
  process.env.TIKTOK_REDIRECT_URI ||
    'https://ptd-autoflow-backend.onrender.com/auth/tiktok/callback'
).trim();
const TIKTOK_SCOPES = String(process.env.TIKTOK_SCOPES || 'user.info.basic,video.upload,video.publish').trim();

const pendingTikTokStates = new Map();

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeAccountId(raw) {
  return String(raw || '').trim().toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_-]/g, '') || 'ptd3_main';
}

async function saveTikTokTokensToSheet(accountId, accessToken, refreshToken) {
  if (!APPS_SCRIPT_URL || !PUBLISH_WEBHOOK_SECRET) {
    return { saved: false, reason: 'Thiếu APPS_SCRIPT_URL hoặc PUBLISH_WEBHOOK_SECRET trên Render.' };
  }
  const res = await axios.post(
    APPS_SCRIPT_URL,
    {
      action: 'saveChannel',
      key: PUBLISH_WEBHOOK_SECRET,
      accountId,
      hasTikTok: true,
      tiktokAccessToken: accessToken,
      tiktokRefreshToken: refreshToken || '',
    },
    {
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      maxRedirects: 5,
      timeout: 25000,
    }
  );
  const data = res.data || {};
  if (data.ok) return { saved: true };
  return { saved: false, reason: data.error || 'Apps Script không lưu được token.' };
}

async function forwardToOmniChat(req) {
  if (!OMNICHAT_FORWARD_URL || OMNICHAT_FORWARD_URL.toLowerCase() === 'off') return;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (req.headers['x-hub-signature-256']) headers['x-hub-signature-256'] = req.headers['x-hub-signature-256'];
    if (req.headers['x-hub-signature']) headers['x-hub-signature'] = req.headers['x-hub-signature'];
    const payload = req.rawBody && req.rawBody.length ? req.rawBody : JSON.stringify(req.body || {});
    const res = await axios.post(OMNICHAT_FORWARD_URL, payload, { headers, timeout: 15000, validateStatus: () => true });
    if (res.status < 200 || res.status >= 300) console.warn('OmniChat forward HTTP:', res.status);
  } catch (err) {
    console.error('Lỗi chuyển tiếp sang OmniChat:', err.message);
  }
}

app.get('/', (req, res) => {
  res.json({
    ok: true,
    version: '1.2',
    service: 'PTD AutoFlow Backend',
    endpoints: [
      'POST /api/publish-approved',
      'GET/POST /webhook/meta',
      'POST /api/test-ai-reply',
      'GET /auth/tiktok?account_id=<id>',
      'GET /auth/tiktok/callback',
      'GET /terms',
      'GET /privacy',
    ],
    tiktokOAuthReady: Boolean(TIKTOK_CLIENT_KEY && TIKTOK_CLIENT_SECRET),
    autoSaveChannelsReady: Boolean(APPS_SCRIPT_URL && PUBLISH_WEBHOOK_SECRET),
    omniChatForward: OMNICHAT_FORWARD_URL && OMNICHAT_FORWARD_URL.toLowerCase() !== 'off',
  });
});

const TIKTOK_VERIFY_FILE_NAME = String(process.env.TIKTOK_VERIFY_FILE_NAME || '').trim().replace(/^\/+/, '');
const TIKTOK_VERIFY_FILE_CONTENT = String(process.env.TIKTOK_VERIFY_FILE_CONTENT || '').trim();
if (TIKTOK_VERIFY_FILE_NAME && TIKTOK_VERIFY_FILE_CONTENT) {
  app.get(`/${TIKTOK_VERIFY_FILE_NAME}`, (req, res) => {
    res.type('text/plain').send(TIKTOK_VERIFY_FILE_CONTENT);
  });
}

app.get('/terms', (req, res) => {
  res.status(200).send(`<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8"><title>Điều khoản dịch vụ — PTD AutoFlow</title></head>
<body style="font-family:sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6;">
  <h1>Điều khoản dịch vụ — PTD AutoFlow</h1>
  <p>PTD AutoFlow là công cụ nội bộ hỗ trợ quản lý và đăng video cho HEAD Xe Máy Phú Tài Đức 3 (190 Lý Tự Trọng, Thạch Hà, Hà Tĩnh).</p>
  <p>Ứng dụng chỉ được sử dụng bởi các tài khoản được ủy quyền trực tiếp từ chủ sở hữu.</p>
  <p>Liên hệ: 0975.417.586</p>
</body></html>`);
});

app.get('/privacy', (req, res) => {
  res.status(200).send(`<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8"><title>Chính sách bảo mật — PTD AutoFlow</title></head>
<body style="font-family:sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6;">
  <h1>Chính sách bảo mật — PTD AutoFlow</h1>
  <p>PTD AutoFlow chỉ sử dụng mã truy cập OAuth do người dùng cấp phép để đẩy video lên TikTok (<code>video.upload</code>, <code>video.publish</code>) và đọc thông tin hồ sơ cơ bản (<code>user.info.basic</code>).</p>
  <p>Chúng tôi không bán, không chia sẻ dữ liệu người dùng cho bên thứ ba.</p>
  <p>Liên hệ: 0975.417.586 — 190 Lý Tự Trọng, Thạch Hà, Hà Tĩnh.</p>
</body></html>`);
});

app.get('/auth/tiktok', (req, res) => {
  if (!TIKTOK_CLIENT_KEY || !TIKTOK_CLIENT_SECRET) {
    return res.status(500).send(
      '<h3>Thiếu cấu hình trên Render</h3><p>Hãy thêm <code>TIKTOK_CLIENT_KEY</code> và <code>TIKTOK_CLIENT_SECRET</code> vào mục Environment trên Render rồi thử lại.</p>'
    );
  }
  const now = Date.now();
  for (const [key, exp] of pendingTikTokStates.entries()) {
    if (exp < now) pendingTikTokStates.delete(key);
  }

  const accountId = sanitizeAccountId(req.query.account_id || req.query.accountId || 'ptd3_main');
  const state = `${accountId}__${crypto.randomBytes(12).toString('hex')}`;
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

app.get('/auth/tiktok/callback', async (req, res) => {
  const { code, state, error, error_description: errorDesc } = req.query;
  if (error) {
    return res.status(400).send(`<h3>TikTok từ chối cấp quyền</h3><p><b>${escapeHtml(error)}</b>: ${escapeHtml(errorDesc || '')}</p>`);
  }
  if (!code) {
    return res.status(400).send('<h3>Thiếu mã code từ TikTok.</h3>');
  }
  if (!state || !pendingTikTokStates.has(String(state))) {
    return res.status(400).send('<h3>Phiên xác thực không hợp lệ hoặc đã hết hạn.</h3><p>Hãy mở lại từ nút <b>Kết nối TikTok</b> trong app.</p>');
  }
  pendingTikTokStates.delete(String(state));
  const stateAccountId = sanitizeAccountId(String(state).includes('__') ? String(state).split('__')[0] : 'ptd3_main');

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
      return res.status(502).send(`<h3>Không nhận được access_token từ TikTok</h3><pre>${escapeHtml(JSON.stringify(data, null, 2))}</pre>`);
    }

    // v1.2: Tự động lưu token TikTok thẳng về đúng dòng kênh trong Google Sheet Danh_Sach_Kenh
    let saveResult = { saved: false, reason: '' };
    try {
      saveResult = await saveTikTokTokensToSheet(stateAccountId, data.access_token, data.refresh_token || '');
    } catch (sErr) {
      saveResult = { saved: false, reason: sErr.message };
    }

    const safeAccount = escapeHtml(stateAccountId);
    const scope = escapeHtml(data.scope || '');
    const expiresInHours = Math.round((Number(data.expires_in || 86400) / 3600) * 10) / 10;

    if (saveResult.saved) {
      return res.status(200).send(`<!DOCTYPE html>
<html lang="vi">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kết nối TikTok thành công</title>
<style>body{font-family:sans-serif;max-width:520px;margin:40px auto;padding:0 18px;text-align:center;line-height:1.55;color:#111;}.ok{background:#e6f6ee;border:1px solid #86efac;color:#065f46;border-radius:14px;padding:18px;margin-top:20px;}</style></head>
<body>
  <div class="ok">
    <h2 style="margin:0 0 8px;">✅ Đã kết nối TikTok thành công!</h2>
    <p style="margin:0;">Đã tự động lưu mã kết nối vào kênh <b>${safeAccount}</b>.<br/>Quyền: <code>${scope}</code> · Hết hạn access token sau ~${expiresInHours} giờ (hệ thống sẽ tự gia hạn).</p>
  </div>
  <p style="margin-top:20px;color:#555;">Bạn có thể đóng tab này và quay lại app <b>PTD AutoFlow</b> bấm nút 🔄 làm mới.</p>
</body></html>`);
    }

    // Fallback nếu chưa lưu tự động được
    const accessToken = escapeHtml(data.access_token);
    const refreshToken = escapeHtml(data.refresh_token || '');
    return res.status(200).send(`<!DOCTYPE html>
<html lang="vi">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cần lưu thủ công</title>
<style>body{font-family:sans-serif;max-width:720px;margin:32px auto;padding:0 16px;line-height:1.5;}textarea{width:100%;height:74px;font-family:monospace;font-size:12px;padding:8px;box-sizing:border-box;border:1px solid #cbd5e1;border-radius:8px;}</style></head>
<body>
  <h2>Đã lấy được token TikTok cho kênh <code>${safeAccount}</code></h2>
  <p style="color:#b45309;">Chưa tự lưu vào Google Sheet được (${escapeHtml(saveResult.reason)}). Bạn có thể copy dán thủ công vào tab <b>Danh_Sach_Kenh</b> (KHÔNG chụp màn hình gửi lên chat).</p>
  <p><b>TT_Access_Token:</b></p><textarea readonly>${accessToken}</textarea>
  <p><b>TT_Refresh_Token:</b></p><textarea readonly>${refreshToken}</textarea>
</body></html>`);
  } catch (err) {
    const detail = err?.response?.data ? JSON.stringify(err.response.data, null, 2) : err.message;
    console.error('[TIKTOK OAUTH] Lỗi đổi token:', detail);
    return res.status(500).send(`<h3>Lỗi khi đổi mã TikTok lấy token</h3><pre>${escapeHtml(detail)}</pre>`);
  }
});

app.post('/api/publish-approved', async (req, res) => {
  const incomingSecret = req.headers['x-webhook-secret'] || '';
  if (!PUBLISH_WEBHOOK_SECRET || incomingSecret !== PUBLISH_WEBHOOK_SECRET) {
    return res.status(401).json({ ok: false, error: 'Sai hoặc thiếu header x-webhook-secret' });
  }
  try {
    const result = await publishApprovedVideo(req.body);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

app.get('/webhook/meta', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && FB_VERIFY_TOKEN && token === FB_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/webhook/meta', (req, res) => {
  res.status(200).send('EVENT_RECEIVED');
  forwardToOmniChat(req);
  handleMetaWebhookPayload(req.body).catch((err) => console.error('Lỗi /webhook/meta:', err.message));
});

app.post('/api/test-ai-reply', async (req, res) => {
  const incomingSecret = req.headers['x-webhook-secret'] || '';
  if (!PUBLISH_WEBHOOK_SECRET || incomingSecret !== PUBLISH_WEBHOOK_SECRET) {
    return res.status(401).json({ ok: false, error: 'Sai hoặc thiếu header x-webhook-secret' });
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
  console.log(`PTD AutoFlow Backend v1.2 đang chạy tại cổng ${PORT}`);
});