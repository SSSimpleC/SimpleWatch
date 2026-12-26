import { z } from "zod";

// The web client disallows dynamic code. Opt out before constructing the
// first object schema, so even Zod's caught Function probe respects the CSP.
// Node's API and worker keep their normal validation configuration.
if (typeof window !== "undefined") z.config({ jitless: true });

export { z };
