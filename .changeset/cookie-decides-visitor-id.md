---
"host-kit": patch
---

Telemetry no longer restores the visitor id from `localStorage`: the `bilko_vid` cookie alone decides it, so clearing cookies gives a fresh id. The `localStorage` copy is still written.
