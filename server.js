/**
 * server_v1.4.js — Entry point cho backend PTD AutoFlow trên Render
 * Bản v1.4: Hỗ trợ thêm YouTube Shorts OAuth (/auth/youtube) + trang chủ HTML công khai.
 * Ghi chú cũ: Khi kết nối TikTok (/auth/tiktok?account_id=...), tự động lưu token thẳng về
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

const YOUTUBE_CLIENT_ID = String(process.env.YOUTUBE_CLIENT_ID || '').trim();
const YOUTUBE_CLIENT_SECRET = String(process.env.YOUTUBE_CLIENT_SECRET || '').trim();
const YOUTUBE_REDIRECT_URI = String(
  process.env.YOUTUBE_REDIRECT_URI ||
    'https://ptd-autoflow-backend.onrender.com/auth/youtube/callback'
).trim();
const YOUTUBE_SCOPES = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly';
const pendingYouTubeStates = new Map();

async function saveYouTubeTokensToSheet(accountId, refreshToken, channelTitle) {
  if (!APPS_SCRIPT_URL || !PUBLISH_WEBHOOK_SECRET) {
    return { saved: false, reason: 'Thiếu APPS_SCRIPT_URL hoặc PUBLISH_WEBHOOK_SECRET trên Render.' };
  }
  const res = await axios.post(
    APPS_SCRIPT_URL,
    {
      action: 'saveChannel',
      key: PUBLISH_WEBHOOK_SECRET,
      accountId,
      hasYouTube: true,
      youtubeRefreshToken: refreshToken,
      youtubeChannelTitle: channelTitle || '',
    },
    {
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      maxRedirects: 5,
      timeout: 25000,
    }
  );
  if (res.data && res.data.ok) {
    return { saved: true };
  }
  return { saved: false, reason: (res.data && res.data.error) || 'Apps Script không xác nhận lưu.' };
}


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

const PUBLIC_PAGE_STYLE = `
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; background: #f8f9fb; color: #1f2937; line-height: 1.65; }
  .wrap { max-width: 780px; margin: 0 auto; padding: 36px 20px 48px; }
  .card { background: #ffffff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 28px 24px; box-shadow: 0 2px 10px rgba(0,0,0,0.03); }
  .badge { display: inline-block; background: #fee2e2; color: #b91c1c; font-weight: 600; font-size: 13px; padding: 4px 10px; border-radius: 999px; margin-bottom: 12px; }
  h1 { margin: 0 0 10px; font-size: 26px; color: #111827; }
  h2 { margin: 22px 0 8px; font-size: 18px; color: #111827; }
  p, li { font-size: 15px; color: #374151; }
  ul { padding-left: 20px; }
  .nav-links { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 20px; }
  .btn { display: inline-block; padding: 10px 18px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 14px; border: 1px solid #d1d5db; color: #111827; background: #fff; }
  .btn-primary { background: #dc2626; border-color: #dc2626; color: #ffffff; }
  footer { margin-top: 24px; padding-top: 16px; border-top: 1px solid #e5e7eb; font-size: 14px; color: #6b7280; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px; }
  footer a { color: #b91c1c; text-decoration: underline; margin-right: 14px; font-weight: 500; }
  code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; font-size: 13px; }
`;

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    version: '1.4',
    service: 'PTD AutoFlow Backend',
    endpoints: [
      'GET /',
      'GET /health',
      'POST /api/publish-approved',
      'GET/POST /webhook/meta',
      'POST /api/test-ai-reply',
      'GET /auth/tiktok?account_id=<id>',
      'GET /auth/tiktok/callback',
      'GET /auth/youtube?account_id=<id>',
      'GET /auth/youtube/callback',
      'GET /terms',
      'GET /privacy',
    ],
    tiktokOAuthReady: Boolean(TIKTOK_CLIENT_KEY && TIKTOK_CLIENT_SECRET),
    youtubeOAuthReady: Boolean(YOUTUBE_CLIENT_ID && YOUTUBE_CLIENT_SECRET),
    autoSaveChannelsReady: Boolean(APPS_SCRIPT_URL && PUBLISH_WEBHOOK_SECRET),
    omniChatForward: OMNICHAT_FORWARD_URL && OMNICHAT_FORWARD_URL.toLowerCase() !== 'off',
  });
});

app.get('/', (req, res) => {
  res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>PTD AutoFlow — HEAD Xe Máy Phú Tài Đức 3</title>
  <style>${PUBLIC_PAGE_STYLE}</style>
</head>
<body>
  <main class="wrap">
    <div class="card">
      <div class="badge">PTD AutoFlow · Official App Homepage</div>
      <h1>PTD AutoFlow</h1>
      <p>PTD AutoFlow is a content management and authorized social media publishing application operated by <strong>HEAD Xe Máy Phú Tài Đức 3</strong> (190 Lý Tự Trọng, Thạch Hà, Hà Tĩnh, Vietnam).</p>
      <p>It helps our dealership team organize approved short-form videos and publish them directly to authorized Facebook Page and TikTok accounts with explicit owner consent.</p>
      <p><em>PTD AutoFlow là ứng dụng quản lý nội dung và hỗ trợ đăng tải video chính thức của HEAD Xe Máy Phú Tài Đức 3 lên các kênh Facebook Fanpage và TikTok đã được ủy quyền.</em></p>

      <h2>Key Features</h2>
      <ul>
        <li>Content review and approval workflow before publishing.</li>
        <li>Secure TikTok OAuth 2.0 connection using official APIs (<code>user.info.basic</code>, <code>video.upload</code>, <code>video.publish</code>).</li>
        <li>Scheduled publishing only to channels authorized by the account owner.</li>
      </ul>

      <div class="nav-links">
        <a class="btn btn-primary" href="/privacy">Privacy Policy (Chính sách bảo mật)</a>
        <a class="btn" href="/terms">Terms of Service (Điều khoản dịch vụ)</a>
      </div>

      <footer>
        <div>
          <a href="/privacy">Privacy Policy</a>
          <a href="/terms">Terms of Service</a>
        </div>
        <div>Contact: 0975 417 586 · HEAD Xe Máy Phú Tài Đức 3</div>
      </footer>
    </div>
  </main>
</body>
</html>`);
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
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Terms of Service — PTD AutoFlow</title>
  <style>${PUBLIC_PAGE_STYLE}</style>
</head>
<body>
  <main class="wrap">
    <div class="card">
      <div class="badge">Last updated: December 29, 2026</div>
      <h1>Terms of Service — PTD AutoFlow</h1>
      <p>These Terms of Service govern your use of <strong>PTD AutoFlow</strong>, operated by <strong>HEAD Xe Máy Phú Tài Đức 3</strong> (190 Lý Tự Trọng, Thạch Hà, Hà Tĩnh, Vietnam).</p>

      <h2>1. Purpose and Authorized Use</h2>
      <p>PTD AutoFlow is an internal content workflow and publishing tool designed exclusively for authorized administrators and staff of HEAD Xe Máy Phú Tài Đức 3 to review, schedule, and publish approved videos to connected social media accounts (including TikTok and Facebook Pages).</p>

      <h2>2. User Content and Responsibilities</h2>
      <p>Users remain fully responsible for the content they approve and publish through PTD AutoFlow and agree to comply with applicable laws as well as TikTok's Terms of Service and Community Guidelines.</p>

      <h2>3. Third-Party Platform Integration</h2>
      <p>PTD AutoFlow connects to TikTok using official OAuth 2.0 authorization. Users may revoke PTD AutoFlow's access at any time from their TikTok account security settings.</p>

      <h2>4. Contact Information</h2>
      <p>HEAD Xe Máy Phú Tài Đức 3<br>190 Lý Tự Trọng, Thạch Hà, Hà Tĩnh, Vietnam<br>Hotline: 0975 417 586</p>

      <footer>
        <div>
          <a href="/">Home</a>
          <a href="/privacy">Privacy Policy</a>
          <a href="/terms">Terms of Service</a>
        </div>
        <div>© 2026 HEAD Xe Máy Phú Tài Đức 3</div>
      </footer>
    </div>
  </main>
</body>
</html>`);
});

app.get('/privacy', (req, res) => {
  res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Privacy Policy — PTD AutoFlow</title>
  <style>${PUBLIC_PAGE_STYLE}</style>
</head>
<body>
  <main class="wrap">
    <div class="card">
      <div class="badge">Last updated: December 29, 2026</div>
      <h1>Privacy Policy — PTD AutoFlow</h1>
      <p>This Privacy Policy explains how <strong>PTD AutoFlow</strong>, operated by <strong>HEAD Xe Máy Phú Tài Đức 3</strong> (190 Lý Tự Trọng, Thạch Hà, Hà Tĩnh, Vietnam), collects, uses, and protects information when connecting to TikTok.</p>

      <h2>1. Data We Access</h2>
      <p>When an account owner explicitly authorizes PTD AutoFlow via TikTok OAuth 2.0, we request only the minimum scopes needed to operate the publishing workflow:</p>
      <ul>
        <li><code>user.info.basic</code> — to display basic profile information confirming which TikTok account is connected.</li>
        <li><code>video.upload</code> and <code>video.publish</code> — to upload and publish dealership-approved videos as requested by the account owner.</li>
        <li>YouTube API Services (<code>youtube.upload</code>, <code>youtube.readonly</code>) — to upload approved vertical videos as YouTube Shorts to the authorized channel.</li>
      </ul>

      <h2>2. How We Use Information</h2>
      <p>OAuth access and refresh tokens are used solely to maintain the authorized connection and publish approved videos requested by the account owner. We do not sell, rent, or share user data or tokens with any third party.</p>

      <h2>3. Data Security &amp; Retention</h2>
      <p>Authorized credentials are stored strictly for active dealership publishing workflows. Tokens are retained only while the channel remains connected and are removed when the account owner disconnects the channel or revokes access.</p>

      <h2>4. Revoking Access &amp; Deletion Requests</h2>
      <p>You can revoke PTD AutoFlow's access at any time in your TikTok app under <em>Settings and privacy → Security and permissions → Apps and services permissions</em>. To request removal of stored account data, please contact us using the details below.</p>

      <h2>5. Contact Information</h2>
      <p>HEAD Xe Máy Phú Tài Đức 3<br>190 Lý Tự Trọng, Thạch Hà, Hà Tĩnh, Vietnam<br>Hotline: 0975 417 586</p>

      <footer>
        <div>
          <a href="/">Home</a>
          <a href="/privacy">Privacy Policy</a>
          <a href="/terms">Terms of Service</a>
        </div>
        <div>© 2026 HEAD Xe Máy Phú Tài Đức 3</div>
      </footer>
    </div>
  </main>
</body>
</html>`);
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


app.get('/auth/youtube', (req, res) => {
  if (!YOUTUBE_CLIENT_ID || !YOUTUBE_CLIENT_SECRET) {
    return res.status(500).send('<h3>Thiếu YOUTUBE_CLIENT_ID hoặc YOUTUBE_CLIENT_SECRET trên Render.</h3>');
  }
  const accountId = sanitizeAccountId(req.query.account_id || req.query.accountId || 'ptd3_main');
  const state = crypto.randomBytes(16).toString('hex');
  pendingYouTubeStates.set(state, { accountId, createdAt: Date.now() });
  // Dọn state cũ > 15 phút
  for (const [k, v] of pendingYouTubeStates.entries()) {
    if (Date.now() - v.createdAt > 15 * 60 * 1000) pendingYouTubeStates.delete(k);
  }
  const params = new URLSearchParams({
    client_id: YOUTUBE_CLIENT_ID,
    redirect_uri: YOUTUBE_REDIRECT_URI,
    response_type: 'code',
    scope: YOUTUBE_SCOPES,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  return res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

app.get('/auth/youtube/callback', async (req, res) => {
  const { code, state, error, error_description } = req.query;
  if (error) {
    return res.status(400).send(`<div style="font-family:sans-serif;max-width:600px;margin:40px auto;padding:20px;"><h2>❌ Không kết nối được YouTube</h2><p>${escapeHtml(error_description || error)}</p></div>`);
  }
  const st = state ? pendingYouTubeStates.get(String(state)) : null;
  if (!st || !code) {
    return res.status(400).send('<div style="font-family:sans-serif;max-width:600px;margin:40px auto;padding:20px;"><h2>⚠️ Phiên kết nối hết hạn</h2><p>Vui lòng quay lại app PTD AutoFlow và bấm <b>Kết nối YouTube</b> lại.</p></div>');
  }
  pendingYouTubeStates.delete(String(state));
  const accountId = st.accountId;

  try {
    const tokenParams = new URLSearchParams({
      code: String(code),
      client_id: YOUTUBE_CLIENT_ID,
      client_secret: YOUTUBE_CLIENT_SECRET,
      redirect_uri: YOUTUBE_REDIRECT_URI,
      grant_type: 'authorization_code',
    });
    const tokenRes = await axios.post('https://oauth2.googleapis.com/token', tokenParams.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 30000,
    });
    const accessToken = tokenRes.data && tokenRes.data.access_token;
    const refreshToken = tokenRes.data && tokenRes.data.refresh_token;
    if (!refreshToken) {
      return res.status(400).send(`<div style="font-family:sans-serif;max-width:600px;margin:40px auto;padding:20px;"><h2>⚠️ Google chưa trả về Refresh Token</h2><p>Bạn hãy vào <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a> thu hồi quyền của <b>PTD AutoFlow</b> rồi bấm kết nối lại từ app để Google cấp lại Refresh Token.</p></div>`);
    }

    let channelTitle = '';
    try {
      const chRes = await axios.get('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 15000,
      });
      const item = chRes.data && chRes.data.items && chRes.data.items[0];
      channelTitle = (item && item.snippet && item.snippet.title) || '';
    } catch (_) {}

    const saveStatus = await saveYouTubeTokensToSheet(accountId, refreshToken, channelTitle);
    const titleHtml = saveStatus.saved
      ? '<h2>✅ Đã kết nối & tự động lưu kênh YouTube!</h2>'
      : '<h2>⚠️ Đã kết nối YouTube nhưng chưa tự lưu vào Sheet</h2>';
    const noteHtml = saveStatus.saved
      ? `<p>Kênh YouTube: <b>${escapeHtml(channelTitle || '(Kênh chính)')}</b><br>Đã gắn vào mã kênh: <code>${escapeHtml(accountId)}</code></p><p>Bạn có thể đóng cửa sổ này và quay lại app <b>PTD AutoFlow</b> bấm làm mới (🔄).</p>`
      : `<p>Lý do: ${escapeHtml(saveStatus.reason)}</p>`;

    return res.status(200).send(`<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kết nối YouTube — PTD AutoFlow</title></head><body style="font-family:sans-serif;max-width:620px;margin:40px auto;padding:20px;line-height:1.6;">${titleHtml}${noteHtml}</body></html>`);
  } catch (err) {
    const msg = (err.response && err.response.data && JSON.stringify(err.response.data)) || err.message;
    return res.status(500).send(`<div style="font-family:sans-serif;max-width:620px;margin:40px auto;padding:20px;"><h2>❌ Lỗi khi đổi mã YouTube OAuth</h2><pre style="white-space:pre-wrap;background:#f3f4f6;padding:12px;border-radius:8px;">${escapeHtml(msg)}</pre></div>`);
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
