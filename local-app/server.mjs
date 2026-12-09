import http from 'node:http';
import { readFileSync } from 'node:fs';
import { argon2, createHash, createPublicKey, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import mysql from 'mysql2/promise';
import { configureContactMail } from './contact-mail.mjs';

const origin = 'http://127.0.0.1:8787';
const siteDirectory = new URL('./site/', import.meta.url);
const { from: contactFrom, mailer: contactMailer, provider: contactProvider } = configureContactMail();
const contactRecipient = process.env.WHAKAARI_CONTACT_RECIPIENT?.trim();
delete process.env.WHAKAARI_GMAIL_APP_PASSWORD;
delete process.env.WHAKAARI_HOTMAIL_REFRESH_TOKEN;
const dbPort = Number(process.env.MYSQL_PORT || '3306');
if (!Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65535) throw new Error('MYSQL_PORT must be a valid port.');
const useXampp = dbPort === 3307;
const savedDbPassword = useXampp ? process.env.MYSQL_XAMPP_PASSWORD : process.env.MYSQL_USER_PASSWORD;
const dbPassword = process.argv.includes('--password-stdin')
  ? Buffer.from(readFileSync(0, 'ascii').trim(), 'base64').toString('utf8')
  : (savedDbPassword ?? process.env.WHAKAARI_DB_PASSWORD);
delete process.env.MYSQL_USER_PASSWORD;
delete process.env.MYSQL_XAMPP_PASSWORD;
delete process.env.WHAKAARI_DB_PASSWORD;
if (!dbPassword) throw new Error('Start the server with start.ps1 and provide the MySQL password.');

const keyPaths = [
  new URL('./mysql-server-public.pem', import.meta.url),
  'C:/ProgramData/MySQL/MySQL Server 26.10/Data/public_key.pem',
];
let serverPublicKey;
for (const keyPath of useXampp ? [] : keyPaths) {
  let pem;
  try {
    pem = readFileSync(keyPath, 'utf8').trim();
  } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) continue;
    throw error;
  }
  if (!pem.startsWith('-----BEGIN PUBLIC KEY-----') || !pem.endsWith('-----END PUBLIC KEY-----') ||
      createPublicKey(pem).asymmetricKeyType !== 'rsa') {
    throw new Error('mysql-server-public.pem must contain the MySQL RSA public key.');
  }
  serverPublicKey = pem;
  break;
}
if (!useXampp && !serverPublicKey) {
  throw new Error('MySQL public key unavailable. Save the key from your MySQL editor as mysql-server-public.pem next to server.mjs. See README.md.');
}

const pool = mysql.createPool({
  host: '127.0.0.1', port: dbPort, user: 'whakaari_app', password: dbPassword,
  database: 'whakaari', connectTimeout: 4000, connectionLimit: 4, serverPublicKey,
});
const argon = promisify(argon2);
const hashPassword = (password, salt) => argon('argon2id', {
  message: Buffer.from(password), nonce: salt, parallelism: 1,
  memory: 19456, passes: 2, tagLength: 32,
});
const digest = token => createHash('sha256').update(token).digest();
const secret = () => randomBytes(32).toString('base64url');
const escape = value => String(value).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const sessions = new Map();
const csrfCookieName = 'whakaari_csrf';
const inbox = [];
let busy = false;

