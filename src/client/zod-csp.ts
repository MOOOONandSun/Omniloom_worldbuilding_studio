import { z } from 'zod'

// Disable Zod v4's `new Function('')` JIT probe so strict production CSP
// (`script-src 'self'`) emits zero `securitypolicyviolation` events.
z.config({ jitless: true })
