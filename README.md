# Tomato Live
Food dispatch backend. Node 18+, no dependencies.

Run: `ENABLE_EVAL=true node server.js`, then `node test.js`. Variables: see `.env.example` (set them in the shell or host).

Test logins: admin@test.com (password = ADMIN_PASSWORD). Others: POST /api/auth/register {email, password, role, lat, lng}.

OpenAPI: /docs. Tracking: SSE at /api/orders/:id/track (Bearer header or ?token=).

## Feature status
- Done: M1-M6, idempotent orders, capacity and replay checks
- Partial: M7 is rule-based over order data (no LLM); G1 covers capacity and repeated accept
- Not done: G2 simulator, bonus, persistent database

## AI usage log
Code and docs drafted with Claude (Anthropic). Add your own changes and checks here.
