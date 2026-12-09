import { readFile, appendFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { microsoftRequest, smtpScope } from './contact-mail.mjs';

const config = new URL('./.env.contact', import.meta.url);
async function authorize() {
  const clientId = process.env.WHAKAARI_HOTMAIL_CLIENT_ID?.trim();
  const from = process.env.WHAKAARI_HOTMAIL_EMAIL?.trim();
  if (!clientId || !from) throw new Error('Set WHAKAARI_HOTMAIL_CLIENT_ID and WHAKAARI_HOTMAIL_EMAIL in .env.contact first.');
  const device = await microsoftRequest('/devicecode', { client_id: clientId, scope: smtpScope });
  if (!device.device_code || !device.user_code || !device.expires_in) {
    throw new Error('Microsoft could not start authorization. Check the client ID and public client settings.');
  }
  console.log('Open https://microsoft.com/devicelogin and enter code '+device.user_code);
  console.log('Sign in with '+from+' and approve permission to send mail.');
  const stopAt = Date.now() + Number(device.expires_in) * 1000;
  let interval = Number(device.interval || 5);
  while (Date.now() + interval * 1000 < stopAt) {
    await delay(interval * 1000);
    const result = await microsoftRequest('/token', {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId, device_code: device.device_code,
    });
    if (result.refresh_token) {
      if (!/^[A-Za-z0-9._~+\/=-]+$/.test(result.refresh_token)) throw new Error('Unexpected token format.');
      const row = 'WHAKAARI_HOTMAIL_REFRESH_TOKEN='+result.refresh_token;
      const original = await readFile(config,'utf8');
      const setting = /^[ \t]*WHAKAARI_HOTMAIL_REFRESH_TOKEN[ \t]*=.*$/m;
      if (setting.test(original)) await writeFile(config, original.replace(setting,()=>row), 'utf8');
      else await appendFile(config,'\n'+row+'\n','utf8');
      console.log('Hotmail authorization saved locally. Restart Whakaari to use it.');
      return;
    }
    if (result.error === 'authorization_pending') continue;
    if (result.error === 'slow_down') { interval += 5; continue; }
    throw new Error('Microsoft authorization failed or was declined.');
  }
  throw new Error('The authorization code expired. Run this command again.');
}
authorize().catch(error=>{ console.error(error.message); process.exitCode=1; });
