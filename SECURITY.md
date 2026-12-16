# Security and reporting

This repository contains an unreleased engineering checkpoint. No version is qualified for production or internet exposure.

## Local trust boundary

The worker inherits the launching account's access. Use a trusted client, disposable files and a private state directory. The console URL contains a temporary secret in its fragment. Never post the URL, even in a screenshot. Close the console process when finished. Keep local listeners off public networks.

The broker currently accepts a local, same-identity, unelevated client. It does not provide remote authentication or a cross-account desktop bridge. The peer adapter requires an ordered stream and a local enrollment credential from its trusted parent. It checks the enrolled certificates, installation IDs and reciprocal link admission over TLS 1.3 before processing peer traffic. Keep enrollment credentials private and supply them through the adapter's inherited control channel. Treat state databases, change previews, rollback copies and operation receipts as sensitive.

## Reporting a concern

Use GitHub's private vulnerability reporting option under **Security** if it is available. Otherwise use a private channel agreed with the maintainer. If no private channel is available, request one without posting the vulnerability details. Do not put sensitive reproduction steps or live credentials in a public issue.

Include the affected commit, OS and runtime versions, expected and observed behavior, likely impact and a minimal reproduction using synthetic data. If a real credential was exposed, revoke or rotate it promptly. Removing a file from the latest commit does not erase earlier copies.
