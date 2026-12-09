import nodemailer from 'nodemailer';

export const microsoftEndpoint = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
export const smtpScope = 'https://outlook.office.com/SMTP.Send offline_access';

export async function microsoftRequest(path, fields) {
  const response = await fetch(microsoftEndpoint + path, {
    method: 'POST',
    body: new URLSearchParams(fields),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json();
  if (!response.ok && !result.error) throw new Error('Microsoft authorization request failed.');
  return result;
}

export function configureContactMail(env = process.env, transport = nodemailer.createTransport, request = microsoftRequest) {
  const provider = (env.WHAKAARI_EMAIL_SERVER || 'HOTMAIL').trim().toUpperCase();
  const timeouts = { connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000 };
  if (provider === 'GMAIL') {
    const from = env.WHAKAARI_GMAIL_EMAIL?.trim();
    const pass = env.WHAKAARI_GMAIL_APP_PASSWORD?.replace(/\s/g, '');
    const mailer = from && pass ? transport({
      ...timeouts, host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: from, pass },
    }) : null;
    return { from, mailer, provider };
  }
  if (provider !== 'HOTMAIL') throw new Error('Set WHAKAARI_EMAIL_SERVER to HOTMAIL or GMAIL.');

  const from = env.WHAKAARI_HOTMAIL_EMAIL?.trim();
  const clientId = env.WHAKAARI_HOTMAIL_CLIENT_ID?.trim();
  let refreshToken = env.WHAKAARI_HOTMAIL_REFRESH_TOKEN?.trim();
  if (!from || !clientId || !refreshToken) return { from, mailer: null, provider };

  const smtp = transport({
    ...timeouts, host: 'smtp-mail.outlook.com', port: 587, secure: false, requireTLS: true,
    auth: { type: 'OAuth2', user: from },
  });
  smtp.set('oauth2_provision_cb', (user, renew, callback) => {
    request('/token', {
      client_id: clientId, grant_type: 'refresh_token', refresh_token: refreshToken, scope: smtpScope,
    }).then(result => {
      if (!result.access_token) return callback(new Error('Microsoft authorization expired or failed. Reauthorize Hotmail.'));
      refreshToken = result.refresh_token || refreshToken;
      callback(null, result.access_token, Date.now() + Number(result.expires_in || 3600) * 1000);
    }, () => callback(new Error('Could not reach the Microsoft authorization service.')));
  });
  return { from, mailer: smtp, provider };
}
