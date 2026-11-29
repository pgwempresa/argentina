# Deploy — tulibrito.tech (VPS Hostinger 187.53.96.146)

O site roda em Docker em `/opt/tulibrito`, atrás do Caddy do Nexo Juros (`/root/nexo/Caddyfile`).

Atualizar depois de um `git push`:

```bash
ssh -i ~/.ssh/nexo_vps -o IdentitiesOnly=yes root@187.53.96.146 \
  'cd /opt/tulibrito && git pull --ff-only && docker compose up -d --build'
```

- Segredos: só em `/opt/tulibrito/.env` (chmod 600), nunca no Git. Modelo em `.env.example`.
- Pedidos: volume Docker `tulibrito_dados` (`/app/data/pedidos.json`).
- Logs: `docker compose -f /opt/tulibrito/docker-compose.yml logs -f --tail 100`
- Caddy: bloco `tulibrito.tech` no `/root/nexo/Caddyfile`. Antes de recarregar:
  `docker exec nexo-caddy-1 caddy validate --config /etc/caddy/Caddyfile` e depois
  `docker exec nexo-caddy-1 caddy reload --config /etc/caddy/Caddyfile`. Nunca `compose up` no /root/nexo por causa disto.
- Webhooks: Stripe → `https://tulibrito.tech/webhooks/stripe`; XPag → automático (`/webhooks/xpag`).
