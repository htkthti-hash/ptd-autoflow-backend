/**
 * aiReplyService.js — AI tự trả lời comment/inbox Fanpage bằng Gemini API
 * và tự động chuyển khách hỏi trả góp / giá / SĐT / TikTok về Telegram Bot.
 *
 * Biến môi trường cần có trên Render:
 *   - GEMINI_API_KEY         (dùng chung key Gemini đã tạo ở AI Studio)
 *   - FB_PAGE_ID             (đã có)
 *   - FB_PAGE_ACCESS_TOKEN   (đã có — cần thêm quyền pages_messaging để trả lời inbox)
 *   - FB_VERIFY_TOKEN        (tự đặt 1 chuỗi tùy ý, ví dụ: ptd_verify_2026 — khớp ô Verify Token trên Meta)
 *   - TELEGRAM_BOT_TOKEN     (đã có)
 *   - TELEGRAM_CHAT_ID       (đã có)
 *
 * Ghi chú tùy chọn trên Render:
 *   - PTD_STORE_INFO         (địa chỉ / giờ mở cửa / hotline cụ thể của HEAD Xe Máy Phú Tài Đức 3)
 *   - AI_AUTO_REPLY_ENABLED  ("true" để bật trả lời thật, "false" nếu chỉ muốn nhận báo Telegram)
 */

const axios = require('axios');

const GRAPH_VERSION = 'v27.0';
const processedIds = new Set();
let cachedGeminiModel = null;

function rememberId(id) {
  if (!id) return false;
  if (processedIds.has(id)) return false;
  processedIds.add(id);
  if (processedIds.size > 500) {
    const first = processedIds.values().next().value;
    processedIds.delete(first);
  }
  return true;
}

function isHotLeadByKeyword(text) {
  const s = String(text || '').toLowerCase();
  const patterns = [
    /trả\s*góp|tra\s*gop|góp\b|lãi\s*suất|lai\s*suat/,
    /trả\s*trước|tra\s*truoc|duyệt\s*hồ\s*sơ|cccd/,
    /giá\s*lăn\s*bánh|bao\s*nhiêu\s*tiền|báo\s*giá|giá\s*xe|bảng\s*tính/,
    /đặt\s*cọc|giữ\s*xe|chốt\s*xe|mua\s*luôn/,
    /tiktok|tik\s*tok/,
    /0\d{8,10}/, // khách để lại số điện thoại
  ];
  return patterns.some((re) => re.test(s));
}

function sanitizeModelName(name) {
  return String(name || '')
    .trim()
    .replace(/^models\//i, '')
    .replace(/[^a-zA-Z0-9._-]/g, '');
}

function scoreModel(name) {
  let score = 0;
  if (/flash/i.test(name)) score += 100;
  if (/flash-lite/i.test(name)) score += 20;
  if (/gemini/i.test(name)) score += 50;
  if (/^gemini-3/i.test(name)) score += 40;
  else if (/^gemini-2\.5/i.test(name)) score += 30;
  else if (/^gemini-2\.0/i.test(name)) score += 10;
  if (/preview|exp/i.test(name)) score -= 5;
  if (/pro/i.test(name) && !/flash/i.test(name)) score += 15;
  if (/thinking|image|audio|live|robotics|computer-use|vision|bisect/i.test(name)) score -= 80;
  return score;
}

async function callGemini(apiKey, modelName, prompt) {
  const clean = sanitizeModelName(modelName);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(clean)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  return axios.post(
    url,
    {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.4,
        responseMimeType: 'application/json',
      },
    },
    { timeout: 30000, validateStatus: () => true }
  );
}

