# TLS certificate expiring

Runbook ID: KST-RB-104

## When to use

A certificate monitor reports less than seven days to expiry, or clients see TLS errors.

## Steps

1. List expiring certificates with `kestrelctl certs expiring --days 7`.
2. Renew each certificate with `kestrelctl certs renew --domain <domain>`.
3. Verify the new chain from outside the network with an SSL checker.
4. Reload edge proxies so they pick up the renewed certificate.
5. Record why automatic renewal did not run.

## Escalation

Page the edge team if renewal fails or a certificate has already expired.
