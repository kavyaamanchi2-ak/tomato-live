# Architecture
```mermaid
flowchart LR
  Client --> API --> Store[(In-memory store)]
  API --> Queue --> Worker[Dispatch worker] --> Store
  Rider -->|ping 5s| API --> Grid[Geo grid]
  API -->|SSE| Customer
```
Data: users(role, location, capacity, active orders), orders(status, paid, rider, total), offers(order, rider, state, expiry), idempotency keys, webhook event ids.

Double assignment: one pending offer per order; pending offers count against capacity; accept has no await, so it runs atomically in Node's single thread.

Late accept: offer expiry is checked at accept time and returns 409.

Scaling location writes: each ping moves a rider between ~1 km grid cells (O(1)). At scale, use Redis GEO.

Trade-offs: memory store means data is lost on restart and only one instance can run. Next: Postgres with row locks, Redis, a durable queue.