async function generateAiReply(userMessage, sourceType) {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const keywordLead = isHotLeadByKeyword(userMessage);

  // Nếu chưa cấu hình GEMINI_API_KEY thì vẫn bắt được khách nóng để báo Telegram
  if (!apiKey) {
    return {
      reply: keywordLead
        ? 'Dạ em cảm ơn anh/chị đã quan tâm! Em đã chuyển ngay thông tin để tư vấn viên Phú Tài Đức báo chi tiết cho mình sớm nhất ạ.'
        : 'Dạ em cảm ơn anh/chị đã nhắn tin cho HEAD Xe Máy Phú Tài Đức 3! Tư vấn viên sẽ phản hồi anh/chị ngay ạ.',
      needsHuman: true,
      reason: keywordLead ? 'Khách hỏi trả góp/giá/SĐT/TikTok (chưa cấu hình GEMINI_API_KEY)' : 'Chưa cấu hình GEMINI_API_KEY',
    };
  }

  const storeInfo = String(
    process.env.PTD_STORE_INFO ||
      'HEAD Xe Máy Phú Tài Đức 3 tại Hà Tĩnh. Tư vấn bán hàng, trả góp, bảo dưỡng và thay nhớt chính hãng Honda.'
  ).trim();

  const prompt = [
    'Bạn là trợ lý tư vấn khách hàng của HEAD Xe Máy Phú Tài Đức 3 tại Hà Tĩnh.',
    `Kênh khách nhắn: ${sourceType === 'comment' ? 'Bình luận công khai trên bài/Reel Facebook' : 'Tin nhắn riêng Messenger'}.`,
    `Thông tin cửa hàng được xác minh: ${storeInfo}`,
    '',
    'Quy tắc bắt buộc:',
    '- Viết đầy đủ "Phú Tài Đức", KHÔNG viết tắt "PTĐ".',
    '- Xưng hô lễ phép "em" - "anh/chị", giọng tự nhiên, ngắn gọn 1–3 câu.',
    '- TUYỆT ĐỐI KHÔNG tự bịa giá xe, tiền trả góp, lãi suất, hay chương trình khuyến mãi.',
    '- Không dùng các cụm "Đừng vội...", "không mất tiền công", "số lượng quà có hạn".',
    '- Nếu khách hỏi TRẢ GÓP, GIÁ LĂN BÁNH, KHUYẾN MÃI, ĐẶT LỊCH CỤ THỂ, ĐỂ LẠI SĐT, hoặc nhắc đến TIKTOK => đặt "needsHuman": true và trả lời ngắn hẹn tư vấn viên hỗ trợ ngay.',
    '- Nếu là câu hỏi lặp lại đơn giản (chào hỏi, xin địa chỉ/số điện thoại/giờ mở cửa, hỏi dịch vụ bảo dưỡng/thay nhớt chung chung) => trả lời gọn gàng và đặt "needsHuman": false.',
    '',
    `Nội dung khách gửi: """${String(userMessage || '').trim()}"""`,
    '',
    'Trả về DUY NHẤT JSON hợp lệ gồm 3 khóa:',
    '- "reply": câu trả lời gửi khách',
    '- "needsHuman": true hoặc false',
    '- "reason": lý do ngắn gọn (vd: "Hỏi trả góp", "Hỏi địa chỉ", "Để lại SĐT")',
  ].join('\n');

  let activeModel = cachedGeminiModel || String(process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
  let res = null;
  try {
    res = await callGemini(apiKey, activeModel, prompt);
  } catch (err) {
    console.warn(`[GEMINI] Lỗi gọi model ${activeModel}: ${err.message}`);
    res = { status: 504, data: {} };
  }

  if (res.status === 404 || res.status === 400 || res.status >= 500) {
    cachedGeminiModel = null;
    try {
      const listUrl = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
      const listRes = await axios.get(listUrl, { timeout: 10000, validateStatus: () => true });
      if (listRes.status === 200 && Array.isArray(listRes.data?.models)) {
        const candidates = listRes.data.models
          .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
          .map((m) => sanitizeModelName(m.name))
          .filter((n) => n && n !== activeModel && !/embedding|tts|imagen|veo|aqa|robotics|computer-use|vision|bisect/i.test(n))
          .sort((a, b) => scoreModel(b) - scoreModel(a));

        for (const candidate of candidates.slice(0, 6)) {
          try {
            res = await callGemini(apiKey, candidate, prompt);
            if (res.status >= 200 && res.status < 300) {
              cachedGeminiModel = candidate;
              activeModel = candidate;
              console.log(`[GEMINI] Đã chọn model hoạt động: ${candidate}`);
              break;
            }
          } catch (err) {
            console.warn(`[GEMINI] Lỗi thử model ${candidate}: ${err.message}`);
          }
        }
      }
    } catch (err) {
      console.warn('[GEMINI] Lỗi lấy danh sách model:', err.message);
    }
  }

  if (res.status < 200 || res.status >= 300) {
    return {
      reply: 'Dạ em cảm ơn anh/chị đã quan tâm! Tư vấn viên Phú Tài Đức sẽ kiểm tra và phản hồi mình ngay ạ.',
      needsHuman: true,
      reason: `Gemini HTTP ${res.status}`,
    };
  }

  try {
    const raw = res.data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const cleaned = String(raw).trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
    const parsed = JSON.parse(cleaned);
    const needsHuman = Boolean(parsed.needsHuman) || keywordLead;
    return {
      reply: String(parsed.reply || '').trim() || 'Dạ em đã chuyển thông tin cho tư vấn viên Phú Tài Đức hỗ trợ anh/chị ngay ạ!',
      needsHuman,
      reason: String(parsed.reason || (keywordLead ? 'Khách hỏi trả góp/giá/SĐT' : 'AI trả lời tự động')).trim(),
    };
  } catch (_) {
    return {
      reply: 'Dạ em cảm ơn anh/chị đã nhắn tin! Tư vấn viên Phú Tài Đức sẽ phản hồi mình sớm nhất ạ.',
      needsHuman: true,
      reason: 'Lỗi đọc JSON từ Gemini',
    };
  }
}

async function sendTelegramAlert(text) {
  const botToken = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!botToken || !chatId) {
    console.warn('[TELEGRAM] Thiếu TELEGRAM_BOT_TOKEN hoặc TELEGRAM_CHAT_ID.');
    return;
  }
  try {
    await axios.post(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      { chat_id: chatId, text, disable_web_page_preview: true },
      { timeout: 10000 }
    );
    console.log('[TELEGRAM] Đã gửi cảnh báo khách nóng thành công.');
  } catch (err) {
    console.error('Lỗi gửi Telegram:', err.message);
  }
}

