// STREAM's server on Netlify: every request under /stream/api/ is answered by stream-api/handler.js.
import { handle } from "../../stream-api/handler.js";

export default (request) => handle(request);

export const config = { path: "/stream/api/*" };
