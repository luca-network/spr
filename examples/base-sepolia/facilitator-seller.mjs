// A test seller that settles on Base Sepolia through the public facilitator at https://x402.org/facilitator.
// The payer needs test USDC. The facilitator submits the transaction and pays the gas. This facilitator is for
// testnets. See README.md in this folder.
//
//   PAY_TO=0xYourReceivingAddress node examples/base-sepolia/facilitator-seller.mjs
//   SELLER_URL=http://127.0.0.1:4021/weather VERIFY_ON_CHAIN=1 node examples/base-sepolia/pay.mjs
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { HTTPFacilitatorClient, x402HTTPResourceServer, x402ResourceServer } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";

const FACILITATOR_URL = process.env.FACILITATOR_URL ?? "https://x402.org/facilitator";
const NETWORK = "eip155:84532";
const PRICE = process.env.PRICE ?? "$0.01";

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}

function adapterFor(req, url) {
  return {
    getHeader: (name) => {
      const value = req.headers[name.toLowerCase()];
      return Array.isArray(value) ? value.join(", ") : value;
    },
    getMethod: () => req.method ?? "GET",
    getPath: () => url.pathname,
    getUrl: () => url.href,
    getAcceptHeader: () => req.headers.accept ?? "",
    getUserAgent: () => req.headers["user-agent"] ?? "",
  };
}

function send(res, instructions) {
  const headers = {};
  for (const [key, value] of Object.entries(instructions.headers ?? {})) headers[key] = Array.isArray(value) ? value.join(", ") : String(value);
  let body = instructions.body ?? "";
  if (body && typeof body === "object") {
    body = JSON.stringify(body);
    headers["content-type"] ??= "application/json";
  }
  res.writeHead(instructions.status, headers);
  res.end(body);
}

export async function startFacilitatorSeller({ payTo, port = 0, facilitatorUrl = FACILITATOR_URL, price = PRICE } = {}) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(payTo ?? "")) throw new Error("Set PAY_TO to the address that should receive the test USDC (0x and 40 hex digits)");
  const facilitator = new HTTPFacilitatorClient({ url: facilitatorUrl });
  const resource = new x402ResourceServer(facilitator).register(NETWORK, new ExactEvmScheme());
  const http = new x402HTTPResourceServer(resource, {
    "GET /weather": {
      accepts: { scheme: "exact", price, network: NETWORK, payTo },
      description: "Sample weather",
      mimeType: "application/json",
    },
  });
  await http.initialize();
  const server = createServer(async (req, res) => {
    const host = req.headers.host ?? "127.0.0.1";
    const url = new URL(req.url ?? "/", `http://${host}`);
    try {
      const context = { method: req.method, path: url.pathname, adapter: adapterFor(req, url) };
      const result = await http.processHTTPRequest(context);
      if (result.type === "payment-error") { send(res, result.response); return; }
      if (result.type !== "payment-verified") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const settled = await http.processSettlement(result.paymentPayload, result.paymentRequirements, result.declaredExtensions);
      if (!settled.success) { send(res, settled.response); return; }
      const headers = { "content-type": "application/json", ...(settled.headers ?? {}) };
      res.writeHead(200, headers);
      res.end(JSON.stringify({ weather: "sunny", temperature: 70 }));
    } catch (e) {
      // The detail stays in this console; the caller is told only that settlement failed.
      console.error("facilitator seller:", e);
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "The seller could not reach the facilitator or settle the payment. See the seller's console for the reason." }));
    }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return server;
}

if (invokedDirectly()) {
  const server = await startFacilitatorSeller({ payTo: process.env.PAY_TO, port: Number(process.env.PORT ?? 4021) });
  const address = server.address();
  console.log(`Base Sepolia seller at http://127.0.0.1:${address.port}/weather via ${FACILITATOR_URL}`);
}
