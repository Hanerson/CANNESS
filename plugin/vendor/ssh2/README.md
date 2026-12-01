# Vendored ssh2 1.17.0

Pure JavaScript SSH2 client from [mscdex/ssh2](https://github.com/mscdex/ssh2) (MIT).
This copy drops `scripts.install` and the optional native packages `cpu-features` and `nan`.
The optional `sshcrypto` binding is not included; `lib/protocol/crypto.js` falls back to Node crypto and `poly1305.js`.
Registry dependencies `asn1` and `bcrypt-pbkdf` have no install scripts.
