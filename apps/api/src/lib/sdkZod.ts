import { createRequire } from "node:module";

const applicationRequire = createRequire(__filename);
const sdkRequire = createRequire(applicationRequire.resolve("@modelcontextprotocol/sdk/server/mcp.js"));
const zodModule = sdkRequire("zod") as { z?: any } & Record<string, any>;

export const z = zodModule.z ?? zodModule;
