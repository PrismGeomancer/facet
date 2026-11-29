// Node globals the SDK expects in the browser
import { Buffer } from "buffer";
export { Buffer };
export const process = { env: { NODE_ENV: "production" }, browser: true, version: "", versions: {}, nextTick: (f, ...a) => queueMicrotask(() => f(...a)) };
