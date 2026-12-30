/**
 * publishService_v1.4.js
 * Tự động tải video .mp4 từ Google Drive, đăng:
 *   - Facebook Reels (Meta Graph API v27.0)
 *   - YouTube Shorts (YouTube Data API v3 - resumable upload)
 *   - TikTok via Buffer GraphQL API (khi có BUFFER_API_KEY & BUFFER_TIKTOK_CHANNEL_ID trên Render)
 *     → Tự động fallback sang TikTok API trực tiếp nếu chưa cấu hình Buffer.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const axios = require('axios');

const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v27.0';
const FB_PAGE_ID = process.env.FB_PAGE_ID || '';
const FB_PAGE_ACCESS_TOKEN = process.env.FB_PAGE_ACCESS_TOKEN || '';

const TIKTOK_CLIENT_KEY = process.env.TIKTOK_CLIENT_KEY || '';
const TIKTOK_CLIENT_SECRET = process.env.TIKTOK_CLIENT_SECRET || '';
let cachedTikTokAccessToken = process.env.TIKTOK_ACCESS_TOKEN || '';
let cachedTikTokRefreshToken = process.env.TIKTOK_REFRESH_TOKEN || '';
const TIKTOK_PUBLISH_MODE = String(process.env.TIKTOK_PUBLISH_MODE || 'inbox').trim().toLowerCase();
const TIKTOK_PRIVACY_LEVEL = String(process.env.TIKTOK_PRIVACY_LEVEL || 'SELF_ONLY').trim().toUpperCase();

// Buffer GraphQL API (TikTok publishing without custom domain / TikTok Production review)
const BUFFER_API_KEY = String(process.env.BUFFER_API_KEY || '').trim();
const BUFFER_TIKTOK_CHANNEL_ID = String(process.env.BUFFER_TIKTOK_CHANNEL_ID || '').trim();
let cachedBufferOrgId = String(process.env.BUFFER_ORGANIZATION_ID || '').trim();

const YOUTUBE_CLIENT_ID = String(process.env.YOUTUBE_CLIENT_ID || '').trim();
const YOUTUBE_CLIENT_SECRET = String(process.env.YOUTUBE_CLIENT_SECRET || '').trim();
const YOUTUBE_DEFAULT_PRIVACY = String(process.env.YOUTUBE_PRIVACY_LEVEL || 'private').trim().toLowerCase();

const GOOGLE_DRIVE_API_KEY = process.env.GOOGLE_DRIVE_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

let parsedChannelsConfig = {};
try {
  if (process.env.CHANNELS_CONFIG_JSON) {
    parsedChannelsConfig = JSON.parse(process.env.CHANNELS_CONFIG_JSON);
  }
} catch (err) {
  console.error('[CHANNELS] Lỗi parse CHANNELS_CONFIG_JSON:', err.message);
}
const tiktokTokenCacheByAccount = new Map();

function resolveChannelConfig(accountId = 'ptd3_main', inlineConfig = null) {
  const key = String(accountId || 'ptd3_main').trim() || 'ptd3_main';
  const envCfg = (parsedChannelsConfig && parsedChannelsConfig[key]) || {};
  const inline = inlineConfig && typeof inlineConfig === 'object' ? inlineConfig : {};
  const isMain = key === 'ptd3_main';

  const cached = tiktokTokenCacheByAccount.get(key) || {};
  const ttAccess =
    inline.tiktokAccessToken ||
    cached.accessToken ||
    envCfg.tiktokAccessToken ||
    (isMain ? cachedTikTokAccessToken : '');
  const ttRefresh =
    inline.tiktokRefreshToken ||
    cached.refreshToken ||
    envCfg.tiktokRefreshToken ||
    (isMain ? cachedTikTokRefreshToken : '');

  tiktokTokenCacheByAccount.set(key, {
    accessToken: ttAccess,
    refreshToken: ttRefresh,
  });

  return {
    accountId: key,
    name: inline.name || envCfg.name || key,
    fbPageId: inline.fbPageId || envCfg.fbPageId || (isMain ? FB_PAGE_ID : ''),
    fbPageAccessToken: inline.fbPageAccessToken || envCfg.fbPageAccessToken || (isMain ? FB_PAGE_ACCESS_TOKEN : ''),
    tiktokAccessToken: ttAccess,
    tiktokRefreshToken: ttRefresh,
    tiktokPublishMode: String(inline.tiktokPublishMode || envCfg.tiktokPublishMode || TIKTOK_PUBLISH_MODE || 'inbox').trim().toLowerCase(),
    tiktokPrivacyLevel: String(inline.tiktokPrivacyLevel || envCfg.tiktokPrivacyLevel || TIKTOK_PRIVACY_LEVEL || 'SELF_ONLY').trim().toUpperCase(),
    bufferTikTokChannelId: String(inline.bufferTikTokChannelId || envCfg.bufferTikTokChannelId || (isMain ? BUFFER_TIKTOK_CHANNEL_ID : '')).trim(),
    youtubeRefreshToken: String(inline.youtubeRefreshToken || envCfg.youtubeRefreshToken || '').trim(),
    youtubePrivacyLevel: ['public', 'unlisted', 'private'].includes(String(inline.youtubePrivacyLevel || '').trim().toLowerCase())
      ? String(inline.youtubePrivacyLevel).trim().toLowerCase()
      : (['public', 'unlisted', 'private'].includes(YOUTUBE_DEFAULT_PRIVACY) ? YOUTUBE_DEFAULT_PRIVACY : 'private'),
    youtubeChannelTitle: String(inline.youtubeChannelTitle || '').trim(),
  };
}

function limitHashtags(text, maxTags = 5) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  let count = 0;
  return raw
    .replace(/#[^\s#]+/g, (tag) => {
      count += 1;
      return count <= maxTags ? tag : '';
    })
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function refreshTikTokAccessTokenForAccount(accountId = 'ptd3_main', explicitRefreshToken = '') {
  const key = String(accountId || 'ptd3_main').trim() || 'ptd3_main';
  const ch = resolveChannelConfig(key);
  const refreshToken = explicitRefreshToken || ch.tiktokRefreshToken;
  if (!TIKTOK_CLIENT_KEY || !TIKTOK_CLIENT_SECRET || !refreshToken) {
    throw new Error(`Không thể tự gia hạn TikTok token cho kênh ${key} (thiếu TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET / refresh_token).`);
  }
  const form = new URLSearchParams({
    client_key: TIKTOK_CLIENT_KEY,
    client_secret: TIKTOK_CLIENT_SECRET,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  const res = await axios.post('https://open.tiktokapis.com/v2/oauth/token/', form.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 30000,
  });
  const data = res.data || {};
  if (!data.access_token) {
    throw new Error(`Làm mới TikTok token cho kênh ${key} thất bại.`);
  }
  tiktokTokenCacheByAccount.set(key, {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
  });
  if (key === 'ptd3_main') {
    cachedTikTokAccessToken = data.access_token;
    if (data.refresh_token) cachedTikTokRefreshToken = data.refresh_token;
  }
  console.log(`[TIKTOK] Đã tự làm mới access_token cho kênh ${key}.`);
  return data.access_token;
}

const inFlightJobs = new Set();

function extractDriveFileId(input) {
  if (!input) return '';
  const trimmed = String(input).trim();
  const patterns = [
    /\/file\/d\/([a-zA-Z0-9_-]+)/,
    /[?&]id=([a-zA-Z0-9_-]+)/,
    /\/uc\?.*id=([a-zA-Z0-9_-]+)/,
  ];
  for (const re of patterns) {
    const m = trimmed.match(re);
    if (m && m[1]) return m[1];
  }
  return trimmed;
}

function formatAxiosError(err) {
  if (err?.response?.data) {
    const data = err.response.data;
    if (typeof data === 'string') return data.slice(0, 300);
    if (Array.isArray(data.errors) && data.errors[0]?.message) return data.errors[0].message;
    if (data.error?.message) return `${data.error.message} (code ${data.error.code ?? 'n/a'})`;
    if (data.error?.code) return `${data.error.code}: ${data.error.message || ''}`.trim();
    if (typeof data.error === 'string') return data.error.slice(0, 300);
    return JSON.stringify(data).slice(0, 300);
  }
  return err?.message || String(err);
}

async function downloadFromGoogleDrive(fileIdOrUrl, destPath) {
  const fileId = extractDriveFileId(fileIdOrUrl);
  if (!fileId) throw new Error('Thiếu Google Drive fileId hoặc URL.');

  const downloadUrl = GOOGLE_DRIVE_API_KEY
    ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&key=${encodeURIComponent(GOOGLE_DRIVE_API_KEY)}`
    : `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}&confirm=t`;

  const response = await axios({
    method: 'GET',
    url: downloadUrl,
    responseType: 'stream',
    maxRedirects: 10,
    timeout: 120000,
    headers: { 'User-Agent': 'PTD-AutoFlow-Publisher/1.4' },
  });

  const contentType = String(response.headers['content-type'] || '').toLowerCase();
  if (contentType.includes('text/html')) {
    response.data.destroy();
    throw new Error('Google Drive trả về trang HTML thay vì file .mp4. Hãy kiểm tra file đã bật "Bất kỳ ai có đường liên kết đều xem được".');
  }

  await new Promise((resolve, reject) => {
    const writer = fs.createWriteStream(destPath);
    response.data.pipe(writer);
    writer.on('finish', resolve);
    writer.on('error', reject);
    response.data.on('error', reject);
  });

  const stats = fs.statSync(destPath);
  if (!stats.size || stats.size < 1024) {
    throw new Error(`File tải về quá nhỏ hoặc rỗng (${stats.size} bytes).`);
  }
  return { fileId, filePath: destPath, fileSize: stats.size };
}

// --- Buffer GraphQL API (TikTok) ---
async function bufferGraphQL(query, variables = {}) {
  if (!BUFFER_API_KEY) throw new Error('Thiếu BUFFER_API_KEY trên Render.');
  const res = await axios.post(
    'https://api.buffer.com',
    { query, variables },
    {
      headers: {
        Authorization: `Bearer ${BUFFER_API_KEY}`,
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    }
  );
  const body = res.data || {};
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    throw new Error(`Buffer GraphQL lỗi: ${body.errors[0].message || JSON.stringify(body.errors[0])}`);
  }
  return body.data || {};
}

async function getBufferOrganizationId() {
  if (cachedBufferOrgId) return cachedBufferOrgId;
  const data = await bufferGraphQL('query GetOrg { account { organizations { id name } } }');
  const orgs = data?.account?.organizations || [];
  if (!orgs.length || !orgs[0]?.id) {
    throw new Error('Không tìm thấy organizationId trong tài khoản Buffer.');
  }
  cachedBufferOrgId = String(orgs[0].id).trim();
  console.log(`[BUFFER] Đã lấy organizationId: ${cachedBufferOrgId} (${orgs[0].name || 'default'})`);
  return cachedBufferOrgId;
}

async function uploadVideoAssetToBuffer(filePath, fileSize, orgId, filename = 'ptd_video.mp4') {
  if (!BUFFER_API_KEY) throw new Error('Thiếu BUFFER_API_KEY trên Render.');
  const safeName = filename.toLowerCase().endsWith('.mp4') ? filename : `${filename}.mp4`;
  const metaB64 = (v) => Buffer.from(String(v), 'utf8').toString('base64');
  const uploadMetadata = `filename ${metaB64(safeName)},organizationId ${metaB64(orgId)}`;

  const fileBuffer = fs.readFileSync(filePath);
  const res = await axios.post('https://uploads.buffer.com/uploads', fileBuffer, {
    headers: {
      Authorization: `Bearer ${BUFFER_API_KEY}`,
      'Tus-Resumable': '1.0.0',
      'Content-Type': 'application/offset+octet-stream',
      'Upload-Length': String(fileSize),
      'Upload-Metadata': uploadMetadata,
      'Content-Length': String(fileSize),
    },
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
    timeout: 180000,
  });

  const asset = res.data || {};
  if (!asset.id) {
    throw new Error(`Buffer upload không trả về asset id: ${JSON.stringify(asset).slice(0, 250)}`);
  }
  return asset;
}

async function publishTikTokViaBuffer({
  filePath,
  fileSize,
  caption = '',
  scheduledPublishTime = null,
  channelId = BUFFER_TIKTOK_CHANNEL_ID,
  jobId = 'ptd_video',
}) {
  if (!BUFFER_API_KEY) throw new Error('Thiếu BUFFER_API_KEY trên Render.');
  if (!channelId) throw new Error('Thiếu BUFFER_TIKTOK_CHANNEL_ID trên Render.');

  const orgId = await getBufferOrganizationId();
  const safeFilename = `${String(jobId || 'ptd_video').replace(/[^a-zA-Z0-9_-]/g, '_')}.mp4`;
  const asset = await uploadVideoAssetToBuffer(filePath, fileSize, orgId, safeFilename);

  const safeCaption = limitHashtags(String(caption || '').trim(), 5).slice(0, 2200);
  const nowSec = Math.floor(Date.now() / 1000);
  const isScheduled = scheduledPublishTime && Number(scheduledPublishTime) > nowSec + 120;

  const input = {
    text: safeCaption,
    channelId,
    schedulingType: 'automatic',
    mode: isScheduled ? 'customScheduled' : 'shareNow',
    assets: [
      {
        video: {
          id: asset.id,
          metadata: { thumbnailOffset: 1000 },
        },
      },
    ],
  };
  if (isScheduled) {
    input.dueAt = new Date(Number(scheduledPublishTime) * 1000).toISOString();
  }

  const mutation = `
    mutation CreateTikTokPost($input: CreatePostInput!) {
      createPost(input: $input) {
        ... on PostActionSuccess {
          post {
            id
            status
            dueAt
          }
        }
        ... on MutationError {
          message
        }
      }
    }
  `;

  const data = await bufferGraphQL(mutation, { input });
  const payload = data?.createPost || {};
  if (payload.message && !payload.post) {
    throw new Error(`Buffer từ chối tạo bài TikTok: ${payload.message}`);
  }
  const post = payload.post;
  if (!post || !post.id) {
    throw new Error(`Buffer không trả về thông tin bài đăng: ${JSON.stringify(payload).slice(0, 250)}`);
  }

  return {
    ok: true,
    via: 'buffer',
    mode: isScheduled ? 'scheduled' : 'shareNow',
    publishId: post.id,
    assetId: asset.id,
    status: post.status || (isScheduled ? 'SCHEDULED' : 'SENDING'),
    dueAt: post.dueAt || (isScheduled ? input.dueAt : null),
  };
}

async function uploadFacebookReel({
  filePath,
  fileSize,
  caption = '',
  pinnedComment = '',
  scheduledPublishTime = null,
  pageId = FB_PAGE_ID,
  pageAccessToken = FB_PAGE_ACCESS_TOKEN,
}) {
  if (!pageId || !pageAccessToken) {
    throw new Error('Thiếu FB_PAGE_ID hoặc FB_PAGE_Token cho kênh này.');
  }
  const baseEndpoint = `https://graph.facebook.com/${META_GRAPH_VERSION}/${pageId}/video_reels`;

  const startRes = await axios.post(baseEndpoint, { upload_phase: 'start', access_token: pageAccessToken }, { timeout: 30000 });
  const { video_id: videoId, upload_url: uploadUrl } = startRes.data || {};
  if (!videoId || !uploadUrl) {
    throw new Error(`Không nhận được video_id/upload_url từ Meta: ${JSON.stringify(startRes.data)}`);
  }

  const fileBuffer = fs.readFileSync(filePath);
  await axios.post(uploadUrl, fileBuffer, {
    headers: {
      Authorization: `OAuth ${pageAccessToken}`,
      offset: '0',
      file_size: String(fileSize),
      'Content-Length': String(fileSize),
      'X-Entity-Length': String(fileSize),
      'Content-Type': 'application/octet-stream',
    },
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
    timeout: 180000,
  });

  const finishPayload = {
    access_token: pageAccessToken,
    video_id: videoId,
    upload_phase: 'finish',
    description: caption,
    video_state: scheduledPublishTime ? 'SCHEDULED' : 'PUBLISHED',
  };
  if (scheduledPublishTime) finishPayload.scheduled_publish_time = Number(scheduledPublishTime);

  const finishRes = await axios.post(baseEndpoint, finishPayload, { timeout: 60000 });
  if (!finishRes.data?.success) {
    throw new Error(`Meta finish trả về chưa thành công: ${JSON.stringify(finishRes.data)}`);
  }

  let commentId = null;
  let commentError = null;
  if (pinnedComment && !scheduledPublishTime) {
    try {
      const commentRes = await axios.post(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/${videoId}/comments`,
        { message: pinnedComment, access_token: pageAccessToken },
        { timeout: 30000 }
      );
      commentId = commentRes.data?.id || null;
    } catch (cErr) {
      commentError = formatAxiosError(cErr);
    }
  }

  return {
    ok: true,
    videoId,
    postUrl: `https://www.facebook.com/reel/${videoId}`,
    state: finishPayload.video_state,
    commentId,
    commentError,
  };
}

async function uploadTikTokInboxDraft({
  filePath,
  fileSize,
  accountId = 'ptd3_main',
  accessToken = '',
  refreshToken = '',
  checkStatus = true,
  _retried = false,
}) {
  if (!accessToken) {
    if (!_retried && refreshToken && TIKTOK_CLIENT_KEY && TIKTOK_CLIENT_SECRET) {
      const fresh = await refreshTikTokAccessTokenForAccount(accountId, refreshToken);
      return uploadTikTokInboxDraft({ filePath, fileSize, accountId, accessToken: fresh, refreshToken, checkStatus, _retried: true });
    }
    throw new Error(`Chưa kết nối TikTok cho kênh ${accountId}.`);
  }

  const MAX_SINGLE_CHUNK = 64 * 1024 * 1024;
  const chunkSize = fileSize <= MAX_SINGLE_CHUNK ? fileSize : 10 * 1024 * 1024;
  const totalChunkCount = Math.ceil(fileSize / chunkSize);

  let initRes;
  try {
    initRes = await axios.post(
      'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/',
      { source_info: { source: 'FILE_UPLOAD', video_size: fileSize, chunk_size: chunkSize, total_chunk_count: totalChunkCount } },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' }, timeout: 30000 }
    );
  } catch (err) {
    const code = err?.response?.data?.error?.code;
    const status = err?.response?.status;
    if (!_retried && (status === 401 || code === 'access_token_invalid') && refreshToken) {
      const fresh = await refreshTikTokAccessTokenForAccount(accountId, refreshToken);
      return uploadTikTokInboxDraft({ filePath, fileSize, accountId, accessToken: fresh, refreshToken, checkStatus, _retried: true });
    }
    throw err;
  }

  const initError = initRes.data?.error;
  if (initError && initError.code && initError.code !== 'ok') {
    if (!_retried && initError.code === 'access_token_invalid' && refreshToken) {
      const fresh = await refreshTikTokAccessTokenForAccount(accountId, refreshToken);
      return uploadTikTokInboxDraft({ filePath, fileSize, accountId, accessToken: fresh, refreshToken, checkStatus, _retried: true });
    }
    throw new Error(`TikTok init lỗi [${initError.code}]: ${initError.message || ''}`.trim());
  }

  const { publish_id: publishId, upload_url: uploadUrl } = initRes.data?.data || {};
  if (!publishId || !uploadUrl) throw new Error(`Không nhận được publish_id/upload_url từ TikTok: ${JSON.stringify(initRes.data)}`);

  const fd = fs.openSync(filePath, 'r');
  try {
    for (let i = 0; i < totalChunkCount; i++) {
      const start = i * chunkSize;
      const end = Math.min(start + chunkSize, fileSize) - 1;
      const len = end - start + 1;
      const buffer = Buffer.alloc(len);
      fs.readSync(fd, buffer, 0, len, start);
      await axios.put(uploadUrl, buffer, {
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(len), 'Content-Range': `bytes ${start}-${end}/${fileSize}` },
        maxBodyLength: Infinity, maxContentLength: Infinity, timeout: 180000,
      });
    }
  } finally {
    fs.closeSync(fd);
  }

  let status = 'PROCESSING_UPLOAD';
  let statusError = null;
  if (checkStatus) {
    try {
      const statusRes = await axios.post(
        'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
        { publish_id: publishId },
        { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' }, timeout: 30000 }
      );
      status = statusRes.data?.data?.status || status;
      if (statusRes.data?.data?.fail_reason) statusError = statusRes.data.data.fail_reason;
    } catch (sErr) {
      statusError = formatAxiosError(sErr);
    }
  }

  return { ok: true, via: 'direct_tiktok', publishId, status, statusError, note: 'Đã đẩy vào Hộp thư TikTok.' };
}

async function uploadTikTokDirectPost({
  filePath,
  fileSize,
  caption = '',
  privacyLevel = TIKTOK_PRIVACY_LEVEL,
  accountId = 'ptd3_main',
  accessToken = '',
  refreshToken = '',
  checkStatus = true,
  _retried = false,
}) {
  if (!accessToken) {
    if (!_retried && refreshToken && TIKTOK_CLIENT_KEY && TIKTOK_CLIENT_SECRET) {
      const fresh = await refreshTikTokAccessTokenForAccount(accountId, refreshToken);
      return uploadTikTokDirectPost({ filePath, fileSize, caption, privacyLevel, accountId, accessToken: fresh, refreshToken, checkStatus, _retried: true });
    }
    throw new Error(`Chưa kết nối TikTok cho kênh ${accountId}.`);
  }

  const MAX_SINGLE_CHUNK = 64 * 1024 * 1024;
  const chunkSize = fileSize <= MAX_SINGLE_CHUNK ? fileSize : 10 * 1024 * 1024;
  const totalChunkCount = Math.ceil(fileSize / chunkSize);
  const safeTitle = String(caption || '').trim().slice(0, 2200);

  let initRes;
  try {
    initRes = await axios.post(
      'https://open.tiktokapis.com/v2/post/publish/video/init/',
      {
        post_info: { title: safeTitle, privacy_level: privacyLevel || 'SELF_ONLY', disable_duet: false, disable_comment: false, disable_stitch: false },
        source_info: { source: 'FILE_UPLOAD', video_size: fileSize, chunk_size: chunkSize, total_chunk_count: totalChunkCount },
      },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' }, timeout: 30000 }
    );
  } catch (err) {
    const code = err?.response?.data?.error?.code;
    const status = err?.response?.status;
    if (!_retried && (status === 401 || code === 'access_token_invalid') && refreshToken) {
      const fresh = await refreshTikTokAccessTokenForAccount(accountId, refreshToken);
      return uploadTikTokDirectPost({ filePath, fileSize, caption, privacyLevel, accountId, accessToken: fresh, refreshToken, checkStatus, _retried: true });
    }
    throw err;
  }

  const initError = initRes.data?.error;
  if (initError && initError.code && initError.code !== 'ok') {
    if (!_retried && initError.code === 'access_token_invalid' && refreshToken) {
      const fresh = await refreshTikTokAccessTokenForAccount(accountId, refreshToken);
      return uploadTikTokDirectPost({ filePath, fileSize, caption, privacyLevel, accountId, accessToken: fresh, refreshToken, checkStatus, _retried: true });
    }
    throw new Error(`TikTok direct init lỗi [${initError.code}]: ${initError.message || ''}`.trim());
  }

  const { publish_id: publishId, upload_url: uploadUrl } = initRes.data?.data || {};
  if (!publishId || !uploadUrl) throw new Error(`Không nhận được publish_id/upload_url từ TikTok: ${JSON.stringify(initRes.data)}`);

  const fd = fs.openSync(filePath, 'r');
  try {
    for (let i = 0; i < totalChunkCount; i++) {
      const start = i * chunkSize;
      const end = Math.min(start + chunkSize, fileSize) - 1;
      const len = end - start + 1;
      const buffer = Buffer.alloc(len);
      fs.readSync(fd, buffer, 0, len, start);
      await axios.put(uploadUrl, buffer, {
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(len), 'Content-Range': `bytes ${start}-${end}/${fileSize}` },
        maxBodyLength: Infinity, maxContentLength: Infinity, timeout: 180000,
      });
    }
  } finally {
    fs.closeSync(fd);
  }

  let status = 'PROCESSING_UPLOAD';
  let statusError = null;
  if (checkStatus) {
    try {
      const statusRes = await axios.post(
        'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
        { publish_id: publishId },
        { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' }, timeout: 30000 }
      );
      status = statusRes.data?.data?.status || status;
      if (statusRes.data?.data?.fail_reason) statusError = statusRes.data.data.fail_reason;
    } catch (sErr) {
      statusError = formatAxiosError(sErr);
    }
  }

  return { ok: true, via: 'direct_tiktok', mode: 'direct', privacyLevel: privacyLevel || 'SELF_ONLY', publishId, status, statusError };
}

async function refreshYouTubeAccessToken(refreshToken) {
  if (!YOUTUBE_CLIENT_ID || !YOUTUBE_CLIENT_SECRET) {
    throw new Error('Thiếu YOUTUBE_CLIENT_ID hoặc YOUTUBE_CLIENT_SECRET trên Render.');
  }
  if (!refreshToken) {
    throw new Error('Kênh chưa kết nối YouTube (thiếu youtubeRefreshToken).');
  }
  const params = new URLSearchParams({
    client_id: YOUTUBE_CLIENT_ID,
    client_secret: YOUTUBE_CLIENT_SECRET,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  const res = await axios.post('https://oauth2.googleapis.com/token', params.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 30000,
  });
  const accessToken = res.data && res.data.access_token;
  if (!accessToken) throw new Error('Google không trả về access_token cho YouTube.');
  return accessToken;
}

async function uploadYouTubeShorts({
  filePath,
  fileSize,
  title,
  description = '',
  privacyStatus = 'private',
  refreshToken = '',
}) {
  const accessToken = await refreshYouTubeAccessToken(refreshToken);
  const safePrivacy = ['public', 'unlisted', 'private'].includes(String(privacyStatus || '').toLowerCase())
    ? String(privacyStatus).toLowerCase()
    : 'private';

  let cleanTitle = String(title || 'Video HEAD Xe Máy Phú Tài Đức 3').trim();
  if (!/#shorts/i.test(cleanTitle) && cleanTitle.length <= 92) {
    cleanTitle = `${cleanTitle} #Shorts`;
  }
  if (cleanTitle.length > 100) cleanTitle = cleanTitle.slice(0, 97) + '...';

  let cleanDesc = String(description || cleanTitle).trim();
  if (!/#shorts/i.test(cleanDesc)) {
    cleanDesc = `${cleanDesc}\n\n#Shorts #PhuTaiDuc #HondaHaTinh`;
  }

  const initRes = await axios.post(
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      snippet: {
        title: cleanTitle,
        description: cleanDesc,
        categoryId: '2',
        defaultLanguage: 'vi',
      },
      status: {
        privacyStatus: safePrivacy,
        selfDeclaredMadeForKids: false,
      },
    },
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': 'video/mp4',
        'X-Upload-Content-Length': String(fileSize),
      },
      timeout: 30000,
    }
  );

  const uploadUrl = initRes.headers && (initRes.headers.location || initRes.headers.Location);
  if (!uploadUrl) {
    throw new Error('YouTube không trả về upload URL (resumable session).');
  }

  const uploadRes = await axios.put(uploadUrl, fs.createReadStream(filePath), {
    headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': String(fileSize),
    },
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
    timeout: 180000,
  });

  const videoId = uploadRes.data && uploadRes.data.id;
  if (!videoId) {
    throw new Error('YouTube upload xong nhưng không nhận được videoId.');
  }
  return {
    ok: true,
    videoId,
    privacyStatus: safePrivacy,
    postUrl: `https://youtube.com/shorts/${videoId}`,
    studioUrl: `https://studio.youtube.com/video/${videoId}/edit`,
  };
}

async function sendTelegramNotification(text, botToken = TELEGRAM_BOT_TOKEN, chatId = TELEGRAM_CHAT_ID) {
  if (!botToken || !chatId) return { sent: false };
  await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, { chat_id: chatId, text, disable_web_page_preview: true }, { timeout: 15000 });
  return { sent: true };
}

async function publishApprovedVideo(job) {
  const {
    jobId,
    accountId,
    account_id,
    channelConfig = null,
    title = 'Video không tiêu đề',
    driveFileId,
    fbCaption = '',
    pinnedComment = '',
    tiktokCaption = '',
    scheduledPublishTime = null,
    channels = { facebook: true, tiktok: true, youtube: false },
  } = job || {};

  const resolvedAccountId = String(account_id || accountId || 'ptd3_main').trim() || 'ptd3_main';
  const chCfg = resolveChannelConfig(resolvedAccountId, channelConfig);
  const lockKey = jobId || driveFileId;
  if (!lockKey) throw new Error('Cần truyền jobId hoặc driveFileId.');
  if (inFlightJobs.has(lockKey)) {
    return { ok: false, skipped: true, reason: `Job ${lockKey} đang được xử lý, bỏ qua để tránh đăng trùng.` };
  }

  inFlightJobs.add(lockKey);
  const tempPath = path.join(os.tmpdir(), `ptd_autoflow_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`);

  const result = {
    jobId: lockKey,
    accountId: resolvedAccountId,
    title,
    drive: null,
    facebook: { attempted: Boolean(channels.facebook), ok: false },
    tiktok: { attempted: Boolean(channels.tiktok), ok: false },
    youtube: { attempted: Boolean(channels.youtube), ok: false },
  };

  try {
    const downloaded = await downloadFromGoogleDrive(driveFileId, tempPath);
    result.drive = { fileId: downloaded.fileId, fileSizeMB: Number((downloaded.fileSize / (1024 * 1024)).toFixed(2)) };

    const tasks = [];
    if (channels.facebook) {
      tasks.push(
        uploadFacebookReel({
          filePath: downloaded.filePath,
          fileSize: downloaded.fileSize,
          caption: fbCaption,
          pinnedComment,
          scheduledPublishTime,
          pageId: chCfg.fbPageId,
          pageAccessToken: chCfg.fbPageAccessToken,
        })
          .then((fbRes) => { result.facebook = { attempted: true, ...fbRes }; })
          .catch((fbErr) => { result.facebook = { attempted: true, ok: false, error: formatAxiosError(fbErr) }; })
      );
    }

    if (channels.tiktok) {
      const useBuffer = Boolean(BUFFER_API_KEY && chCfg.bufferTikTokChannelId);
      const ttTask = useBuffer
        ? publishTikTokViaBuffer({
            filePath: downloaded.filePath,
            fileSize: downloaded.fileSize,
            caption: tiktokCaption || fbCaption || title,
            scheduledPublishTime,
            channelId: chCfg.bufferTikTokChannelId,
            jobId: lockKey,
          })
        : (chCfg.tiktokPublishMode === 'direct'
            ? uploadTikTokDirectPost({
                filePath: downloaded.filePath,
                fileSize: downloaded.fileSize,
                caption: tiktokCaption || fbCaption || title,
                privacyLevel: chCfg.tiktokPrivacyLevel,
                accountId: resolvedAccountId,
                accessToken: chCfg.tiktokAccessToken,
                refreshToken: chCfg.tiktokRefreshToken,
              })
            : uploadTikTokInboxDraft({
                filePath: downloaded.filePath,
                fileSize: downloaded.fileSize,
                accountId: resolvedAccountId,
                accessToken: chCfg.tiktokAccessToken,
                refreshToken: chCfg.tiktokRefreshToken,
              }));

      tasks.push(
        ttTask
          .then((ttRes) => { result.tiktok = { attempted: true, ...ttRes }; })
          .catch((ttErr) => { result.tiktok = { attempted: true, ok: false, error: formatAxiosError(ttErr) }; })
      );
    }

    if (channels.youtube) {
      tasks.push(
        uploadYouTubeShorts({
          filePath: downloaded.filePath,
          fileSize: downloaded.fileSize,
          title: title || tiktokCaption || fbCaption,
          description: fbCaption || tiktokCaption || title,
          privacyStatus: chCfg.youtubePrivacyLevel,
          refreshToken: chCfg.youtubeRefreshToken,
        })
          .then((ytRes) => { result.youtube = { attempted: true, ...ytRes }; })
          .catch((ytErr) => { result.youtube = { attempted: true, ok: false, error: formatAxiosError(ytErr) }; })
      );
    }

    await Promise.all(tasks);

    const lines = [
      `📢 Kết quả đăng bài: ${title}`,
      `🗂 Mã bài: ${lockKey} | Kênh: ${chCfg.name} (${resolvedAccountId}) | Dung lượng: ${result.drive.fileSizeMB} MB`,
      '',
    ];
    if (result.facebook.attempted) {
      if (result.facebook.ok) {
        lines.push(`✅ Facebook Reels (${result.facebook.state}): ${result.facebook.postUrl}`);
        if (result.facebook.commentId) lines.push(`   ↳ Đã đăng bình luận đầu tiên (ID: ${result.facebook.commentId})`);
        else if (result.facebook.commentError) lines.push(`   ↳ Lưu ý: bình luận lỗi (${result.facebook.commentError})`);
      } else {
        lines.push(`❌ Facebook Reels lỗi: ${result.facebook.error}`);
      }
    }
    if (result.tiktok.attempted) {
      if (result.tiktok.ok) {
        if (result.tiktok.via === 'buffer') {
          const modeLabel = result.tiktok.mode === 'scheduled' ? `Hẹn lịch (${result.tiktok.dueAt})` : 'Đăng ngay';
          lines.push(`✅ TikTok qua Buffer (${modeLabel} · ${result.tiktok.status})`);
          lines.push(`   ↳ Buffer post_id: ${result.tiktok.publishId}`);
        } else {
          const ttLabel = result.tiktok.mode === 'direct'
            ? `TikTok Direct Post (${result.tiktok.privacyLevel})`
            : 'TikTok Inbox Draft: Đã đẩy vào Hộp thư';
          lines.push(`✅ ${ttLabel} (${result.tiktok.status})`);
          lines.push(`   ↳ publish_id: ${result.tiktok.publishId}`);
        }
      } else {
        lines.push(`❌ TikTok lỗi: ${result.tiktok.error}`);
      }
    }

    if (result.youtube.attempted) {
      if (result.youtube.ok) {
        const ytPriv = result.youtube.privacyStatus === 'public' ? 'Công khai' : (result.youtube.privacyStatus === 'unlisted' ? 'Không công khai' : 'Riêng tư');
        lines.push(`✅ YouTube Shorts (${ytPriv}): ${result.youtube.postUrl}`);
      } else {
        lines.push(`❌ YouTube Shorts lỗi: ${result.youtube.error}`);
      }
    }

    try { await sendTelegramNotification(lines.join('\n')); } catch (tgErr) { console.error('[Telegram]', formatAxiosError(tgErr)); }
    return result;
  } catch (driveErr) {
    const errMsg = formatAxiosError(driveErr);
    result.error = errMsg;
    try { await sendTelegramNotification(`❌ Lỗi tải video Drive\nTiêu đề: ${title}\nMã bài: ${lockKey}\nChi tiết: ${errMsg}`); } catch (_) {}
    return result;
  } finally {
    inFlightJobs.delete(lockKey);
    if (fs.existsSync(tempPath)) { try { fs.unlinkSync(tempPath); } catch (_) {} }
  }
}

module.exports = {
  resolveChannelConfig,
  extractDriveFileId,
  downloadFromGoogleDrive,
  uploadFacebookReel,
  publishTikTokViaBuffer,
  uploadTikTokInboxDraft,
  uploadTikTokDirectPost,
  sendTelegramNotification,
  refreshYouTubeAccessToken,
  uploadYouTubeShorts,
  publishApprovedVideo,
};