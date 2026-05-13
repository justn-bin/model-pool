import http from "node:http";
import { startGatewayServer } from "./server/http.js";

export { createGatewayServer, startGatewayServer } from "./server/http.js";
export type { GatewayServerOptions, StartGatewayServerOptions } from "./server/http.js";

export function createScaffoldServer() {
  return http.createServer((_, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      name: "model-pool",
      status: "gateway-ready",
    }));
  });
}

export async function startScaffoldServer(options: { readonly port: number }) {
  return startGatewayServer({ port: options.port });
}