function render(res, title, body, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  });
  const securedBody = body.replace(/<form\b[^>]*>/g, form =>
    form + '<input type="hidden" name="csrf" value="'+res.csrfToken+'">');
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Whakaari</title>
<style>
body{margin:0;min-height:100vh;background:#e8ca91 url('/background.webp') center top/cover no-repeat;color:#faf2e4;color-scheme:dark;font:1rem/1.6 system-ui}
main{box-sizing:border-box;width:min(calc(100% - 2rem),38rem);margin:clamp(1rem,5vw,4rem) auto;padding:clamp(1rem,6vw,3rem);background:#100e0b;border-radius:.65rem;border:1px solid #796347}
h1{font-family:Georgia}a{color:#f1c675}label{display:block;margin-block:.8rem}
input,button{box-sizing:border-box;padding:.65rem;font:inherit;border-radius:.3rem}
input{display:block;width:100%;border:1px solid #9c8565}input,button{background:#201b15;color:#faf2e4}button{border:1px solid #f1c675;font-weight:700}
:focus-visible{outline:3px solid #f1c675;outline-offset:3px}
</style>
<main><nav aria-label="Test navigation"><a href="/">Sign in</a> · <a href="/register">Register</a> · <a href="/inbox">Test inbox</a></nav>
<h1>${title}</h1>${securedBody}</main></html>`);
}

function fields(register) {
  return `${register ? '<label>Name <input name="name" autocomplete="name" maxlength="120" required></label>' : ''}
<label>Email <input type="email" name="email" autocomplete="username" maxlength="254" required></label>
<label>Password <input type="password" name="password" autocomplete="${register?'new-password':'current-password'}" ${register?'minlength="15"':''} maxlength="128" required></label>`;
}

async function readForm(req, maxBytes = 4096) {
  let bytes = 0;
  const parts = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw Object.assign(new Error('Form too large'), { status: 413 });
    parts.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(parts).toString('utf8'));
}

async function transaction(run) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await run(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

function sessionId(req) {
  return (req.headers.cookie ?? '').match(/(?:^|;\s*)whakaari_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
}

function redirect(res, location = '/') {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

const sitePageNames = new Set([
  'index.html', 'about.html', 'news.html', 'contact.html', 'trustee.html', 'whakapapa.html',
  'whanau-gallery.html',
]);
const siteAssetTypes = new Map([
  ['style.css', 'text/css; charset=utf-8'],
  ['background.webp', 'image/webp'],
  ['logo.png', 'image/png'],
  ['logo1.png', 'image/png'],
]);

function contactForm(res, session, { name = session.name, subject = '', message = '', error = '' } = {}) {
  const notice = session.contactSent
    ? '<p role="status">Your message was submitted to the site administrator for review.</p>'
    : '';
  session.contactSent = false;
  const availability = contactMailer && contactRecipient
    ? ''
    : '<p>Email delivery is currently unavailable.</p>';
  return notice + availability + (error ? '<p role="alert">'+escape(error)+'</p>' : '') +
    '<form class="contact-form" method="post" action="/contact">'+
    '<input type="hidden" name="csrf" value="'+res.csrfToken+'">'+
    '<label for="contact-name">Name</label><input id="contact-name" name="name" autocomplete="name" maxlength="120" required value="'+escape(name)+'">'+
    '<label for="contact-subject">Subject</label><input id="contact-subject" name="subject" maxlength="120" required value="'+escape(subject)+'">'+
    '<label for="contact-message">Message</label><textarea id="contact-message" name="message" rows="5" maxlength="2000" required>'+escape(message)+'</textarea>'+
    '<button class="button" type="submit">Send for review</button></form>';
}

function serveSitePage(res, file, session, contactFeedback) {
  const assetType = siteAssetTypes.get(file);
  if (!assetType && !sitePageNames.has(file)) return render(res, 'Page unavailable', '', 404);
  if (file !== 'background.webp' && (!session || session.expires <= Date.now())) return redirect(res);

  let content = readFileSync(new URL(file, siteDirectory));
  if (file === 'index.html') {
    const account = '<p>Signed in as '+escape(session.name)+'.</p>'+
      '<form method="post" action="/logout"><input type="hidden" name="csrf" value="'+res.csrfToken+'">'+
      '<button class="button" type="submit">Sign out</button></form>';
    content = content.toString('utf8').replace('<!-- signed-in account -->',()=>account);
  }
  if (file === 'contact.html') {
    content = content.toString('utf8').replace('<!-- contact form -->', () => contactForm(res, session, contactFeedback));
  }
  res.writeHead(contactFeedback?.status ?? 200, {
    'Content-Type': assetType ?? 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  });
  res.end(content);
}

async function handle(req, res) {
  if (req.headers.host !== '127.0.0.1:8787') return render(res, 'Invalid host', '', 400);
  const csrfCookie = (req.headers.cookie ?? '').match(/(?:^|;\s*)whakaari_csrf=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
  res.csrfToken = csrfCookie ?? secret();
  if (!csrfCookie && req.method === 'GET') {
    res.setHeader('Set-Cookie', csrfCookieName+'='+res.csrfToken+'; Path=/; HttpOnly; SameSite=Strict');
  }
  const url = new URL(req.url, origin);
  if (req.method === 'GET') {
    const session = sessions.get(sessionId(req));
    if (url.pathname === '/background.webp') return serveSitePage(res, 'background.webp', session);
    if (url.pathname.startsWith('/site/')) return serveSitePage(res, url.pathname.slice(6), session);
    if (url.pathname === '/') {
      if (session?.expires > Date.now()) return redirect(res, '/site/index.html');
      return render(res, 'Sign in', '<form method="post" action="/login">'+fields(false)+'<button>Sign in</button></form>');
    }
    if (url.pathname === '/register') return render(res, 'Create a test account', '<p>Use a test email and a password you do not use elsewhere.</p><form method="post">'+fields(true)+'<button>Register</button></form>');
    if (url.pathname === '/inbox') {
      const messages = inbox.filter(message => message.expires > Date.now());
      if (!messages.length) return render(res, 'Test inbox', '<p>No verification links are waiting. <a href="/register">Register</a> or <a href="/">sign in with your unverified account</a> to get a link.</p>');
      const links = messages.map(message => '<li><a href="/verify?token='+message.token+'">Verify '+escape(message.email)+'</a></li>').join('');
      return render(res, 'Test inbox', '<p>Open a link below, then choose Confirm verification.</p><ul>'+links+'</ul>');
    }
    if (url.pathname === '/verify') {
      const token = url.searchParams.get('token') ?? '';
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return render(res, 'Invalid verification link', '', 400);
      return render(res, 'Verify email', `<form method="post" action="/verify"><input type="hidden" name="token" value="${token}"><button>Confirm verification</button></form>`);
    }
  }
  if (req.method !== 'POST') return render(res, 'Page unavailable', '', 404);
  const suppliedOrigin = req.headers.origin;
  if ((suppliedOrigin && suppliedOrigin !== 'null' && suppliedOrigin !== origin) || !/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    return render(res, 'Request rejected', '', 403);
  }
  if (busy) return render(res, 'Try again shortly', '', 429);
  busy = true;
  try {
    const form = await readForm(req, url.pathname === '/contact' ? 32768 : 4096);
    const csrf = form.get('csrf') ?? '';
    if (!csrfCookie || !/^[A-Za-z0-9_-]{43}$/.test(csrf) ||
        !timingSafeEqual(Buffer.from(csrf), Buffer.from(csrfCookie))) {
      return render(res, 'Please reopen the form', '<p><a href="/">Open a fresh sign-in form</a> or <a href="/register">open registration</a> and try again.</p>', 403);
    }
    if (url.pathname === '/contact') {
      const session = sessions.get(sessionId(req));
      if (!session || session.expires <= Date.now()) return redirect(res);
      const name = (form.get('name') ?? '').trim();
      const subject = (form.get('subject') ?? '').trim();
      const message = (form.get('message') ?? '').trim();
      const fail = (status, error) => serveSitePage(res, 'contact.html', session, { name, subject, message, status, error });
      if (!name || name.length > 120 || !subject || subject.length > 120 ||
          /[\r\n]/.test(name + subject) || !message || message.length > 2000) {
        return fail(400, 'Enter your name, a subject, and a message within the field limits.');
      }
      if (!contactMailer || !contactRecipient) return fail(503, 'Your message was not sent because email delivery is unavailable.');
      if (Date.now() - (session.lastContactAt ?? 0) < 60000) {
        return fail(429, 'Please wait at least a minute between messages.');
      }
      try {
        const receipt = await contactMailer.sendMail({
          from: { name: 'Whakaari', address: contactFrom },
          to: contactRecipient,
          replyTo: session.email,
          subject: '[Whakaari contact] '+subject,
          text: 'Name: '+name+'\nReply email: '+session.email+'\n\n'+message,
        });
        if (!receipt.accepted?.includes(contactRecipient)) throw new Error('Mail server did not accept the recipient');
      } catch {
        return fail(502, 'Email delivery could not be confirmed. Your message is still here if you need to retry.');
      }
      session.lastContactAt = Date.now();
      session.contactSent = true;
      return redirect(res, '/site/contact.html');
    }

    if (url.pathname === '/logout') {
      sessions.delete(sessionId(req));
      res.setHeader('Set-Cookie', 'whakaari_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
      return redirect(res);
    }
    if (url.pathname === '/verify') {
      const token = form.get('token') ?? '';
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return render(res, 'Invalid verification link', '', 400);
      const verified = await transaction(async conn => {
        const [[row]] = await conn.execute('SELECT user_id FROM email_verification_tokens WHERE token_hash = ? AND expires_at > CURRENT_TIMESTAMP FOR UPDATE', [digest(token)]);
        if (!row) return false;
        await conn.execute('UPDATE users SET email_verified_at = CURRENT_TIMESTAMP WHERE id = ?', [row.user_id]);
        await conn.execute('DELETE FROM email_verification_tokens WHERE user_id = ?', [row.user_id]);
        return true;
      });
      if (!verified) return render(res, 'Link expired or already used', '', 400);
      const index = inbox.findIndex(m => m.token === token);
      if (index >= 0) inbox.splice(index, 1);
      return render(res, 'Email verified', '<p><a href="/">Sign in to your test account</a>.</p>');
    }
    if (!['/register','/login'].includes(url.pathname)) return render(res, 'Page unavailable', '', 404);

    const email = (form.get('email') ?? '').trim();
    const emailKey = Buffer.from(email.toLowerCase(), 'ascii');
    const password = form.get('password') ?? '';
    if (email.length > 254 || !/^[\x21-\x3f\x41-\x7e]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email) || password.length < 1 || password.length > 128) {
      return render(res, 'Check your details', '<p>Enter a valid test email and password.</p>', 400);
    }
    if (url.pathname === '/register') {
      const name = (form.get('name') ?? '').trim();
      if (!name || name.length > 120 || password.length < 15) return render(res, 'Check your details', '<p>Enter your name and a password of at least 15 characters.</p>', 400);
      const salt = randomBytes(16);
      const hash = await hashPassword(password, salt);
      const stored = '$argon2id$v=19$m=19456,t=2,p=1$'+salt.toString('base64').replace(/=+$/,'')+'$'+hash.toString('base64').replace(/=+$/,'');
      const token = secret();
      try {
        await transaction(async conn => {
          await conn.execute('INSERT INTO users (display_name,email,email_key,password_hash) VALUES (?,?,?,?)', [name,email,emailKey,stored]);
          await conn.execute('INSERT INTO email_verification_tokens (user_id,token_hash,expires_at) VALUES (LAST_INSERT_ID(),?,CURRENT_TIMESTAMP + INTERVAL 30 MINUTE)', [digest(token)]);
        });
        inbox.unshift({ email, token, expires: Date.now()+1800000 });
        inbox.splice(50);
      } catch (err) { if (err.code !== 'ER_DUP_ENTRY') throw err; }
      return render(res, 'Check the test inbox', '<p>If this address could be registered, its verification link is in the <a href="/inbox">test inbox</a>.</p>');
    }

    const [[user]] = await pool.execute('SELECT id,email,display_name,password_hash,email_verified_at FROM users WHERE email_key = ?', [emailKey]);
    const fields = user?.password_hash.match(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/);
    const candidate = await hashPassword(password, fields ? Buffer.from(fields[1],'base64') : Buffer.alloc(16));
    if (!fields || !timingSafeEqual(candidate, Buffer.from(fields[2],'base64'))) {
      return render(res, 'Sign-in unsuccessful', '<p>Check your email and password.</p>', 401);
    }

    if (!user.email_verified_at) {
      const token = secret();
      const issued = await transaction(async conn => {
        await conn.execute('SELECT user_id FROM email_verification_tokens WHERE user_id = ? FOR UPDATE', [user.id]);
        const [[current]] = await conn.execute('SELECT email,email_verified_at FROM users WHERE id = ? FOR UPDATE', [user.id]);
        if (!current || current.email_verified_at || current.email !== user.email) return false;
        await conn.execute('DELETE FROM email_verification_tokens WHERE user_id = ?', [user.id]);
        await conn.execute('INSERT INTO email_verification_tokens (user_id,token_hash,expires_at) VALUES (?,?,CURRENT_TIMESTAMP + INTERVAL 30 MINUTE)', [user.id,digest(token)]);
        return true;
      });
      if (!issued) return render(res, 'Try signing in again', '<p><a href="/">Return to sign in</a>.</p>', 409);
      const index = inbox.findIndex(message => message.email.toLowerCase() === user.email.toLowerCase());
      if (index >= 0) inbox.splice(index, 1);
      inbox.unshift({ email: user.email, token, expires: Date.now() + 1800000 });
      inbox.splice(50);
      return render(res, 'Verify your email first', '<p>A fresh link is waiting in the <a href="/inbox">test inbox</a>.</p>');
    }

    sessions.delete(sessionId(req));
    const id = secret();
    sessions.set(id, { name:user.display_name, email:user.email, expires:Date.now()+1800000 });
    res.setHeader('Set-Cookie', 'whakaari_session='+id+'; Path=/; HttpOnly; SameSite=Strict; Max-Age=1800');
    return redirect(res, '/site/index.html');
  } finally {
    busy = false;
  }
}

setInterval(() => {
  for (const [id, session] of sessions) if (session.expires <= Date.now()) sessions.delete(id);
}, 60000).unref();

try {
  await pool.query('SELECT id FROM users LIMIT 0');
  await pool.query('SELECT user_id FROM email_verification_tokens LIMIT 0');
} catch (error) {
  console.error('MySQL startup check failed:', error.code ?? 'connection error');
  await pool.end();
  process.exit(1);
}

http.createServer((req, res) => {
  handle(req, res).catch(error => {
    if (!error.status) console.error('Local test request failed:', error.code ?? 'internal error');
    if (!res.headersSent) render(res, error.status === 413 ? 'Form too large' : 'Request failed', '', error.status ?? 500);
    else res.end();
  });
}).listen(8787, '127.0.0.1', () => { console.log('Whakaari local sign-in: '+origin); console.log('Contact mail: '+contactProvider+(contactMailer && contactRecipient ? ' configured' : ' awaiting configuration')); });