async function replyMessenger(recipientId, text) {
  const token = String(process.env.FB_PAGE_ACCESS_TOKEN || '').trim();
  if (!token || !recipientId || !text) return false;
  try {
    const res = await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/me/messages`,
      {
        recipient: { id: recipientId },
        message: { text },
      },
      {
        params: { access_token: token },
        timeout: 12000,
        validateStatus: () => true,
      }
    );
    if (res.status >= 200 && res.status < 300) {
      console.log('[FB REPLY] Đã gửi trả lời OK tới:', recipientId);
      return true;
    }
    console.error('Lỗi reply Messenger:', res.status, JSON.stringify(res.data).slice(0, 200));
    return false;
  } catch (err) {
    console.error('Lỗi reply Messenger:', err.message);
    return false;
  }
}

async function replyComment(commentId, text) {
  const token = String(process.env.FB_PAGE_ACCESS_TOKEN || '').trim();
  if (!token || !commentId || !text) return false;
  try {
    const res = await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(commentId)}/comments`,
      { message: text },
      {
        params: { access_token: token },
        timeout: 12000,
        validateStatus: () => true,
      }
    );
    if (res.status >= 200 && res.status < 300) {
      console.log('[FB COMMENT REPLY] Đã trả lời bình luận OK:', commentId);
      return true;
    }
    console.error('Lỗi reply Comment:', res.status, JSON.stringify(res.data).slice(0, 200));
    return false;
  } catch (err) {
    console.error('Lỗi reply Comment:', err.message);
    return false;
  }
}

async function handleIncomingItem({ sourceType, eventId, senderId, senderName, text, commentId }) {
  const pageId = String(process.env.FB_PAGE_ID || '').trim();
  if (!text || !String(text).trim()) return;
  if (pageId && senderId === pageId) return; // bỏ qua tin/bình luận do chính Page gửi
  if (!rememberId(eventId)) return;           // chống trùng khi Meta gửi lại webhook

  const ai = await generateAiReply(text, sourceType);
  console.log(`[AI] ${sourceType} từ ${senderId || 'N/A'}: "${String(text).slice(0, 80)}" => needsHuman=${ai.needsHuman} (${ai.reason})`);
  const autoReplyEnabled = String(process.env.AI_AUTO_REPLY_ENABLED || 'true').toLowerCase() !== 'false';
  let replied = false;

  if (autoReplyEnabled) {
    if (sourceType === 'messenger') {
      replied = await replyMessenger(senderId, ai.reply);
    } else if (sourceType === 'comment') {
      replied = await replyComment(commentId, ai.reply);
    }
  }

  // Luôn báo Telegram khi khách cần người thật xử lý (trả góp, giá, SĐT, TikTok...)
  if (ai.needsHuman) {
    const channelLabel = sourceType === 'comment' ? '💬 Bình luận Fanpage' : '📩 Inbox Messenger';
    const alertMsg = [
      `🔥 KHÁCH CẦN TƯ VẤN (${ai.reason})`,
      `Kênh: ${channelLabel}`,
      senderName ? `Khách: ${senderName}` : `ID khách: ${senderId || 'N/A'}`,
      `Nội dung: "${text}"`,
      replied ? `🤖 AI đã hẹn trước: "${ai.reply}"` : '⚠️ Chưa tự trả lời (cần bạn vào Page rep ngay).',
    ].join('\n');
    await sendTelegramAlert(alertMsg);
  }
}

async function handleMetaWebhookPayload(body) {
  if (!body || body.object !== 'page' || !Array.isArray(body.entry)) {
    return { handled: 0 };
  }

  let handled = 0;
  for (const entry of body.entry) {
    // 1. Tin nhắn riêng Messenger
    if (Array.isArray(entry.messaging)) {
      for (const evt of entry.messaging) {
        if (evt?.message?.is_echo) continue;
        const text = evt?.message?.text;
        const senderId = evt?.sender?.id;
        const eventId = evt?.message?.mid || `msg_${senderId}_${evt?.timestamp || Date.now()}`;
        if (text && senderId) {
          handled += 1;
          await handleIncomingItem({
            sourceType: 'messenger',
            eventId,
            senderId,
            senderName: '',
            text,
          });
        }
      }
    }

    // 2. Bình luận trên bài viết / Reel Fanpage
    if (Array.isArray(entry.changes)) {
      for (const ch of entry.changes) {
        if (ch?.field !== 'feed') continue;
        const v = ch.value || {};
        if (v.item !== 'comment' || v.verb !== 'add') continue;
        const senderId = v.from?.id || '';
        const senderName = v.from?.name || '';
        const commentId = v.comment_id || '';
        const text = v.message || '';
        if (text && commentId) {
          handled += 1;
          await handleIncomingItem({
            sourceType: 'comment',
            eventId: `cmt_${commentId}`,
            senderId,
            senderName,
            text,
            commentId,
          });
        }
      }
    }
  }

  return { handled };
}

module.exports = {
  handleMetaWebhookPayload,
  generateAiReply,
};