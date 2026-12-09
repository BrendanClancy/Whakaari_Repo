# Whakaari local app

Copy .env.example to .env.contact to configure database and outgoing email.
This source includes public-safe page templates. The family albums and
personal trustee details belong in the private local copy.

Requires Node.js 24 or later, local MySQL on port 3306, and internet
access to install the mysql2 driver. The whakaari database and the
users and email_verification_tokens tables must already exist.

1. As your MySQL administrator, open create-app-user.sql in your MySQL
   editor. Run the first statement on its own and retain the randomly
   generated password from its result grid. Then run both GRANT statements.
   If the account already exists, use its existing password and run only
   the GRANT statements.
2. Open PowerShell in this extracted folder and run .\start.ps1.
   Paste the generated MySQL password when prompted. Leave this window open.
3. Visit http://127.0.0.1:8787 and click Register. Use a dummy email
   such as whaanau-test@example.invalid and a throwaway password.
4. Sign in before verification to issue a fresh link without granting access.
5. Open Test inbox, click the verification link and confirm. Sign in
   again with the same test credentials. You should land on the Whakaari homepage. Member access shows your name.
   Try the same confirmation link again if you saved it. It should be refused.
6. Click Sign out. Stop the test server with Ctrl+C in PowerShell.

The account is retained in your local MySQL database. The test inbox
and sessions are held in memory and clear when the server stops.
After restarting, sign in to an unverified account to get a fresh link. Use a fresh dummy address
for each new registration test. The inbox simulates delivery, so no
messages are sent to real email addresses.

This is a loopback-only test. GitHub Pages does not run this server.
Keep local MySQL credentials and private records off the public GitHub site.

## MySQL public key

The app first looks for mysql-server-public.pem beside server.mjs, then
for the standard MySQL 26.10 public key file under ProgramData. If it
cannot read either file, run this in your existing MySQL admin connection:

    SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key';

Copy only the Value cell, including the BEGIN and END PUBLIC KEY lines,
to a new plain-text mysql-server-public.pem file beside server.mjs.
Keep the line breaks. Use the public key for this local MySQL server,
never its private key. Restart with .\start.ps1 and use the same
whakaari_app password.

If the MySQL CLI accepts the password but the masked PowerShell prompt
appears to drop characters, copy just the password and run:

    .\start.ps1 -PasswordFromClipboard

This reads the copied text without the masked prompt. Clear the clipboard
after startup. The password is passed to Node through standard input.



## Contact email

The signed-in Contact page can send through Gmail or Hotmail to
the configured site administrator. Create a Google app password for Whakaari with
2-Step Verification enabled, then put it in the local .env.contact
file next to server.mjs:

    WHAKAARI_GMAIL_EMAIL=your_gmail_address
    WHAKAARI_GMAIL_APP_PASSWORD=your_google_app_password

Restart through start.ps1. The first launch installs Nodemailer alongside
the existing MySQL driver. Keep .env.contact off GitHub. Replies go to
the submitter's account address. The sign-up inbox remains simulated.

To skip the MySQL password prompt, add MYSQL_USER_PASSWORD to the same
local .env.contact file and run .\start.ps1 without arguments. If the
password contains a #, enclose it in matching quotes in the file so Node
does not treat part of the password as a comment. Keep the file local.



### XAMPP database

The local .env.contact selects the migrated MariaDB database with
MYSQL_PORT=3307 and MYSQL_XAMPP_PASSWORD. Start XAMPP's MySQL module
before running start.ps1. To use the original MySQL database again,
set MYSQL_PORT=3306 and restart. MYSQL_USER_PASSWORD is the original
server credential. Keep both passwords in the local file.

### Hotmail outgoing mail

WHAKAARI_EMAIL_SERVER defaults to HOTMAIL. Set it to GMAIL to use
the existing Gmail setup. Set the recipient with WHAKAARI_CONTACT_RECIPIENT.

In Microsoft Entra, register an app that supports personal Microsoft
accounts, and enable Allow public client flows in Authentication.
Grant delegated Office 365 Exchange Online SMTP.Send permission.
Copy the application (client) ID.

Set these values locally in .env.contact:

    WHAKAARI_EMAIL_SERVER=HOTMAIL
    WHAKAARI_HOTMAIL_EMAIL=your_hotmail_address
    WHAKAARI_HOTMAIL_CLIENT_ID=your_application_client_id

From this folder, run:

    node --env-file=.env.contact authorize-hotmail.mjs

Complete the Microsoft sign-in with the sender account. The helper
saves the refresh token locally without printing it. Restart with
start.ps1. Keep .env.contact out of any archive or shared repository.
