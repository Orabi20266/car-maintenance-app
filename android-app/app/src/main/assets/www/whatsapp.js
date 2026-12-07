(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.WhatsAppDelivery = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function normalizePhoneForWhatsApp(phone) {
    let digits = String(phone || '').replace(/[^\d]/g, '');
    if (digits.startsWith('00')) digits = digits.slice(2);
    if (digits.startsWith('05') && digits.length === 10) digits = `966${digits.slice(1)}`;
    return digits;
  }

  function buildWhatsAppUrl(phone, message) {
    const normalized = normalizePhoneForWhatsApp(phone);
    if (!normalized) return null;
    return `https://wa.me/${normalized}?text=${encodeURIComponent(message || '')}`;
  }

  function formatDaysLeftArabic(daysLeft) {
    if (daysLeft === 0) return 'اليوم';
    if (daysLeft === 1) return 'غداً (يوم واحد)';
    if (daysLeft === 2) return 'يومين';
    if (daysLeft === 7) return 'أسبوع واحد (7 أيام)';
    if (daysLeft > 2 && daysLeft <= 10) return `${daysLeft} أيام`;
    if (daysLeft > 10) return `${daysLeft} يوماً`;
    const overdue = Math.abs(daysLeft);
    if (overdue === 1) return 'متأخر بيوم واحد';
    if (overdue === 2) return 'متأخر بيومين';
    if (overdue <= 10) return `متأخر بـ ${overdue} أيام`;
    return `متأخر بـ ${overdue} يوماً`;
  }

  function replacementsFor(item, settings) {
    const carInfo = [item.make, item.model, item.year].filter(Boolean).join(' ');
    return {
      '{customer_name}': item.customer_name || '',
      '{car_info}': carInfo,
      '{plate_number}': item.plate_number || '',
      '{next_date}': item.next_maintenance_date || '',
      '{next_type}': item.next_maintenance_type || 'صيانة دورية',
      '{days_left}': item.days_left !== undefined ? String(item.days_left) : '',
      '{days_left_label}':
        item.days_left_label !== undefined && item.days_left_label !== ''
          ? item.days_left_label
          : item.days_left !== undefined
            ? formatDaysLeftArabic(item.days_left)
            : '',
      '{workshop_name}': settings.workshop_name || '',
      '{workshop_phone}': settings.workshop_phone || '',
    };
  }

  function applyTokens(text, item, settings) {
    const replacements = replacementsFor(item, settings);
    let out = String(text || '');
    for (const [token, value] of Object.entries(replacements)) {
      out = out.split(token).join(value);
    }
    return out;
  }

  function parseTemplateParams(settings, item) {
    const raw =
      settings.whatsapp_cloud_template_params ||
      '{customer_name}\n{car_info} - {plate_number}\n{next_date}\n{days_left_label}';
    return String(raw)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => applyTokens(line, item, settings));
  }

  function buildCloudRequest(settings, item, message, phone) {
    const version = settings.whatsapp_cloud_api_version || 'v21.0';
    const phoneNumberId = String(settings.whatsapp_cloud_phone_number_id || '').trim();
    const token = String(settings.whatsapp_cloud_access_token || '').trim();
    const templateName = String(settings.whatsapp_cloud_template_name || '').trim();
    const language = String(settings.whatsapp_cloud_template_lang || 'ar').trim() || 'ar';
    const to = normalizePhoneForWhatsApp(phone);

    if (!phoneNumberId || !token) {
      return { error: 'رقم الهاتف (Phone Number ID) أو Access Token غير مكتمل في الإعدادات' };
    }

    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
    };

    if (templateName) {
      const params = parseTemplateParams(settings, item);
      payload.type = 'template';
      payload.template = {
        name: templateName,
        language: { code: language },
      };
      if (params.length > 0) {
        payload.template.components = [
          {
            type: 'body',
            parameters: params.map((text) => ({ type: 'text', text })),
          },
        ];
      }
    } else {
      payload.type = 'text';
      payload.text = { preview_url: false, body: message };
    }

    return {
      url: `https://graph.facebook.com/${version}/${phoneNumberId}/messages`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      payload,
      to,
      provider: 'whatsapp_cloud',
    };
  }

  function buildGatewayRequest(settings, item, message, phone) {
    const provider = String(settings.whatsapp_gateway_provider || 'ultramsg').toLowerCase();
    const token = String(settings.whatsapp_gateway_token || '').trim();
    const instance = String(settings.whatsapp_gateway_instance || '').trim();
    const customUrl = String(settings.whatsapp_gateway_url || '').trim();
    const to = normalizePhoneForWhatsApp(phone);

    if (!to) return { error: 'رقم هاتف الزبون غير صالح للإرسال عبر واتساب' };

    if (provider === 'greenapi') {
      if (!instance || !token) {
        return { error: 'بيانات Green API غير مكتملة (Instance ID و Token)' };
      }
      return {
        url: `https://api.green-api.com/waInstance${encodeURIComponent(instance)}/sendMessage/${encodeURIComponent(token)}`,
        headers: { 'Content-Type': 'application/json' },
        payload: { chatId: `${to}@c.us`, message },
        to,
        provider,
      };
    }

    if (provider === 'whapi') {
      if (!token) return { error: 'مفتاح Whapi Token غير مكتمل في الإعدادات' };
      return {
        url: customUrl || 'https://gate.whapi.cloud/messages/text',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        payload: { to, body: message },
        to,
        provider,
      };
    }

    if (provider === 'generic') {
      if (!customUrl) return { error: 'رابط بوابة الواتساب (URL) غير محدد في الإعدادات' };
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      return {
        url: customUrl,
        headers,
        payload: { to, message, body: message },
        to,
        provider,
      };
    }

    // Default: UltraMsg
    if (!instance || !token) {
      return { error: 'بيانات UltraMsg غير مكتملة (Instance ID و Token)' };
    }
    return {
      url: `https://api.ultramsg.com/${encodeURIComponent(instance)}/messages/chat`,
      headers: { 'Content-Type': 'application/json' },
      payload: { token, to, body: message },
      to,
      provider: 'ultramsg',
    };
  }

  function extractErrorDetail(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.error) {
        if (typeof parsed.error === 'string') return parsed.error;
        if (parsed.error.message) return parsed.error.message;
      }
      if (parsed && parsed.message) return String(parsed.message);
    } catch {
      // not JSON
    }
    return raw;
  }

  async function sendWhatsApp({ settings, item, message, phone, fetchImpl = null }) {
    const mode = settings.delivery_mode;
    const normalized = normalizePhoneForWhatsApp(phone);

    if (!['whatsapp_cloud', 'whatsapp_gateway'].includes(mode)) {
      return {
        ok: false,
        status: 'failed',
        channel: 'whatsapp',
        recipient: normalized || String(phone || ''),
        error: 'وضع إرسال واتساب التلقائي غير محدد في الإعدادات',
      };
    }

    if (!normalized) {
      return {
        ok: false,
        status: 'failed',
        channel: 'whatsapp',
        recipient: '',
        error: 'لا يوجد رقم هاتف صالح مسجل لهذا الزبون',
      };
    }

    const request =
      mode === 'whatsapp_cloud'
        ? buildCloudRequest(settings, item, message, phone)
        : buildGatewayRequest(settings, item, message, phone);

    if (request.error) {
      return {
        ok: false,
        status: 'failed',
        channel: 'whatsapp',
        recipient: normalized,
        error: request.error,
      };
    }

    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
    if (typeof doFetch !== 'function') {
      return {
        ok: false,
        status: 'failed',
        channel: 'whatsapp',
        recipient: normalized,
        error: 'الاتصال بالإنترنت غير متاح على هذا الجهاز',
      };
    }

    try {
      const res = await doFetch(request.url, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify(request.payload),
      });
      const text = typeof res.text === 'function' ? await res.text() : '';

      let gatewayReportedFailure = false;
      try {
        const parsed = JSON.parse(text);
        if (parsed && (parsed.sent === false || parsed.sent === 'false')) {
          gatewayReportedFailure = true;
        }
      } catch {
        // response is not JSON
      }

      if (!res.ok || gatewayReportedFailure) {
        const detail = extractErrorDetail(text) || 'بدون تفاصيل';
        return {
          ok: false,
          status: 'failed',
          channel: 'whatsapp',
          recipient: normalized,
          error: `فشل إرسال واتساب (HTTP ${res.status}): ${String(detail).slice(0, 300)}`,
        };
      }

      return {
        ok: true,
        status: 'sent',
        channel: 'whatsapp',
        recipient: normalized,
        error: '',
        provider: request.provider,
      };
    } catch (err) {
      return {
        ok: false,
        status: 'failed',
        channel: 'whatsapp',
        recipient: normalized,
        error: err && err.message ? err.message : 'تعذر الاتصال بخدمة واتساب',
      };
    }
  }

  return {
    normalizePhoneForWhatsApp,
    buildWhatsAppUrl,
    formatDaysLeftArabic,
    applyTokens,
    parseTemplateParams,
    buildCloudRequest,
    buildGatewayRequest,
    sendWhatsApp,
  };
});
