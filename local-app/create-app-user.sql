CREATE USER 'whakaari_app'@'localhost' IDENTIFIED BY RANDOM PASSWORD;
GRANT SELECT, INSERT, UPDATE ON whakaari.users TO 'whakaari_app'@'localhost';
GRANT SELECT, INSERT, DELETE ON whakaari.email_verification_tokens TO 'whakaari_app'@'localhost';
